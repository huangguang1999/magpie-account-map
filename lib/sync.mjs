/**
 * 多台电脑共用一份账本。
 *
 * 每台电脑在同步文件夹里只写自己的一个文件（<机器 id>.json，内容是这台电脑的完整账本），
 * 其他电脑的文件只读。文件由用户选的工具在电脑之间搬运（scripts/sync-over-ssh.sh、iCloud、
 * Dropbox、Syncthing 等）。每个文件只有一个写入者，所以搬运时不会产生冲突副本。
 *
 * 读取时把所有文件按条目合并：每个条目带 updatedAt，同一个 id 取最后修改的版本；删除记成
 * 删除标记（deleted["services:svc_x"] = 删除时间），只有比条目最后一次修改更晚时才生效。
 * 设置整体按 settingsUpdatedAt 取较新的一份。合并结果与合并顺序无关，重复合并也不会变，
 * 所以每台电脑最终得到同一份数据。
 */
import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { writeJsonAtomic } from "./config.mjs";

export const SYNC_FORMAT = "magpie-account-map-sync/1";
export const COLLECTIONS = ["cards", "maintainers", "services", "transactions", "devices"];

const PEER_FILE = /^[A-Za-z0-9_-]{1,64}\.json$/;
const DELETED_KEY = /^(cards|maintainers|services|transactions|devices):[^\s]{1,64}$/;
const MAX_PEERS = 32;
const MAX_PEER_BYTES = 32 * 1024 * 1024;
const MAX_DELETED = 50000;
const KEEP_BACKUPS = 10;
const LATEST_TIME = Date.parse("9999-12-31T23:59:59.999Z");

/** 合法的时间字符串统一成 toISOString 的格式（这样字符串比较就是时间先后），否则为空字符串。 */
export function toIso(value) {
  if (typeof value !== "string" || !value) return "";
  const t = Date.parse(value);
  return Number.isFinite(t) && t >= 0 && t <= LATEST_TIME ? new Date(t).toISOString() : "";
}

export function normalizeDeleted(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  let count = 0;
  for (const [key, value] of Object.entries(raw)) {
    const at = toIso(value);
    if (!DELETED_KEY.test(key) || !at) continue;
    out[key] = at;
    if (++count >= MAX_DELETED) break;
  }
  return out;
}

function withoutStamp(item) {
  const { updatedAt, ...rest } = item;
  return JSON.stringify(rest);
}

/**
 * 给这次写入盖时间戳：和写入前的账本逐条比较，内容变了的条目 updatedAt 记为 now，
 * 没变的保留原来的时间；写入前有、写入后没有的条目记删除标记。调用方传进来的 updatedAt
 * 一律不采信，所以页面提交的旧时间或伪造时间都不会留下来。
 */
export function stampChanges(prev, next, now = new Date().toISOString()) {
  const deleted = { ...(prev?.deleted || {}) };
  const out = { ...next, deleted };
  for (const c of COLLECTIONS) {
    const before = new Map((prev?.[c] || []).map((x) => [x.id, x]));
    const kept = new Set();
    out[c] = (next[c] || []).map((item) => {
      kept.add(item.id);
      delete deleted[`${c}:${item.id}`];
      const old = before.get(item.id);
      const updatedAt = old && withoutStamp(old) === withoutStamp(item) ? old.updatedAt || "" : now;
      return { ...item, updatedAt };
    });
    for (const id of before.keys()) {
      if (!kept.has(id)) deleted[`${c}:${id}`] = now;
    }
  }
  out.settingsUpdatedAt =
    prev && JSON.stringify(prev.settings) === JSON.stringify(next.settings)
      ? prev.settingsUpdatedAt || ""
      : now;
  return out;
}

// 两个版本里取后修改的；时间相同（比如都是开启同步前留下、没有时间戳的条目）时按内容比较，
// 结果只取决于两个版本本身，每台电脑都会选中同一个。
function later(a, b, stampKey) {
  const ta = a[stampKey] || "";
  const tb = b[stampKey] || "";
  if (ta !== tb) return ta > tb ? a : b;
  return JSON.stringify(a) >= JSON.stringify(b) ? a : b;
}

/**
 * 把本机账本和其他电脑的账本合并成一份。条目顺序以本机为准，其他电脑新增的条目排在最前面，
 * 和本机新增条目的位置一致。
 */
export function mergeLedgers(local, others = []) {
  const all = [local, ...others];
  const deleted = {};
  for (const ledger of all) {
    for (const [key, at] of Object.entries(ledger.deleted || {})) {
      if (!deleted[key] || at > deleted[key]) deleted[key] = at;
    }
  }

  const out = { ...local };
  for (const c of COLLECTIONS) {
    const winners = new Map();
    const localIds = (local[c] || []).map((x) => x.id);
    const localSet = new Set(localIds);
    const fresh = [];
    for (const ledger of all) {
      for (const item of ledger[c] || []) {
        const current = winners.get(item.id);
        if (!current) {
          winners.set(item.id, item);
          if (!localSet.has(item.id)) fresh.push(item.id);
        } else {
          winners.set(item.id, later(current, item, "updatedAt"));
        }
      }
    }
    out[c] = [];
    for (const id of [...fresh, ...localIds]) {
      const item = winners.get(id);
      if (!item) continue;
      winners.delete(id);
      const key = `${c}:${id}`;
      if (deleted[key] && deleted[key] >= (item.updatedAt || "")) continue;
      // 条目在删除之后又被改过或重新建了：条目留下，删除标记作废
      delete deleted[key];
      out[c].push(item);
    }
  }
  out.deleted = deleted;

  let settings = { settings: local.settings, settingsUpdatedAt: local.settingsUpdatedAt || "" };
  for (const ledger of others) {
    settings = later(
      settings,
      { settings: ledger.settings, settingsUpdatedAt: ledger.settingsUpdatedAt || "" },
      "settingsUpdatedAt",
    );
  }
  out.settings = settings.settings;
  out.settingsUpdatedAt = settings.settingsUpdatedAt;
  return out;
}

/** 账本内容的比较键：不含整本账的 updatedAt（每次写入都会变）。 */
export function contentKey(ledger) {
  return JSON.stringify({ ...ledger, updatedAt: undefined });
}

/** 把选项里的同步文件夹解析成绝对路径：支持 ~/ 开头，相对路径相对于插件数据目录。空值表示不同步。 */
export function resolveSyncDir(value, dataDir) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return "";
  let p = raw;
  if (p === "~" || p.startsWith("~/")) p = path.join(os.homedir(), p.slice(1));
  const resolved = path.resolve(dataDir, p);
  // 不能把数据目录本身当同步文件夹：账本、备份和本机信息都在那里
  return resolved === path.resolve(dataDir) ? path.join(resolved, "sync") : resolved;
}

/**
 * 本机的同步身份，第一次用到时生成并保存在 <数据目录>/machine.json，之后不再改变。
 * 名字取当时的主机名，只用来在页面上区分电脑。
 */
export async function loadMachine(dataDir, hostname = os.hostname()) {
  const file = path.join(dataDir, "machine.json");
  try {
    const saved = JSON.parse(await readFile(file, "utf8"));
    if (/^m_[0-9a-f]{12}$/.test(saved?.id)) {
      return { id: saved.id, name: String(saved.name || "").slice(0, 80) || saved.id };
    }
  } catch {
    // 没有或读不出：重新生成
  }
  const machine = {
    id: `m_${randomBytes(6).toString("hex")}`,
    name: String(hostname || "").replace(/\.local$/i, "").slice(0, 80) || "computer",
  };
  await writeJsonAtomic(file, machine);
  return machine;
}

/**
 * 读取同步文件夹里其他电脑的文件。读不出的文件跳过并记进 errors，不影响本机账本；
 * 以点开头的文件（搬运工具和本插件写入时的临时文件）不读。
 */
export async function readPeerFiles(syncDir, selfId) {
  let names;
  try {
    names = await readdir(syncDir);
  } catch (err) {
    if (err?.code === "ENOENT") return { peers: [], errors: [] };
    return { peers: [], errors: [{ file: "", error: String(err?.message || err).slice(0, 200) }] };
  }
  const peers = [];
  const errors = [];
  const candidates = names
    .filter((n) => PEER_FILE.test(n) && n !== `${selfId}.json`)
    .sort()
    .slice(0, MAX_PEERS);
  for (const name of candidates) {
    const file = path.join(syncDir, name);
    try {
      const info = await stat(file);
      if (!info.isFile()) continue;
      if (info.size > MAX_PEER_BYTES) throw new Error("file is too large");
      const data = JSON.parse(await readFile(file, "utf8"));
      const ledger = data?.ledger;
      if (data?.format !== SYNC_FORMAT || !ledger || typeof ledger !== "object" || Array.isArray(ledger)) {
        throw new Error("not a sync file of this plugin");
      }
      peers.push({
        id: name.slice(0, -".json".length),
        name: String(data.machine?.name ?? "").slice(0, 80),
        writtenAt: toIso(data.writtenAt),
        ledger,
      });
    } catch (err) {
      errors.push({ file: name, error: String(err?.message || err).slice(0, 200) });
    }
  }
  return { peers, errors };
}

export function ownFilePath(syncDir, machine) {
  return path.join(syncDir, `${machine.id}.json`);
}

export async function writeOwnFile(syncDir, machine, ledger, now = new Date().toISOString()) {
  await mkdir(syncDir, { recursive: true, mode: 0o700 });
  await writeJsonAtomic(ownFilePath(syncDir, machine), {
    format: SYNC_FORMAT,
    machine: { id: machine.id, name: machine.name },
    writtenAt: now,
    ledger,
  });
}

/** 把当前的 ledger.json 复制到 <数据目录>/backups/，只保留最新的 10 份。没有账本文件时不做。 */
export async function backupLedgerFile(ledgerFile, dataDir) {
  let content;
  try {
    content = await readFile(ledgerFile);
  } catch (err) {
    if (err?.code === "ENOENT") return "";
    throw err;
  }
  const dir = path.join(dataDir, "backups");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `ledger-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  await writeFile(file, content, { mode: 0o600 });
  const old = (await readdir(dir))
    .filter((n) => /^ledger-.+\.json$/.test(n))
    .sort()
    .reverse()
    .slice(KEEP_BACKUPS);
  for (const name of old) await unlink(path.join(dir, name)).catch(() => {});
  return file;
}
