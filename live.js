/* Shoreview wave watch - live refresh in the visitor's browser.
   data.json is built on GitHub every few hours. These functions bring it up to date from the public
   NOAA/NWS services that browsers may read directly: waves, tide gauge, wind and official alerts.
   The buoy and the storm surge model can't be read this way and stay as they are in data.json. */
(function (root) {
  const HOUR = 3600e3, SITE = "37.64,-122.49", STATION = "9414290";
  const S3 = "https://noaa-gfs-bdp-pds.s3.amazonaws.com";
  const COOPS = "https://api.tidesandcurrents.noaa.gov/api/prod/datagetter";
  const iso = t => new Date(t).toISOString().slice(0, 16) + "Z";
  const ymd = t => iso(t).slice(0, 10).replace(/-/g, "");
  const get = async (url, kind) => {
    const r = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error(r.status + " " + url);
    return r[kind]();
  };

  // Same rules as parse_bull in update.py: {t, hs, parts:[[Hs, Tp, direction from], ...]}
  function parseBull(txt, cyc) {
    const rows = []; let prev = cyc;
    for (const line of txt.split("\n")) {
      const m = /^\s*\|\s*(\d+)\s+(\d+)\s*\|\s*([\d.]+)\s+\d+\s*[\d\s]*\|(.*)/.exec(line);
      if (!m) continue;
      const b = new Date(prev), day = +m[1]; let t = null;
      for (const add of [0, 1]) {
        const c = new Date(Date.UTC(b.getUTCFullYear(), b.getUTCMonth() + add, day, +m[2]));
        if (c.getUTCDate() === day && +c >= prev - HOUR) { t = +c; break; }
      }
      if (t == null) continue;
      prev = t;
      const parts = [];
      for (const cell of m[4].split("|")) {
        const n = (cell.replace(/\*/g, " ").match(/[\d.]+/g) || []).map(Number);
        if (n.length >= 3) parts.push([n[0], n[1], (n[2] + 180) % 360]);
      }
      rows.push({ t: iso(t), hs: +m[3], parts });
    }
    return rows;
  }

  // Newest complete wave run after data.cycle, or data unchanged if there is none.
  async function waves(data, now) {
    const have = Date.parse(data.cycle); let failed = null;
    for (let c = Math.floor(now / (6 * HOUR)) * 6 * HOUR; c > have; c -= 6 * HOUR) {
      const hh = iso(c).slice(11, 13);
      const r = await fetch(`${S3}/gfs.${ymd(c)}/${hh}/wave/station/bulls.t${hh}z/gfswave.46026.bull`, { cache: "no-store", signal: AbortSignal.timeout(20000) });
      if (r.status === 404 || r.status === 403) continue;   // not published yet
      if (!r.ok) { failed = r.status; continue; }
      const rows = parseBull(await r.text(), c);
      if (rows.length < 300) continue;                       // still being written
      // hours already past come from the run they were forecast by
      const past = data.forecast.filter(x => Date.parse(x.t) < c && Date.parse(x.t) >= have);
      return { ...data, cycle: iso(c), forecast: rows, analysis: data.analysis.filter(x => Date.parse(x.t) < have).concat(past) };
    }
    if (failed) throw new Error("wave run " + failed);
    return data;
  }

  async function tide(data, now) {
    const q = `station=${STATION}&datum=NAVD&time_zone=gmt&units=metric&format=json&application=shoreview_wave_watch`;
    const rows = async (product, t0, t1) => {
      const j = await get(`${COOPS}?product=${product}&begin_date=${ymd(t0)}&end_date=${ymd(t1)}&${q}`, "json");
      return (j.predictions || j.data || []).filter(r => r.v !== "" && Number.isFinite(+r.v)).map(r => ({ t: r.t.replace(" ", "T") + "Z", v: +r.v }));
    };
    const last = data.tide.obs.length ? data.tide.obs.at(-1).t : "";
    const start = Math.max(last ? Date.parse(last) : 0, now - 5 * 24 * HOUR);
    const obs = (await rows("water_level", start, now)).filter(r => r.t.endsWith(":00Z") && r.t > last);
    let pred = data.tide.pred;
    const end = Date.parse(data.forecast.at(-1).t), lastPred = pred.at(-1).t;
    if (Date.parse(lastPred) < end) pred = pred.concat((await rows("predictions&interval=h", Date.parse(lastPred), end + 24 * HOUR)).filter(r => r.t > lastPred));
    return { ...data, tide: { ...data.tide, pred, obs: data.tide.obs.concat(obs) } };
  }

  // Same as nws_wind in update.py
  function parseWind(p) {
    const expand = (key, k) => {
      const o = new Map();
      for (const v of (p[key] || {}).values || []) {
        if (v.value == null) continue;
        const [s, dur] = v.validTime.split("/"), m = /^P(?:(\d+)D)?(?:T(\d+)H)?/.exec(dur), t0 = Date.parse(s);
        const n = Math.max(1, (+m[1] || 0) * 24 + (+m[2] || 0));
        for (let h = 0; h < n; h++) o.set(iso(t0 + h * HOUR), +(v.value * k).toFixed(2));
      }
      return o;
    };
    const s = expand("windSpeed", 1 / 3.6), g = expand("windGust", 1 / 3.6), d = expand("windDirection", 1);
    return [...s.keys()].sort().map(t => ({ t, spd: s.get(t), gst: g.get(t) ?? null, dir: d.get(t) ?? null }));
  }
  async function wind(data) {
    const w = parseWind((await get("https://api.weather.gov/gridpoints/MTR/81,100", "json")).properties);
    if (!w.length) throw new Error("no wind data");
    return { ...data, wind_fc: w };
  }

  // Every active official alert for this spot, whatever its type, most serious first.
  const RANK = e => /warning/i.test(e) ? 0 : /watch/i.test(e) ? 1 : /advisory/i.test(e) ? 2 : 3;
  function parseAlerts(j, now) {
    if (!j || !Array.isArray(j.features)) throw new Error("unexpected alert data");
    const out = [];
    for (const { properties: p } of j.features) {
      const ends = p.ends || p.expires;
      if (p.status !== "Actual" || p.messageType === "Cancel" || (ends && Date.parse(ends) <= now)) continue;
      const d = (p.description || "").replace(/\r/g, ""), w = /\*\s*WHAT\.\.\.([\s\S]*?)(?=\n\s*\n|\n\*|$)/.exec(d);
      let what = (w ? w[1] : "").replace(/\s+/g, " ").trim();
      // one bulletin can cover several alerts: "For the High Surf Warning, ... For the ..."
      const own = what.split(/(?=For the [A-Z])/).find(s => s.startsWith("For the " + p.event + ","));
      if (own) { what = own.slice(("For the " + p.event + ",").length).trim(); what = what[0].toUpperCase() + what.slice(1); }
      out.push({ event: p.event, onset: p.onset || p.effective, ends: p.ends || null, what, instruction: null });
    }
    const seen = new Set();
    return out.sort((a, b) => RANK(a.event) - RANK(b.event) || Date.parse(a.onset) - Date.parse(b.onset))
      .filter(a => { const k = a.event + a.onset + a.ends; return !seen.has(k) && seen.add(k); });
  }
  const alertLink = e => "https://forecast.weather.gov/wwamap/wwatxtget.php?cwa=mtr&wwa=" + encodeURIComponent(e.toLowerCase());
  const alerts = async now => parseAlerts(await get("https://api.weather.gov/alerts/active?point=" + SITE, "json"), now);

  // Apply each source on its own, so one failure never blocks the others.
  async function refresh(data, now) {
    const ok = {};
    for (const [k, f] of Object.entries({ waves, tide, wind })) {
      try { data = await f(data, now); ok[k] = true; } catch (e) { ok[k] = false; }
    }
    if (ok.waves && ok.tide) data = { ...data, generated: iso(now), live: true };
    return data;
  }
  root.LIVE = { parseBull, parseWind, parseAlerts, alertLink, alerts, refresh, rank: RANK };
})(typeof window !== "undefined" ? window : globalThis);
