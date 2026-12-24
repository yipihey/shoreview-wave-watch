const assert = require("node:assert/strict");
const test = require("node:test");
require("./core.js");

const hour = 3600e3, start = WW.REF_T0;
const low = 320 * WW.overtopFraction(2.5, 1.5);
const high = 320 * WW.overtopFraction(1.5, 1.5);
const ref = {refHours: 24, refN: high + 23 * low, refPeak: {twl: 2}};
const rows = Array.from({length: 24}, (_, i) => ({
  t: start + i * hour, n: i === 10 ? high : low, twl: i === 10 ? 2 : 1, P: 5
}));
const baseline = require("./reference.json");
const ts = h => new Date(start + h * hour).toISOString().slice(0, 16) + "Z";
const seq = (len, f) => Array.from({length:len}, (_, h) => f(h));
const data = {
  cycle: ts(0), generated: ts(1),
  forecast: seq(192,h=>({t:ts(h),hs:3,parts:[[3,15,285]]})),
  tide: {pred:seq(192,h=>({t:ts(h),v:1})),obs:[]},
  surge: {cycle:ts(0),series:seq(181,h=>({t:ts(h),v:.15}))}
};
const opts = { beta: 0.03, basis: "model" };

test("a complete day preserves the overtopping ratio", () => {
  const day = WW.days(rows, ref, start)[0];
  assert.equal(day.complete, true);
  assert.equal(day.hours, 24);
  assert.ok(Math.abs(day.ratio - 1) < 1e-12);
});

test("loss of the peak hour gives Partial data, never 2.15% or a green status", () => {
  const day = WW.days(rows.filter((_, i) => i !== 10), ref, start)[0];
  assert.equal(day.hours, 23);
  assert.equal(day.expected, 24);
  assert.equal(day.status.label, "Partial data");
  assert.equal(day.ratio, null);
});

test("a partial day keeps a lower bound, so a missing hour can't hide a storm", () => {
  const storm = rows.map(r => ({...r, n: 5 * high, twl: 3}));
  const day = WW.days(storm.filter((_, i) => i !== 20), ref, start)[0];
  assert.equal(day.ratio, null);
  assert.ok(day.atLeast > 1);
  assert.ok(day.atLeast < WW.days(storm, ref, start)[0].ratio);
  assert.equal(day.reach, 1);
  assert.equal(WW.days([], ref, start)[0].atLeast, null);
});

test("a wholly missing day or an incomplete Nov 25 reference can't be ranked", () => {
  const days = WW.days([], ref, start);
  assert.equal(days.length, 7);
  assert.ok(days.every(d => d.hours === 0 && d.ratio === null));
  assert.equal(WW.days(rows, {...ref, refHours: 23}, start)[0].ratio, null);
});

test("the remaining-day window doesn't silently include earlier hours", () => {
  const day = WW.days(rows, ref, start + 12.5 * hour)[0];
  assert.equal(day.expected, 12);
  assert.ok(day.complete);
  assert.ok(Math.abs(day.n - 12 * low) < 1e-12);
});

test("Pacific DST days have the correct number of expected hours", () => {
  const spring = Date.parse("2026-03-08T08:00Z");
  const fall = Date.parse("2026-11-01T07:00Z");
  assert.equal(WW.days([], ref, spring)[0].expected, 23);
  assert.equal(WW.days([], ref, fall)[0].expected, 25);
});

test("a lost wave hour is not scored; a surge gap is flagged but still scored", () => {
  const now = Date.parse(data.generated);
  const future = new Date(now + 36 * hour);
  future.setUTCMinutes(0,0,0);
  const target = future.toISOString().slice(0,16) + "Z";
  assert.ok(data.forecast.some(r=>r.t===target));
  assert.ok(data.surge.series.some(r=>r.t===target));
  const existing = WW.build(data, baseline, opts);
  const at = R => R.rows.find(r=>r.t===+future);
  assert.equal(at(existing).incomplete, false);
  const withoutWave = WW.build({...data, forecast:data.forecast.filter(r=>r.t!==target)}, baseline, opts);
  assert.equal(at(withoutWave).incomplete, true);
  const withoutSurge = WW.build({...data, surge:{...data.surge, series:data.surge.series.filter(r=>r.t!==target)}}, baseline, opts);
  assert.equal(at(withoutSurge).incomplete, false);
  assert.equal(at(withoutSurge).noSurge, true);
  assert.equal(at(existing).noSurge, false);
  const noFeed = WW.build({...data,surge:null}, baseline, opts);
  assert.equal(at(noFeed).incomplete, false);
  const noFeedWeek = WW.days(noFeed.rows, noFeed, now).slice(0, 7);
  assert.ok(noFeedWeek.every(d => d.complete && d.noSurge > 0));
  const beyond = Date.parse(data.surge.cycle)+181*hour;
  assert.equal(existing.rows.find(r=>r.t===beyond).incomplete,false);
  assert.equal(existing.rows.find(r=>r.t===beyond).noSurge,false);
  assert.equal(existing.refHours,24);
});

test("empty reference is reported as partial", () => {
  const R = WW.build(data, {...baseline, tide:{...baseline.tide,obs:[]}}, opts);
  assert.equal(R.refPeak, null);
  assert.equal(WW.days(R.rows,R,Date.parse(data.generated))[0].ratio,null);
});
