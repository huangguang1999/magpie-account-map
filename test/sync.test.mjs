// Sharing one ledger between computers: every computer writes only its own file in a sync
// folder, and reading merges all files item by item (the latest edit wins, deletions travel).
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { mkdtempSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  LedgerStore,
  LedgerUnreadableError,
  createEmptyLedger,
  normalizeCard,
  normalizeLedger,
  normalizeService,
  normalizeTransaction,
} from "../lib/store.mjs";
import { contentKey, mergeLedgers, resolveSyncDir, stampChanges, SYNC_FORMAT } from "../lib/sync.mjs";
import { startServer } from "../server.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SCRIPT = path.join(ROOT, "scripts", "sync-over-ssh.sh");
const tick = () => new Promise((r) => setTimeout(r, 5));
const tempDir = (prefix) => realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
const ids = (list) => list.map((x) => x.id).sort();
const byId = (ledger, c, id) => ledger[c].find((x) => x.id === id);

function hasRsync() {
  try {
    execFileSync("rsync", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

// Two computers on one machine: each has its own data folder and sync folder, and the
// transport script copies between the two sync folders as it would over SSH.
async function twoComputers() {
  const root = tempDir("mam-sync-");
  const make = async (name) => {
    const dataDir = path.join(root, name);
    await mkdir(dataDir, { recursive: true });
    return new LedgerStore(path.join(dataDir, "ledger.json"), { dataDir, syncDir: "sync", hostname: `${name}.local` });
  };
  const a = await make("alpha");
  const b = await make("beta");
  const copy = () => execFileSync("bash", [SCRIPT, a.syncDir, b.syncDir], { stdio: "pipe" });
  return { root, a, b, copy };
}

test("only items that changed get a new time; deletions leave a mark; sent times are ignored", async () => {
  const t0 = "2026-01-01T00:00:00.000Z";
  const t1 = "2026-02-01T00:00:00.000Z";
  const prev = normalizeLedger({
    cards: [normalizeCard({ id: "c1", name: "Visa", updatedAt: t0 })],
    services: [
      normalizeService({ id: "s1", plan: "Pro", cardIds: ["c1"], updatedAt: t0 }),
      normalizeService({ id: "s2", plan: "Max", updatedAt: t0 }),
    ],
    settingsUpdatedAt: t0,
  });
  const next = structuredClone(prev);
  next.cards = [];
  next.services[0].cardIds = [];
  next.services[1].updatedAt = "2099-01-01T00:00:00.000Z"; // a forged time on an unchanged item
  const out = stampChanges(prev, next, t1);
  assert.equal(byId(out, "services", "s1").updatedAt, t1); // changed by the cascade
  assert.equal(byId(out, "services", "s2").updatedAt, t0); // unchanged, forged time dropped
  assert.deepEqual(out.deleted, { "cards:c1": t1 });
  assert.equal(out.settingsUpdatedAt, t0);

  // the same id coming back removes its deletion mark
  const back = stampChanges(out, { ...out, cards: [normalizeCard({ id: "c1", name: "Visa" })] }, t1);
  assert.deepEqual(back.deleted, {});
});

test("merging keeps the latest edit, lets later deletions win, and is the same in any order", () => {
  const at = (d) => `2026-03-0${d}T00:00:00.000Z`;
  const base = (over) => normalizeLedger({ ...createEmptyLedger(), ...over });
  const a = base({
    services: [normalizeService({ id: "s1", plan: "Pro", updatedAt: at(2) }), normalizeService({ id: "s2", plan: "A", updatedAt: at(1) })],
    transactions: [normalizeTransaction({ id: "t1", amount: 20, updatedAt: at(1) })],
    settings: { displayCurrency: "USD" },
    settingsUpdatedAt: at(5),
  });
  const b = base({
    services: [normalizeService({ id: "s1", plan: "Max", updatedAt: at(3) }), normalizeService({ id: "s3", plan: "B", updatedAt: at(1) })],
    deleted: { "transactions:t1": at(2), "services:s2": at(1) },
    settings: { displayCurrency: "EUR" },
    settingsUpdatedAt: at(4),
  });

  const ab = normalizeLedger(mergeLedgers(a, [b]));
  const ba = normalizeLedger(mergeLedgers(b, [a]));
  assert.equal(byId(ab, "services", "s1").plan, "Max"); // edited later on b
  assert.deepEqual(ids(ab.services), ["s1", "s3"]); // s2 deleted at the same time as its last edit: deletion wins
  assert.deepEqual(ab.transactions, []); // deleted after its last edit
  assert.equal(ab.settings.displayCurrency, "USD"); // a's settings are newer
  // same result whichever computer merges
  for (const c of ["services", "transactions"]) assert.deepEqual(ids(ab[c]), ids(ba[c]));
  assert.deepEqual(byId(ba, "services", "s1"), byId(ab, "services", "s1"));
  assert.deepEqual(ab.deleted, ba.deleted);
  assert.deepEqual(ab.settings, ba.settings);
  // merging again changes nothing
  assert.equal(contentKey(normalizeLedger(mergeLedgers(ab, [a, b]))), contentKey(ab));

  // an edit made after the deletion brings the item back and drops the mark
  const c = base({ transactions: [normalizeTransaction({ id: "t1", amount: 25, updatedAt: at(6) })] });
  const abc = normalizeLedger(mergeLedgers(ab, [c]));
  assert.equal(byId(abc, "transactions", "t1").amount, 25);
  assert.equal(abc.deleted["transactions:t1"], undefined);

  // items from before sync (no time on either side) still settle on the same version everywhere
  const x = base({ cards: [normalizeCard({ id: "c1", name: "one" })] });
  const y = base({ cards: [normalizeCard({ id: "c1", name: "two" })] });
  assert.equal(byId(mergeLedgers(x, [y]), "cards", "c1").name, byId(mergeLedgers(y, [x]), "cards", "c1").name);
});

test("the sync folder option: off when empty, ~/ and relative paths resolved", () => {
  assert.equal(resolveSyncDir("", "/d"), "");
  assert.equal(resolveSyncDir("  ", "/d"), "");
  assert.equal(resolveSyncDir("sync", "/d"), "/d/sync");
  assert.equal(resolveSyncDir("~/x", "/d"), path.join(os.homedir(), "x"));
  assert.equal(resolveSyncDir("/abs/y", "/d"), "/abs/y");
  assert.equal(resolveSyncDir(".", "/d"), "/d/sync"); // never the data folder itself
});

test("two computers end up with one ledger through the copy script", { skip: !hasRsync() && "rsync not found" }, async () => {
  const { root, a, b, copy } = await twoComputers();
  try {
    // a adds a card; b sees it after one copy
    await a.upsertEntity("cards", normalizeCard, { id: "c1", name: "Visa", last4: "1111" });
    copy();
    let onB = await b.load();
    assert.deepEqual(ids(onB.cards), ["c1"]);
    assert.equal(b.syncStatus.peers.length, 1);
    assert.equal(b.syncStatus.peers[0].name, "alpha");
    assert.match(b.syncStatus.peers[0].writtenAt, /^\d{4}-\d\d-\d\dT/);

    // both computers add something while apart, and both edit one service: everything is kept,
    // and for the service the later edit wins on both
    await a.upsertEntity("services", normalizeService, { id: "s1", plan: "Pro" });
    copy();
    await b.load();
    await a.upsertEntity("transactions", normalizeTransaction, { id: "tA", amount: 1 });
    await b.upsertEntity("transactions", normalizeTransaction, { id: "tB", amount: 2 });
    await a.upsertEntity("services", normalizeService, { id: "s1", plan: "edited on a" });
    await tick();
    await b.upsertEntity("services", normalizeService, { id: "s1", plan: "edited on b" });
    copy();
    const [onA2, onB2] = [await a.load(), await b.load()];
    for (const l of [onA2, onB2]) {
      assert.deepEqual(ids(l.transactions), ["tA", "tB"]);
      assert.equal(byId(l, "services", "s1").plan, "edited on b");
    }

    // b deletes the card: after copying, a loses it too, its cascade travels, and a keeps a backup
    await b.deleteEntity("cards", "c1");
    copy();
    const onA3 = await a.load();
    assert.deepEqual(onA3.cards, []);
    const backups = await readdir(path.join(a.dataDir, "backups"));
    assert.equal(backups.length, 1);
    assert.deepEqual(ids(JSON.parse(await readFile(path.join(a.dataDir, "backups", backups[0]), "utf8")).cards), ["c1"]);

    // a settles, copies once more, and both hold the same content (items added on the two
    // computers while apart may be listed in a different order on each)
    copy();
    await b.load();
    copy();
    const sorted = (l) => contentKey({ ...l, ...Object.fromEntries(["cards", "maintainers", "services", "transactions", "devices"].map((c) => [c, [...l[c]].sort((x, y) => x.id.localeCompare(y.id))])) });
    assert.equal(sorted(await a.load()), sorted(await b.load()));

    // clearing on one computer clears the other, after a backup on the computer that cleared
    await a.save(createEmptyLedger());
    copy();
    const onB4 = await b.load();
    for (const c of ["cards", "services", "transactions"]) assert.deepEqual(onB4[c], []);
    assert.ok((await readdir(path.join(a.dataDir, "backups"))).length >= 2);

    // each computer wrote only its own file, readable by the user alone
    const files = (await readdir(a.syncDir)).sort();
    assert.equal(files.length, 2);
    for (const f of files) assert.equal((await stat(path.join(a.syncDir, f))).mode & 0o777, 0o600);
    assert.equal((await stat(a.syncDir)).mode & 0o777, 0o700);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a copy never overwrites this computer's own file, and an overwritten one is written again", { skip: !hasRsync() && "rsync not found" }, async () => {
  const { root, a, b, copy } = await twoComputers();
  try {
    await a.upsertEntity("cards", normalizeCard, { id: "c1", name: "one" });
    await b.load();
    copy(); // b now holds a's file as it was
    const own = path.join(a.syncDir, (await a.load(), (await readdir(a.syncDir)).find((f) => !f.includes(b.syncStatus.machine.id))));
    // a writes again within the same second, then the copy runs: b's older copy must not come back
    await a.upsertEntity("cards", normalizeCard, { id: "c1", name: "two" });
    const fresh = await readFile(own, "utf8");
    copy();
    assert.equal(await readFile(own, "utf8"), fresh);
    assert.equal(JSON.parse(await readFile(path.join(b.syncDir, path.basename(own)), "utf8")).ledger.cards[0].name, "two");

    // something else puts an old version over a's file: a's next read writes the current one back
    await writeFile(own, (await readFile(own, "utf8")).replace('"two"', '"stale"'));
    const back = await a.load();
    assert.equal(back.cards[0].name, "two");
    assert.equal(JSON.parse(await readFile(own, "utf8")).ledger.cards[0].name, "two");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("bad files in the sync folder are skipped and reported; a broken local ledger is never sent", async () => {
  const { root, a } = await twoComputers();
  try {
    await a.upsertEntity("cards", normalizeCard, { id: "c1", name: "Visa" });
    const own = (await readdir(a.syncDir))[0];
    const ownBefore = await readFile(path.join(a.syncDir, own), "utf8");
    await writeFile(path.join(a.syncDir, "m_broken0000.json"), "{ not json");
    await writeFile(path.join(a.syncDir, "other.json"), JSON.stringify({ hello: 1 }));
    await writeFile(path.join(a.syncDir, ".m_half.json.tmp"), "{");
    await writeFile(path.join(a.syncDir, "notes.txt"), "x");
    await writeFile(
      path.join(a.syncDir, "m_evil00000000.json"),
      JSON.stringify({ format: SYNC_FORMAT, machine: { name: '<img src=x onerror="alert(1)">' }, writtenAt: "nonsense", ledger: { cards: [{ id: "c2", name: "<b>x</b>" }] } }),
    );
    const l = await a.load();
    assert.deepEqual(ids(l.cards), ["c1", "c2"]);
    assert.deepEqual(a.syncStatus.errors.map((e) => e.file).sort(), ["m_broken0000.json", "other.json"]);
    const evil = a.syncStatus.peers.find((p) => p.id === "m_evil00000000");
    assert.equal(evil.name, '<img src=x onerror="alert(1)">'); // kept as text; the page escapes it
    assert.equal(evil.writtenAt, "");

    // a broken ledger.json stops reading and writing, and this computer's file is left as it was
    const ownNow = await readFile(path.join(a.syncDir, own), "utf8");
    const ledgerText = await readFile(a.filePath, "utf8");
    await writeFile(a.filePath, ledgerText.slice(0, -5));
    await assert.rejects(a.load(), LedgerUnreadableError);
    await assert.rejects(a.upsertEntity("cards", normalizeCard, { name: "x" }), LedgerUnreadableError);
    assert.equal(await readFile(path.join(a.syncDir, own), "utf8"), ownNow);
    assert.notEqual(ownNow, ownBefore); // it had been updated with c2 before the ledger broke
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a service that takes over the port from an older one syncs right away", async () => {
  const cfg = tempDir("mam-sync-takeover-");
  const { spawn } = await import("node:child_process");
  const { createServer } = await import("node:net");
  const port = await new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const free = s.address().port;
      s.close(() => resolve(free));
    });
  });
  // the older service runs on its own; the newer one runs as magpie's plugin host does, staying
  // up while it waits for the port (on its own, a service that finds the port taken just exits)
  const older = () =>
    spawn(process.execPath, [path.join(ROOT, "server.mjs")], {
      env: { ...process.env, PORT: String(port), MAGPIE_CONFIG_DIR: cfg, GATEWAY: "http://127.0.0.1:1", SYNC_DIR: "" },
      stdio: "ignore",
    });
  const host = path.join(cfg, "host.mjs");
  await writeFile(
    host,
    `const { default: plugin } = await import(${JSON.stringify(new URL("../index.mjs", import.meta.url).href)});\n` +
      `await plugin.server({ directory: ${JSON.stringify(cfg)} }, { port: ${port}, syncDir: "sync" });\n` +
      `setInterval(() => {}, 1000);\n`,
  );
  const newerHost = () => spawn(process.execPath, [host], { env: { ...process.env, MAGPIE_ADDR: "127.0.0.1:1" }, stdio: "ignore" });
  const waitFor = async (check, ms = 15000) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 200))) {
      if (await check()) return true;
    }
    return false;
  };
  const syncDir = path.join(cfg, "magpie-account-map", "sync");
  const first = older();
  let second;
  try {
    assert.ok(await waitFor(async () => (await fetch(`http://127.0.0.1:${port}/api/ping`).catch(() => null))?.ok));
    second = newerHost();
    await new Promise((r) => setTimeout(r, 3000)); // the newer one finds the port held and waits
    assert.equal(second.exitCode, null);
    assert.equal((await readdir(syncDir).catch(() => [])).length, 0);
    first.kill();
    assert.ok(await waitFor(async () => (await readdir(syncDir).catch(() => [])).some((f) => /^m_[0-9a-f]{12}\.json$/.test(f))));
  } finally {
    first.kill();
    second?.kill();
    await rm(cfg, { recursive: true, force: true });
  }
});

test("the page sees whether sync is on, this computer and the others", async () => {
  const cfg = tempDir("mam-sync-srv-");
  try {
    const off = await startServer({ port: 0, configDir: cfg, gateway: "http://127.0.0.1:1", returnServer: true });
    const keyOf = async (base) => JSON.parse((await (await fetch(`${base}/`)).text()).match(/=("[0-9a-f]{48}")/)[1]);
    let base = `http://127.0.0.1:${off.port}`;
    let state = await (await fetch(`${base}/api/state`, { headers: { "x-plugin-key": await keyOf(base) } })).json();
    assert.deepEqual(state.meta.sync, { enabled: false });
    await off.close();

    const syncDir = path.join(cfg, "shared");
    await mkdir(syncDir, { recursive: true });
    await writeFile(
      path.join(syncDir, "m_0123456789ab.json"),
      JSON.stringify({ format: SYNC_FORMAT, machine: { name: "studio" }, writtenAt: "2026-12-09T03:00:00.000Z", ledger: { cards: [{ id: "c9", name: "From studio" }] } }),
    );
    const on = await startServer({ port: 0, configDir: cfg, gateway: "http://127.0.0.1:1", syncDir, returnServer: true });
    base = `http://127.0.0.1:${on.port}`;
    state = await (await fetch(`${base}/api/state`, { headers: { "x-plugin-key": await keyOf(base) } })).json();
    assert.equal(state.meta.sync.enabled, true);
    assert.equal(state.meta.sync.dir, syncDir);
    assert.match(state.meta.sync.machine.id, /^m_[0-9a-f]{12}$/);
    assert.deepEqual(state.meta.sync.peers, [{ id: "m_0123456789ab", name: "studio", writtenAt: "2026-12-09T03:00:00.000Z" }]);
    assert.deepEqual(state.catalog.cards.map((c) => c.id), ["c9"]);
    assert.ok((await readdir(syncDir)).includes(`${state.meta.sync.machine.id}.json`));
    await on.close();
  } finally {
    await rm(cfg, { recursive: true, force: true });
  }
});
