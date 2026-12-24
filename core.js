/* Pacifica wave watch - physics core. Plain script; also loadable in Node for testing.
   Every quantity for Nov 25 and for the forecast goes through the same functions. */
(function (root) {
  const G = 9.81, RHO = 1025, LN50 = Math.log(50); // -ln(0.02)
  const HOUR = 3600e3;
  const STOFS_HORIZON = 180 * HOUR; // NOAA STOFS-2D-Global forecast length
  const DAY_KEY = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" });
  const REF_T0 = Date.parse("2026-11-25T08:00Z"), REF_T1 = Date.parse("2026-11-26T08:00Z"); // Nov 25, Pacific day

  // parts: [[Hs_i (m), Tp_i (s), dirFrom], ...] spectral partitions (swell trains + wind sea)
  function waveMetrics(parts, beta, scale) {
    let m = 0, ft = 0, hl = 0, best = -1, dir = null;
    for (const p of parts) {
      const H = p[0] * (scale || 1), T = p[1];
      if (!(H > 0) || !(T > 0)) continue;
      const e = H * H;
      m += e; ft += e * T; hl += e * G * T * T / (2 * Math.PI);
      if (e * T > best) { best = e * T; dir = p[2]; }
    }
    if (!(m > 0)) return null;
    const Hs = Math.sqrt(m), Tp = ft / m, L0 = hl / m;      // energy-weighted period and deep-water wavelength
    const P = RHO * G * G / (64 * Math.PI) * 0.9 * ft / 1000; // kW per m of crest, Te = 0.9 Tp
    // Stockdon et al. (2006) 2% runup exceedance: setup + swash (incident and infragravity)
    const R2 = 1.1 * (0.35 * beta * Math.sqrt(Hs * L0) + 0.5 * Math.sqrt(Hs * L0 * (0.563 * beta * beta + 0.004)));
    return { Hs, Tp, L0, P, R2, dir };
  }

  const buoyParts = b => [[b.swh, b.swp, b.mwd], [b.wwh, b.wwp, b.mwd]].filter(p => p[0] > 0 && p[1] > 0);

  function toMap(rows) { const m = new Map(); for (const r of rows || []) if (Number.isFinite(r.v)) m.set(Date.parse(r.t), r.v); return m; }

  function median(a) { if (!a.length) return null; const s = a.slice().sort((x, y) => x - y); const n = s.length; return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2; }

  // wave records -> [{t, Hs, Tp, P, R2, dir}] sorted
  function waveSeries(recs, getParts, beta, scale) {
    const out = [];
    for (const r of recs || []) {
      const w = waveMetrics(getParts(r), beta, scale);
      if (w) { w.t = Date.parse(r.t); out.push(w); }
    }
    out.sort((a, b) => a.t - b.t);
    return out.filter((w, i) => i === 0 || w.t !== out[i - 1].t);
  }

  // linear interpolation of wave metrics onto time t (null outside range or across gaps > 7 h)
  function makeInterp(ws) {
    let i = 0;
    return function (t) {
      if (!ws.length || t < ws[0].t || t > ws[ws.length - 1].t) return null;
      if (t < ws[i].t) i = 0;
      while (i < ws.length - 2 && ws[i + 1].t < t) i++;
      const a = ws[i], b = ws[Math.min(i + 1, ws.length - 1)];
      if (b.t === a.t) return a;
      if (b.t - a.t > 7 * 3600e3) return null;
      const f = (t - a.t) / (b.t - a.t), L = k => a[k] + f * (b[k] - a[k]);
      return { Hs: L("Hs"), Tp: L("Tp"), P: L("P"), R2: L("R2"), dir: f < 0.5 ? a.dir : b.dir };
    };
  }

  // hourly rows {t, swl, Hs, Tp, P, R2, twl, obs}; swl(t) returns {v, obs} or null
  function hourly(times, ws, swl) {
    const it = makeInterp(ws), out = [];
    for (const t of times) {
      const w = it(t), s = swl(t);
      if (!w || !s) continue;
      out.push({ t, swl: s.v, obsLevel: s.obs, Hs: w.Hs, Tp: w.Tp, P: w.P, R2: w.R2, dir: w.dir, twl: s.v + w.R2 });
    }
    return out;
  }

  // Rayleigh-distributed runup: fraction of waves whose runup exceeds freeboard Rc, given R2%
  function overtopFraction(Rc, R2) { return Rc <= 0 ? 1 : Math.exp(-LN50 * (Rc / R2) * (Rc / R2)); }
  // expected number of waves per hour running up past the crest level zc
  function overtopPerHour(row, zc) { return 3600 / (0.75 * row.Tp) * overtopFraction(zc - row.swl, row.R2); }

  function peakOf(rows) { let p = null; for (const r of rows) if (!p || r.twl > p.twl) p = r; return p; }

  /* opts: {beta, basis:'model'|'buoy', resid:number|null, crestOffset} */
  function build(data, ref, opts) {
    const beta = opts.beta;
    // --- recent model bias against the buoy (context, and the scale factor in 'buoy' basis)
    const bHs = new Map(); for (const b of data.buoy || []) bHs.set(Date.parse(b.t), b.hs);
    const ratios = [], big = [], BIG = 3.5; // bias is larger in big seas, so judge it on hours with buoy Hs >= 3.5 m
    for (const r of (data.analysis || []).concat(data.forecast || [])) {
      const o = bHs.get(Date.parse(r.t)); if (o > 0 && r.hs > 0) { ratios.push(o / r.hs); if (o >= BIG) big.push(o / r.hs); }
    }
    const biasNow = median(big.length >= 6 ? big : ratios), biasAll = median(ratios);
    const rb = new Map(); for (const b of ref.buoy || []) rb.set(Date.parse(b.t), b.hs);
    const rr = [];
    for (const r of ref.model || []) { const t = Date.parse(r.t), o = rb.get(t); if (t >= REF_T0 && t < REF_T1 && o >= BIG) rr.push(o / r.hs); }
    const biasRef = median(rr);
    const useBuoy = opts.basis === "buoy";
    const scale = useBuoy && biasNow ? biasNow : 1;

    // --- water levels
    const rPred = toMap(ref.tide.pred), rObs = toMap(ref.tide.obs);
    const pred = toMap(data.tide.pred), obs = toMap(data.tide.obs);
    // weather-driven surge from the STOFS model (wind + pressure); 0 where the model has no value
    const sg = toMap(data.surge && data.surge.series), rsg = toMap(ref.surge && ref.surge.series);
    const surgeAt = t => sg.has(t) ? sg.get(t) : 0;
    const res = []; let lastObs = 0;
    // slow (oceanic) anomaly = measured - predicted tide - modelled weather surge
    for (const [t, v] of obs) if (pred.has(t)) { res.push([t, v - pred.get(t) - surgeAt(t)]); lastObs = Math.max(lastObs, t); }
    const recent = res.filter(r => r[0] > lastObs - 72 * 3600e3).map(r => r[1]);
    const residAuto = recent.length ? recent.reduce((a, b) => a + b, 0) / recent.length : 0;
    const resid = opts.slow == null ? residAuto : opts.slow;
    const refRes = []; for (const [t, v] of rObs) if (t >= REF_T0 && t < REF_T1 && rPred.has(t)) refRes.push(v - rPred.get(t));
    const residRef = refRes.reduce((a, b) => a + b, 0) / (refRes.length || 1);
    const refSlow = []; for (const [t, v] of rObs) if (t >= REF_T0 && t < REF_T1 && rPred.has(t) && rsg.has(t)) refSlow.push(v - rPred.get(t) - rsg.get(t));
    const slowRef = refSlow.length ? refSlow.reduce((a, b) => a + b, 0) / refSlow.length : null;

    // --- Nov 25 reference, same pipeline, observed water level
    const refWaves = useBuoy ? waveSeries(ref.buoy, buoyParts, beta, 1) : waveSeries(ref.model, r => r.parts, beta, 1);
    const refRows = hourly([...rObs.keys()].sort((a, b) => a - b), refWaves, t => rObs.has(t) ? { v: rObs.get(t), obs: true } : null);
    const refDay = refRows.filter(r => r.t >= REF_T0 && r.t < REF_T1);
    const refPeak = peakOf(refDay);
    // The reference uses hourly source data, not an interpolated replacement for a lost hour.
    const refWaveTimes = new Set(refWaves.map(w => w.t));
    const refHours = refDay.filter(r => refWaveTimes.has(r.t)).length;
    const zc = refPeak ? refPeak.twl + (opts.crestOffset || 0) : NaN;
    const refN = refDay.reduce((s, r) => s + overtopPerHour(r, zc), 0);
    let refPmax = 0, refHmax = 0; for (const r of refDay) { refPmax = Math.max(refPmax, r.P); refHmax = Math.max(refHmax, r.Hs); }

    // --- recent past + forecast
    const cyc = Date.parse(data.cycle);
    const recs = (data.analysis || []).filter(r => Date.parse(r.t) < cyc).concat(data.forecast || []);
    const waves = waveSeries(recs, r => r.parts, beta, scale);
    const times = [...pred.keys()].sort((a, b) => a - b);
    const rows = hourly(times, waves, t => obs.has(t) ? { v: obs.get(t), obs: true } : pred.has(t) ? { v: pred.get(t) + resid + surgeAt(t), obs: false } : null);
    const waveTimes = new Set(waves.map(w => w.t));
    // A surge gap inside the expected STOFS run is flagged but still scored with zero surge;
    // beyond the run zero surge is the documented fallback. A lost wave hour is not scored.
    const surgeCycle = Date.parse(data.surge?.cycle);
    const surgeEnd = (Number.isFinite(surgeCycle) ? surgeCycle : cyc) + STOFS_HORIZON;
    for (const r of rows) {
      r.n = overtopPerHour(r, zc);
      r.fc = r.t >= cyc;
      r.surge = sg.has(r.t) ? sg.get(r.t) : null;
      r.incomplete = !waveTimes.has(r.t);
      r.noSurge = !r.obsLevel && r.t <= surgeEnd && r.surge == null;
    }
    const surgeSeries = [...sg].sort((a, b) => a[0] - b[0]);
    const buoyNow = waveSeries(data.buoy, buoyParts, beta, 1);

    return { surgeSeries, slowRef, surgeRefPeak: refPeak && rsg.has(refPeak.t) ? rsg.get(refPeak.t) : null, rows, refRows, refDay, refPeak, refHours, refN, refPmax, refHmax, zc, resid, residAuto, residRef, biasNow, biasAll, biasRef, scale, cyc, buoyNow, refBuoy: waveSeries(ref.buoy, buoyParts, beta, 1), refModel: waveSeries(ref.model, r => r.parts, beta, 1) };
  }

  // Enumerate expected UTC hours, then group into Pacific dates. This handles 23/25-hour
  // days and keeps a wholly missing day visible. Today's score is for the remaining hours only.
  // Missing hours can only add overtopping waves, so a partial window gets no ratio but does get
  // a lower bound (atLeast). It may raise an alarm; it may never be used to reassure.
  function days(rows, R, now) {
    const by = new Map(), rowAt = new Map(rows.map(r => [r.t, r]));
    const start = Math.floor(now / HOUR) * HOUR;
    const last = rows.reduce((t, r) => Math.max(t, r.t), start);
    const lastKey = DAY_KEY.format(last);
    for (let t = start; ; t += HOUR) {
      const key = DAY_KEY.format(t);
      if (!by.has(key)) {
        if (by.size >= 7 && t > last && key !== lastKey) break;
        by.set(key, { key, start: t, expected: 0, rows: [] });
      }
      const d = by.get(key);
      d.expected++;
      const row = rowAt.get(t);
      if (row && !row.incomplete && Number.isFinite(row.n)) d.rows.push(row);
    }
    return Array.from(by.values(), d => {
      const hours = d.rows.length;
      const complete = hours === d.expected && R.refHours === 24 && R.refN > 0;
      const peak = peakOf(d.rows);
      const sum = d.rows.reduce((s, r) => s + r.n, 0), n = complete ? sum : null;
      const atLeast = hours && R.refHours === 24 && R.refN > 0 ? sum / R.refN : null;
      const reach = atLeast == null ? null : peak.twl - R.refPeak.twl; // from usable hours only
      const ratio = complete ? n / R.refN : null;
      const Pmax = d.rows.reduce((m, r) => Math.max(m, r.P), 0);
      return { ...d, peak, n, ratio, atLeast, reach, noSurge: d.rows.filter(r => r.noSurge).length, dTwl: complete ? peak.twl - R.refPeak.twl : null,
        Pmax, hours, complete, status: complete ? status(ratio) : { key: "partial", label: "Partial data", icon: "?" } };
    });
  }

  function status(ratio) {
    if (ratio >= 1) return { key: "critical", label: "Exceeds Nov 25", icon: "\u25B2" };
    if (ratio >= 0.3) return { key: "serious", label: "Comparable", icon: "\u25C6" };
    if (ratio >= 0.03) return { key: "warning", label: "Elevated", icon: "\u25CF" };
    return { key: "good", label: "Well below", icon: "\u2713" };
  }

  root.WW = { waveMetrics, build, days, status, overtopFraction, REF_T0, REF_T1 };
})(typeof window !== "undefined" ? window : globalThis);
