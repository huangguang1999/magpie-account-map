import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { normalizeService, createEmptyLedger } from "../lib/store.mjs";
import { buildViewModel } from "../lib/view-model.mjs";

const source = readFileSync(new URL("../static/app.js", import.meta.url), "utf8");
function graphHarness() {
  const sandbox = {
    state: { channel: "all" },
    t: (key) => key,
    esc: (text) => String(text),
    maskText: (text) => text,
    maskInlineEmails: (text) => text,
    getProductMeta: (product) => ({ short: product }),
    getChannelMeta: (channel) => ({ label: channel }),
    getVisibleServicesForMaintainer: (m) => m.services,
  };
  vm.createContext(sandbox);
  vm.runInContext(source.slice(source.indexOf("  function channelFamily("), source.indexOf("  const CHANNEL_BADGE_CLS")), sandbox);
  vm.runInContext(source.slice(source.indexOf("  function getServiceEffectiveChannel("), source.indexOf("  function getVisibleServicesForMaintainer(")), sandbox);
  vm.runInContext(source.slice(source.indexOf("  function renewDateLabel("), source.indexOf("  function renewWhenText(")), sandbox);
  vm.runInContext(source.slice(source.indexOf("  function renderGraphView("), source.indexOf("  // View 3:")), sandbox);
  vm.runInContext(source.slice(source.indexOf("  function cardOptionLabel("), source.indexOf("  function pickMark(")), sandbox);
  return sandbox;
}
const card = (id) => ({ id, name: id });
const service = (id, cards = [], billingChannel = "") => ({ id, email: id, cards, billingChannel, product: "cursor", devices: [] });
const maintainer = (id, cards, services) => ({ id, email: id, channel: "apple", cards, services, alerts: [] });
function render(context) {
  const harness = graphHarness();
  const html = harness.renderGraphView({ maintainers: [], directServices: [], orphanServices: [], ...context });
  const edges = [...html.matchAll(/data-from="([^"]+)" data-to="([^"]+)"/g)].map((m) => ({ dataset: { from: m[1], to: m[2] } }));
  const nodes = [...html.matchAll(/data-graph-node="([^"]+)"/g)].map((m) => ({ dataset: { graphNode: m[1] } }));
  for (const el of [...edges, ...nodes]) {
    el.classes = new Set();
    el.classList = {
      toggle(name, value) { value ? el.classes.add(name) : el.classes.delete(name); },
      remove(...names) { names.forEach((name) => el.classes.delete(name)); },
    };
  }
  harness.document = { querySelector: () => ({ querySelectorAll: (sel) => sel === ".g-edge" ? edges : nodes }) };
  harness.$ = () => null;
  return { html, edges, nodes, highlight: (id) => harness.applyGraphHighlight(id) };
}

test("a channel appears only after a subscription uses it", () => {
  const empty = render({});
  assert.doesNotMatch(empty.html, /data-graph-node="m::__apple"/);
  assert.doesNotMatch(empty.html, /data-graph-node="m::__direct"/);
  const graph = render({ directServices: [service("web", [card("dtc")])] });
  assert.match(graph.html, /data-graph-node="m::__direct"/);
  const harness = graphHarness();
  harness.state.channel = "apple";
  assert.equal(harness.matchesChannel("apple-us"), true);
  assert.equal(harness.matchesChannel("direct"), false);
});

test("card filter prefers a subscription card over its billing account card", () => {
  const harness = graphHarness();
  const direct = { cards: [{ id: "dtc" }] };
  const account = { cards: [{ id: "free" }] };
  harness.state.card = "all";
  assert.equal(harness.matchesCardFilter(direct, account), true);
  harness.state.card = "dtc";
  assert.equal(harness.matchesCardFilter(direct, account), true);
  harness.state.card = "free";
  assert.equal(harness.matchesCardFilter(direct, account), false);
  harness.state.card = "none";
  assert.equal(harness.matchesCardFilter({ cards: [] }, { cards: [] }), true);
  assert.equal(harness.matchesCardFilter({ cards: [] }, account), false);
});

test("DTC selection reaches only bound accounts, with billing subject before card", () => {
  const graph = render({
    directServices: [service("wx-176", [card("free")]), service("grok", [card("dtc")]), service("cursor", [card("dtc")])],
    orphanServices: [service("unknown")],
  });
  assert.ok(graph.html.indexOf("graph.col1") < graph.html.indexOf("graph.col2"));
  assert.ok(graph.edges.some((e) => e.dataset.from === "m::__direct" && e.dataset.to === "c::m::__direct::dtc"));
  graph.highlight("c::m::__direct::dtc");
  assert.deepEqual(graph.nodes.filter((n) => n.classes.has("active")).map((n) => n.dataset.graphNode).sort(),
    ["m::__direct", "c::m::__direct::dtc", "s::grok", "s::cursor"].sort());
  graph.highlight("s::wx-176");
  assert.ok(!graph.nodes.find((n) => n.dataset.graphNode === "c::m::__direct::dtc").classes.has("active"));
});

test("shared cards, balances and empty methods never join unrelated billing subjects", () => {
  const graph = render({
    maintainers: [
      maintainer("apple1", [card("dtc")], [service("store1")]),
      maintainer("apple2", [card("dtc")], [service("store2")]),
      { ...maintainer("balance1", [], [service("balance-service1")]), balance: 20, balanceCurrency: "USD" },
      { ...maintainer("balance2", [], [service("balance-service2")]), balance: 20, balanceCurrency: "USD" },
    ],
    directServices: [service("web", [card("dtc")]), service("appstore", [], "apple")],
  });
  graph.highlight("m::apple1");
  const active = graph.nodes.filter((n) => n.classes.has("active")).map((n) => n.dataset.graphNode);
  assert.deepEqual(active.sort(), ["m::apple1", "c::m::apple1::dtc", "s::store1"].sort());
  assert.ok(graph.edges.some((e) => e.dataset.from === "c::m::__apple::card-none" && e.dataset.to === "s::appstore"));
  graph.highlight("m::balance1");
  assert.ok(!graph.nodes.find((n) => n.dataset.graphNode === "s::balance-service2").classes.has("active"));
});

test("an explicit subscription card overrides its billing account defaults", () => {
  const graph = render({ maintainers: [maintainer("store", [card("default")], [service("override", [card("chosen")]), service("inherited")])] });
  assert.ok(graph.edges.some((e) => e.dataset.from === "c::m::store::chosen" && e.dataset.to === "s::override"));
  assert.ok(!graph.edges.some((e) => e.dataset.from === "c::m::store::default" && e.dataset.to === "s::override"));
  assert.ok(graph.edges.some((e) => e.dataset.from === "c::m::store::default" && e.dataset.to === "s::inherited"));
});

test("App Store subject survives normalization and renewal projection without an Apple ID or card", () => {
  const subscription = normalizeService({ id: "apple", email: "test@example.invalid", billingChannel: "apple", renewDay: 5 });
  assert.equal(normalizeService({}, subscription).billingChannel, "apple");
  assert.equal(normalizeService({ billingChannel: "invalid" }).billingChannel, "");
  assert.equal(normalizeService({ billingChannel: "" }, subscription).billingChannel, "");
  const ledger = createEmptyLedger();
  ledger.services.push(subscription);
  const result = buildViewModel({ ledger, magpieLive: { connected: false, accounts: [] } });
  assert.equal(result.services[0].maintainerChannel, "apple");
  assert.equal(result.renewals[0].maintainerChannel, "apple");
});

test("the same plan without a sign-in is one subscription, not another unmatched account", () => {
  const ledger = createEmptyLedger();
  const copy = (product) => normalizeService({
    email: "bailian", plan: "Token Plan", product, cardIds: ["card_1"], billingChannel: product === "other" ? "" : "direct",
  });
  ledger.services.push(copy("bailian-token-plan"), copy("other"), copy("bailian-token-plan"));
  const view = buildViewModel({
    ledger,
    onlyRouted: false,
    magpieLive: { connected: true, accounts: [{ provider: "bailian-token-plan", user: "", pin: "bailian-token-plan/pin", plan: "Token Plan" }] },
  });
  assert.equal(view.services.length, 1);
  assert.equal(view.unmatchedMagpie.length, 0);
  assert.equal(view.services[0].magpie.provider, "bailian-token-plan");

  ledger.services = [
    normalizeService({ email: "same@example.invalid", plan: "Plus", magpieUser: "one", cardIds: ["card_1"] }),
    normalizeService({ email: "same@example.invalid", plan: "Plus", magpieUser: "two", cardIds: ["card_1"] }),
  ];
  const distinct = buildViewModel({ ledger, onlyRouted: false, magpieLive: { connected: false, accounts: [] } });
  assert.equal(distinct.services.length, 2);
});

test("card menus show name, last four digits and brand", () => {
  const harness = graphHarness();
  assert.equal(harness.cardOptionLabel({ name: "dtcpay", last4: "7796", brand: "Visa" }), "dtcpay \u00b7 7796 \u00b7 Visa");
  assert.equal(harness.cardOptionLabel({ name: "dtcpay \u00b7 7796", last4: "7796", brand: "Mastercard" }), "dtcpay \u00b7 7796 \u00b7 Mastercard");
  assert.equal(harness.cardOptionLabel({ name: "Free\u767d\u5ad6", last4: "", brand: "" }), "Free\u767d\u5ad6");
});

test("batch channel list is the added accounts, with region", () => {
  const harness = graphHarness();
  harness.getChannelMeta = (channel) => ({ short: channel === "apple" ? "AppStore" : channel, label: channel });
  assert.deepEqual(harness.pickChannelChoices([]), []);
  assert.deepEqual(
    harness.pickChannelChoices([
      { id: "direct-1", channel: "direct", region: "" },
      { id: "us", channel: "apple", region: "US", email: "us@example.invalid" },
      { id: "hk", channel: "apple", region: "HK", email: "hk@example.invalid" },
    ]).map((item) => item.label),
    ["AppStore \u00b7 US", "AppStore \u00b7 HK"],
  );
  assert.deepEqual(
    harness.pickChannelChoices([
      { id: "a", channel: "apple", region: "US", email: "one@example.invalid" },
      { id: "b", channel: "apple", region: "US", email: "two@example.invalid" },
    ]).map((item) => item.label),
    ["AppStore \u00b7 US \u00b7 one@example.invalid", "AppStore \u00b7 US \u00b7 two@example.invalid"],
  );
  assert.equal(harness.pickChannelWrite("", []), null);
  assert.equal(harness.pickChannelWrite("apple", []), null);
  const written = (value, rows) => JSON.parse(JSON.stringify(harness.pickChannelWrite(value, rows)));
  assert.deepEqual(written("direct", []), { billingChannel: "direct", maintainerId: "" });
  assert.deepEqual(written("m:us", [{ id: "us", channel: "apple", region: "US" }]), {
    billingChannel: "apple",
    maintainerId: "us",
  });
  assert.deepEqual(written("m:play", [{ id: "play", channel: "google-play", region: "US" }]), {
    billingChannel: "",
    maintainerId: "play",
  });
});
