# Shoreview wave watch

An experimental page that scores forecast surf and water level at Shoreview Avenue, Pacifica, California, against the storm of November 25, 2026.

> **Not a warning service.** Unofficial, may be wrong or out of date, and provided with no warranty or liability. A low score is not an all-clear. For safety decisions use the [National Weather Service](https://www.weather.gov/mtr/) and the [City of Pacifica](https://www.cityofpacifica.org/). In an emergency call 911. See [DISCLAIMER.md](DISCLAIMER.md).

**Page:** https://yipihey.github.io/shoreview-wave-watch/

## Run it on your own computer

Needs Python 3 and curl.

```
git clone https://github.com/yipihey/shoreview-wave-watch
cd shoreview-wave-watch
pip install netCDF4
python3 update.py forecast data.json
python3 -m http.server 8000
```

Open http://localhost:8000. Run the `update.py` line again whenever you want fresh data. New wave model runs appear about every six hours.

## Run your own copy on GitHub

1. Fork this repository.
2. In the fork, open Settings → Pages and set Source to **GitHub Actions**.
3. Open the Actions tab, enable workflows, choose **Update and deploy**, and press **Run workflow**.

After that it updates itself several times a day. GitHub often runs scheduled jobs late or skips one. No keys or accounts beyond GitHub are needed.

## Files

| File | What it is |
|---|---|
| `index.html` | The page |
| `core.js` | The runup and overtopping calculation |
| `coverage.test.js` | Tests for the scoring code (`node --test`) |
| `live.js` | Refreshes waves, tide, wind and official alerts in the visitor's browser |
| `live.test.js` | Tests for it |
| `update.py` | Downloads the public NOAA data |
| `data.json` | Latest downloaded data |
| `reference.json` | Data for November 25, 2026 |
| `cosmos_shoreview.jpg` | USGS CoSMoS cliff and flood projections over an OpenStreetMap base map |

## Data and licence

Forecasts and observations come from NOAA (GFS-Wave, NDBC, CO-OPS, STOFS, National Weather Service). Long-term projections are USGS CoSMoS v3.1 via Our Coast, Our Future. Base map © OpenStreetMap contributors, [ODbL](https://www.openstreetmap.org/copyright). None of them endorse this project.

The code is under the [MIT licence](LICENSE).
