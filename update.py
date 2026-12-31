#!/usr/bin/env python3
"""Shoreview wave watch - data updater.

Fetches (all NOAA, public domain):
  * GFS-Wave (WAVEWATCH III) point bulletin at NDBC 46026 from the NOAA open-data
    S3 archive -> swell partitions, latest forecast cycle + recent analyses
  * NDBC 46026 buoy observations (verification of the model)
  * CO-OPS 9414290 (San Francisco) tide predictions + observed water level (NAVD88)
  * STOFS-2D-Global storm-surge model at the same gauge (needs the netCDF4 package; installed on demand)
  * NWS gridded wind forecast for the Sharp Park grid cell

Usage:  python3 update.py forecast  data.json
        python3 update.py reference reference.json   (one-off, Nov 2026 event)
Needs python3, curl and the netCDF4 package (pip install netCDF4).
Unofficial and experimental: see DISCLAIMER.md. Not a warning service.
"""
import sys, os, json, subprocess, re, time, datetime as dt

S3 = "https://noaa-gfs-bdp-pds.s3.amazonaws.com"
WAVE_STN = "46026"
TIDE_STN = "9414290"
UTC = dt.timezone.utc


RETRY_WAITS = (5, 20, 45)      # seconds between tries


def curl(url, timeout=60, ok=lambda txt: True):
    """Fetch text, retrying network errors, server errors and answers that fail ok()."""
    for wait in RETRY_WAITS + (None,):
        r = subprocess.run(["curl", "-s", "-m", str(timeout), "-w", "\n%{http_code}", url], capture_output=True)
        txt, _, code = r.stdout.decode("utf-8", "replace").rpartition("\n")
        if r.returncode == 0 and code == "200" and ok(txt):
            return txt
        if code in ("403", "404"):       # not there: a retry won't help
            return None
        print("retry" if wait else "gave up", "http", code, "curl", r.returncode, url.split("?")[0], file=sys.stderr)
        if wait:
            time.sleep(wait)
    return None


def iso(t):
    return t.strftime("%Y-%m-%dT%H:%MZ")


# ---------------------------------------------------------------- GFS-Wave
def bull_url(cyc):
    return f"{S3}/gfs.{cyc:%Y%m%d}/{cyc:%H}/wave/station/bulls.t{cyc:%H}z/gfswave.{WAVE_STN}.bull"


def parse_bull(txt, cyc):
    """rows: {t, hs, parts:[[Hs,Tp,dir_from],...]}  (bulletin dir is 'toward'; converted to 'from')"""
    rows, prev = [], None
    for line in txt.splitlines():
        m = re.match(r"\s*\|\s*(\d+)\s+(\d+)\s*\|\s*([\d.]+)\s+\d+\s*[\d\s]*\|(.*)", line)
        if not m:
            continue
        day, hour, hst = int(m.group(1)), int(m.group(2)), float(m.group(3))
        base = prev or cyc
        t = base.replace(day=1, hour=hour, minute=0)
        # resolve day-of-month, handling month rollover
        cand = None
        for add in (0, 1):
            y, mo = base.year, base.month + add
            if mo > 12:
                y, mo = y + 1, 1
            try:
                c = dt.datetime(y, mo, day, hour, tzinfo=UTC)
            except ValueError:
                continue
            if c >= base - dt.timedelta(hours=1):
                cand = c
                break
        if cand is None:
            continue
        prev = cand
        parts = []
        for cell in m.group(4).split("|"):
            nums = re.findall(r"[\d.]+", cell.replace("*", " "))
            if len(nums) >= 3:
                h, tp, d = float(nums[0]), float(nums[1]), float(nums[2])
                parts.append([h, tp, (d + 180) % 360])
        rows.append({"t": iso(cand), "hs": hst, "parts": parts})
    return rows


def latest_cycle(now):
    c = now.replace(minute=0, second=0, microsecond=0)
    c = c.replace(hour=c.hour // 6 * 6)
    for _ in range(12):
        txt = curl(bull_url(c))
        if txt and "Cycle" in txt:
            return c, txt
        c -= dt.timedelta(hours=6)
    raise SystemExit("no GFS-Wave cycle found")


def analyses(t0, t1):
    """Stitch hours 0-5 of every 6-hourly cycle between t0 and t1 -> hourly model 'analysis' series."""
    out, c = [], t0
    while c <= t1:
        txt = curl(bull_url(c))
        if txt:
            rows = parse_bull(txt, c)
            end = iso(c + dt.timedelta(hours=5))
            out += [r for r in rows if r["t"] <= end]
        c += dt.timedelta(hours=6)
    return out


# ---------------------------------------------------------------- NDBC buoy
def ndbc(kind):
    txt = curl(f"https://www.ndbc.noaa.gov/data/realtime2/{WAVE_STN}.{kind}", 90) or ""
    rows = []
    for line in txt.splitlines():
        if line.startswith("#"):
            continue
        f = line.split()
        if len(f) < 10:
            continue
        t = dt.datetime(int(f[0]), int(f[1]), int(f[2]), int(f[3]), int(f[4]), tzinfo=UTC)
        rows.append((t, f[5:]))
    return rows


def num(x):
    try:
        return float(x)
    except ValueError:
        return None


def buoy_series(t0, t1):
    """Hourly-ish buoy obs. From .spec: Hs, swell H/T, windsea H/T, MWD. From .txt: wind."""
    spec = [(t, f) for t, f in ndbc("spec") if t0 <= t <= t1]
    met = [(t, f) for t, f in ndbc("txt") if t0 <= t <= t1]
    out = []
    for t, f in sorted(spec):
        if t.minute >= 30:      # keep one record per hour
            continue
        r = {"t": iso(t.replace(minute=0)), "hs": num(f[0]), "swh": num(f[1]), "swp": num(f[2]),
             "wwh": num(f[3]), "wwp": num(f[4]), "apd": num(f[8]), "mwd": num(f[9])}
        if r["hs"] is not None:
            out.append(r)
    wind = []
    for t, f in sorted(met):
        if t.minute >= 30:
            continue
        w = {"t": iso(t.replace(minute=0)), "wdir": num(f[0]), "wspd": num(f[1]), "gst": num(f[2]), "dpd": num(f[4])}
        if w["wspd"] is not None:
            wind.append(w)
    return out, wind


# ---------------------------------------------------------------- CO-OPS tides
def coops(product, t0, t1, extra=""):
    url = ("https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?"
           f"begin_date={t0:%Y%m%d}&end_date={t1:%Y%m%d}&station={TIDE_STN}&product={product}"
           f"&datum=NAVD&time_zone=gmt&units=metric&format=json&application=shoreview_wave_watch{extra}")
    def usable(txt):
        try:
            j = json.loads(txt)
        except ValueError:
            return False
        # "No data was found" is the normal answer for products that lag by weeks, but not for these two
        return bool(j.get("predictions") or j.get("data")) or product not in ("predictions", "water_level")
    txt = curl(url, ok=usable)
    if not txt:
        return []
    j = json.loads(txt)
    rows = j.get("predictions") or j.get("data") or []
    out = []
    for r in rows:
        v = num(r.get("v", ""))
        if v is None:
            continue
        o = {"t": r["t"].replace(" ", "T") + "Z", "v": v}
        if "type" in r:
            o["type"] = r["type"]
        out.append(o)
    return out


def tides(t0, t1, with_obs_until=None):
    d = {"datum": "NAVD88", "station": TIDE_STN,
         "pred": coops("predictions", t0, t1, "&interval=h"),
         "hilo": coops("predictions", t0, t1, "&interval=hilo")}
    if with_obs_until:
        obs = coops("hourly_height", t0, with_obs_until)
        last = obs[-1]["t"] if obs else ""
        # recent days: only preliminary 6-minute data exist -> keep on-the-hour samples
        raw = coops("water_level", max(t0, with_obs_until - dt.timedelta(days=28)), with_obs_until)
        obs += [r for r in raw if r["t"].endswith(":00Z") and r["t"] > last]
        d["obs"] = obs
        if with_obs_until > t0:
            hi = coops("high_low", t0, with_obs_until)   # verified/prelim observed highs & lows
            if hi:
                d["obs_hilo"] = hi
    return d


# ---------------------------------------------------------------- STOFS storm surge
STOFS = "https://noaa-gestofs-pds.s3.amazonaws.com"


def stofs_url(cyc, kind):
    return f"{STOFS}/stofs_2d_glo.{cyc:%Y%m%d}/stofs_2d_glo.t{cyc:%H}z.points.{kind}.nc"


def stofs_one(cyc, tmp):
    """Weather-driven surge at the tide station from one STOFS-2D-Global run:
    (combined water level without bias correction) - (model harmonic tide). Returns {iso: metres}."""
    try:
        import netCDF4
    except ImportError:
        subprocess.run([sys.executable, "-m", "pip", "install", "-q", "--break-system-packages", "netCDF4"])
        import netCDF4
    z = {}
    for kind in ("cwl.noanomaly", "htp"):
        path = os.path.join(tmp, kind + ".nc")
        r = subprocess.run(["curl", "-s", "-f", "-m", "400", "-o", path, stofs_url(cyc, kind)])
        if r.returncode != 0:
            return None
        d = netCDF4.Dataset(path)
        names = [b"".join(x).decode("latin1") for x in d["station_name"][:].data]
        i = next(k for k, n in enumerate(names) if TIDE_STN in n)
        m = re.search(r"since (\d+)-(\d+)-(\d+) (\d+):(\d+)", d["time"].units)
        base = dt.datetime(*map(int, m.groups()), tzinfo=UTC)
        z[kind] = (base, d["time"][:].data, d["zeta"][:, i].filled(float("nan")))
        d.close()
        os.remove(path)
    base, tt, a = z["cwl.noanomaly"]
    b = z["htp"][2]
    out = {}
    for k in range(len(tt)):
        t = base + dt.timedelta(seconds=float(tt[k]))
        v = float(a[k] - b[k])
        if t.minute == 0 and v == v and abs(v) < 5:
            out[iso(t)] = round(v, 3)
    return out


def surge(now):
    import tempfile
    tmp = tempfile.mkdtemp()
    c = now.replace(minute=0, second=0, microsecond=0)
    c = c.replace(hour=c.hour // 6 * 6)
    latest = None
    for _ in range(8):
        r = subprocess.run(["curl", "-s", "-f", "-I", "-m", "30", stofs_url(c, "cwl.noanomaly")], capture_output=True)
        if r.returncode == 0:
            latest = c
            break
        c -= dt.timedelta(hours=6)
    if latest is None:
        return None
    merged = {}
    for back in (72, 48, 24, 0):          # older runs first; newer runs overwrite
        one = stofs_one(latest - dt.timedelta(hours=back), tmp)
        if one:
            merged.update(one)
    if not merged:
        return None
    return {"cycle": iso(latest), "station": TIDE_STN,
            "series": [{"t": t, "v": v} for t, v in sorted(merged.items())]}


# ---------------------------------------------------------------- NWS wind forecast
def nws_wind():
    p = None
    for attempt in range(4):          # this endpoint fails intermittently
        txt = subprocess.run(["curl", "-s", "-f", "-m", "60", "-A", "shoreview-wave-watch (github.com/yipihey/shoreview-wave-watch)",
                              "https://api.weather.gov/gridpoints/MTR/81,100"], capture_output=True).stdout
        try:
            p = json.loads(txt)["properties"]
            break
        except Exception:
            time.sleep(5 * (attempt + 1))
    if p is None:
        return None
    def expand(key, scale):
        out = {}
        for v in p.get(key, {}).get("values", []):
            if v["value"] is None:
                continue
            start, dur = v["validTime"].split("/")
            t0 = dt.datetime.fromisoformat(start)
            m = re.match(r"P(?:(\d+)D)?(?:T(\d+)H)?", dur)
            n = int(m.group(1) or 0) * 24 + int(m.group(2) or 0)
            for h in range(max(n, 1)):
                out[iso(t0 + dt.timedelta(hours=h))] = round(v["value"] * scale, 2)
        return out
    spd, gst, drc = expand("windSpeed", 1 / 3.6), expand("windGust", 1 / 3.6), expand("windDirection", 1)
    return [{"t": t, "spd": spd[t], "gst": gst.get(t), "dir": drc.get(t)} for t in sorted(spd)]


def nws_alerts():
    """Fallback copy of the official alerts, for when a visitor's browser can't reach the NWS."""
    txt = subprocess.run(["curl", "-s", "-f", "-m", "60", "--retry", "3", "-A", "shoreview-wave-watch (github.com/yipihey/shoreview-wave-watch)",
                          "https://api.weather.gov/alerts/active?point=37.64,-122.49"], capture_output=True).stdout
    try:
        keep = ("event", "status", "messageType", "onset", "effective", "ends", "expires", "description")
        feats = [{"properties": {k: f["properties"].get(k) for k in keep}} for f in json.loads(txt)["features"]]
        return {"t": iso(dt.datetime.now(UTC)), "data": {"features": feats}}
    except Exception:
        return None


def reuse_previous(data, path, now, max_age=dt.timedelta(hours=48)):
    """If one source is down, keep its last good values (up to 48 h old) instead of failing the update."""
    try:
        with open(path) as f:
            old = json.load(f)
    except (OSError, ValueError):
        return
    oldest = iso(now - max_age)
    prev = old.get("tide", {}).get("obs") or []
    if len(data["tide"]["obs"]) < 24 and prev and prev[-1]["t"] >= oldest:
        new = {r["t"]: r for r in data["tide"]["obs"]}
        data["tide"]["obs"] = sorted({**{r["t"]: r for r in prev}, **new}.values(), key=lambda r: r["t"])
        print("warning: tide gauge unavailable, reusing readings up to", prev[-1]["t"])
    for k, last in (("buoy", lambda v: v[-1]["t"]), ("wind", lambda v: v[-1]["t"]), ("surge", lambda v: v["cycle"])):
        if not data[k] and old.get(k) and last(old[k]) >= oldest:
            data[k] = old[k]
            print("warning:", k, "unavailable, reusing data from", last(old[k]))


# ---------------------------------------------------------------- main
def main():
    mode, path = sys.argv[1], sys.argv[2]
    now = dt.datetime.now(UTC)
    if mode == "reference":
        t0 = dt.datetime(2026, 11, 22, 0, tzinfo=UTC)
        t1 = dt.datetime(2026, 11, 28, 18, tzinfo=UTC)
        buoy, wind = buoy_series(t0, t1 + dt.timedelta(hours=6))
        data = {"event": "2026-11-25", "wave_station": WAVE_STN,
                "model": analyses(t0, t1), "buoy": buoy, "wind": wind,
                "tide": tides(t0, t1, with_obs_until=t1)}
    else:
        cyc, txt = latest_cycle(now)
        fc = parse_bull(txt, cyc)
        back = cyc - dt.timedelta(days=5)
        buoy, wind = buoy_series(back, now)
        data = {"generated": iso(now), "cycle": iso(cyc), "wave_station": WAVE_STN,
                "forecast": fc, "analysis": analyses(back, cyc - dt.timedelta(hours=6)),
                "buoy": buoy, "wind": wind,
                "tide": tides(back, cyc + dt.timedelta(days=17), with_obs_until=now),
                "surge": surge(now), "wind_fc": nws_wind(), "alerts": nws_alerts()}
        reuse_previous(data, path, now)
        # never replace a good file with a broken one: the page flags old data as stale
        missing = [k for k, v in (("forecast", data["forecast"]), ("tide predictions", data["tide"]["pred"]),
                                  ("tide observations", data["tide"]["obs"])) if len(v) < 24]
        if missing:
            raise SystemExit("essential data missing, keeping the old file: " + ", ".join(missing))
        for k in ("buoy", "surge", "wind_fc"):
            if not data[k]:
                print("warning: no", k, "data in this update")
    with open(path + ".tmp", "w") as f:
        json.dump(data, f, separators=(",", ":"))
    os.replace(path + ".tmp", path)
    print(mode, "ok", {k: (len(v) if isinstance(v, list) else "") for k, v in data.items()})


if __name__ == "__main__":
    main()
