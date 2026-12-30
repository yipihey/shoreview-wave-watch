const assert = require("node:assert/strict");
const test = require("node:test");
require("./live.js");
const NOW = Date.parse("2026-12-30T12:00Z");

test("bulletin rows parse, convert direction and roll over the month", () => {
  const txt = [
    " | 31 23 | 4.41  3     |   2.70  8.1 107 | * 3.40 15.2  98 |                 |",
    " |  1  0 | 4.30  3     |   2.60  8.0 200 |                 |                 |"].join("\n");
  assert.deepEqual(LIVE.parseBull(txt, Date.parse("2026-12-31T18:00Z")), [
    { t: "2026-12-31T23:00Z", hs: 4.41, parts: [[2.7, 8.1, 287], [3.4, 15.2, 278]] },
    { t: "2027-01-01T00:00Z", hs: 4.3, parts: [[2.6, 8, 20]] }]);
});

const f = (event, o = {}) => ({ properties: { event, status: "Actual", messageType: "Alert", onset: "2026-12-30T08:00:00Z", ends: "2026-12-31T08:00:00Z", description: "", ...o } });
test("alerts: warnings first, own text from a shared bulletin, expired and test ones dropped", () => {
  const d = "* WHAT...For the High Surf Advisory, Large\nwaves. For the High Surf Warning, dangerously large\nbreaking waves.\n\n* WHERE...Here.";
  const a = LIVE.parseAlerts({ features: [f("High Surf Advisory", { description: d }), f("Flood Watch"), f("High Surf Warning", { description: d }),
    f("Wind Advisory", { ends: "2026-12-30T11:00:00Z" }), f("Tsunami Warning", { status: "Test" })] }, NOW);
  assert.deepEqual(a.map(x => x.event), ["High Surf Warning", "Flood Watch", "High Surf Advisory"]);
  assert.equal(a[0].what, "Dangerously large breaking waves.");
  assert.equal(a[2].what, "Large waves.");
});
test("malformed alert data is an error, never 'no alerts'", () => {
  assert.throws(() => LIVE.parseAlerts({}, NOW));
  assert.throws(() => LIVE.parseAlerts(null, NOW));
  assert.deepEqual(LIVE.parseAlerts({ features: [] }, NOW), []);
});
test("if every live source fails, the stored data is unchanged and not marked fresh", async () => {
  const real = globalThis.fetch; globalThis.fetch = async () => { throw new Error("offline"); };
  try {
    const d = { cycle: "2026-12-30T00:00Z", generated: "2026-12-30T04:00Z", forecast: [{ t: "2026-12-30T00:00Z" }], analysis: [], tide: { obs: [], pred: [{ t: "2026-12-30T00:00Z", v: 1 }] } };
    assert.deepEqual(await LIVE.refresh(d, NOW), d);
  } finally { globalThis.fetch = real; }
});
