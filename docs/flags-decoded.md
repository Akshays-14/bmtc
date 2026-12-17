# BMTC Live Flag Legend (`vehicles.json` field `row[6]`)

Decoded directly from **reclaim.city** documentation (`https://maps.reclaim.city/bmtc/llms.txt` and `https://maps.reclaim.city/bmtc/live.js`) and cross-checked against `https://maps.reclaim.city/bengaluru/rt/vehicles_info.json` during live daytime (`2026-12-14 11:16 IST`, **5,186 buses**) and night (`2026-12-14 01:26 IST`, **115 buses**) captures.

> Note from `bmtc/llms.txt`: BMTC flags are **not** the same as Chennai MTC flags (e.g., `g` in BMTC means GPS-derived route with no scheduled trips on the route, NOT ">2 km off route").

---

## 1. Uppercase Service-Family Flags (verified in `bmtc/llms.txt` + `vehicles_info.json.service`)

| Letter | Documented Meaning | `vehicles_info.json.service` | `BusType` Mapping | Daytime Count (11:16 IST, `n=5,186`) | Source |
|---|---|---|---|---:|---|
| *(none)* | Plain / city ordinary service | `null` | `ordinary` (or `ac_volvo` if `a` set) | 3,962 (incl. `u`/`n`/`o`/`g`/`hb`) | `bmtc/llms.txt` & feed |
| `V` | Vajra (AC city Volvo/electric AC) | `"Vajra (AC)"` | `vajra` | 309 (`aV`, `aVhb`, `aVu`, `aVo`, `aVn`, `Vhb`, `aVuo`, `aVg`) | `bmtc/llms.txt` |
| `F` | Metro feeder (`MF*`) | `"Metro feeder"` | `feeder` | 179 (`F`, `Fu`, `Fhb`, `Fo`, `Fn`) | `bmtc/llms.txt` |
| `B` | Big Circle | `"Big Circle"` | `ordinary` (tag: `big_circle`) | 166 (`B`, `Bu`, `Bhb`, `Bo`, `Bn`) | `bmtc/llms.txt` |
| `X` | Express | `"Express"` | `ordinary` (tag: `express`, or `ac_volvo` if `a`) | 160 (`X`, `Xhb`, `Xu`, `Xo`, `aX`, `aXo`, `aXhb`, `aXu`, `Xuo`, `Xn`) | `bmtc/llms.txt` |
| `S` | Callbus / shuttle | `"Callbus / shuttle"` | `ordinary` (tag: `shuttle`) | 153 (`S`, `Su`, `Shb`, `So`) | `bmtc/llms.txt` |
| `Z` | Special or contract service | `"Special or contract service"` | `ordinary` (tag: `special`, or `ac_volvo` if `a`) | 109 (`Z`, `Zu`, `Zhb`, `Zo`, `Zn`, `aZhb`, `Zg`) | `bmtc/llms.txt` |
| `K` | Vayu Vajra (airport, `KIA-*`) | `"Vayu Vajra (airport)"` | `vayu_vajra` | 98 (`aK`, `aKo`, `aKu`, `aKhb`, `Khb`, `aKn`) | `bmtc/llms.txt` |
| `D` | Depot run *(not in passenger service)* | `"Depot run"` | `ordinary` (tag: `depot_run`, `in_service=False`) | 37 (`Du`, `D`, `Dn`, `Dhb`, `Dg`) | `bmtc/llms.txt` |
| `C` | Chakra | `"Chakra"` | `ordinary` (tag: `chakra`) | 13 (`C`, `Cn`, `Chb`, `Co`, `Cu`) | `bmtc/llms.txt` |
| `R` | V-KSRTC | `"V-KSRTC"` | `ordinary` (tag: `v_ksrtc`) | 0 (documented in `bmtc/llms.txt`) | `bmtc/llms.txt` |

---

## 2. Lowercase Attribute & Status Flags

| Letter | Documented Meaning | Feed Presence (`n=5,186` daytime) | Effect in App | Source |
|---|---|---|---|---|
| `a` | AC equipped (`vehicles_info.ac = true`) | **436 buses** (`aK*`, `aV*`, `aX*`, `aZ*`, `ao`) | Adds `ac` tag; upgrades `ordinary` + `ac` to `ac_volvo` | `bmtc/llms.txt` |
| `e` | Electric (`vehicles_info.electric = true`) | **0 buses** (`null` for all 5,186 buses in live feed) | Would map to `electric`; filter chip shown as **not available from the feed** | `bmtc/llms.txt` |
| `l` | Low floor (`vehicles_info.low_floor = true`) | **0 buses** (`null` for all 5,186 buses in live feed) | Would map to `low_floor`; filter chip shown as **not available from the feed** | `bmtc/llms.txt` |
| `u` | Waiting at its terminus for its next trip | Present (`u`: 717, `Fu`: 39, `aVu`: 38, `Bu`: 22, `Du`: 21, `Zu`: 20, `Su`: 18, `Xu`: 15, `aKu`: 7, `aXu`: 4, `uo`: 2, `Xuo`: 2, `aVuo`: 1, `Cu`: 1) | `ServiceStatus.WAITING` (`in_service=True`) | `bmtc/llms.txt` |
| `n` | No trip assigned | Present (`n`: 54, `aVn`: 6, `Dn`: 5, `Zn`: 4, `Bn`: 3, `Fn`: 2, `Cn`: 1, `Xn`: 1, `aKn`: 1) | `ServiceStatus.OUT_OF_SERVICE` | `bmtc/llms.txt` |
| `p` | Stood at a depot or terminus >5 min away from next listed stop | 0 in 11:16 IST capture | `ServiceStatus.OUT_OF_SERVICE` | `bmtc/llms.txt` |
| `o` | BMTC trip progress does not match GPS position | Present (`o`: 153, `aKo`: 16, `Xo`: 15, `So`: 13, `Bo`: 10, `Zo`: 8, `aVo`: 8, `aXo`: 7, `Fo`: 3, `uo`: 2, `Xuo`: 2, `aVuo`: 1, `ao`: 1, `Co`: 1) | Known status flag (does not mark `BusType` unknown) | `bmtc/llms.txt` |
| `g` | BMTC tracking runs no trips on this route; route/stop/times come from GPS | Present (`g`: 18, `Dg`: 1, `Zg`: 1, `aVg`: 1) | Known status flag | `bmtc/llms.txt` |
| `hb` | Always paired as suffix `hb` (`hb`: 519, `aVhb`: 45, `Xhb`: 19, `Zhb`: 19, `Bhb`: 17, `Shb`: 16, `Fhb`: 16, `aKhb`: 7, `Dhb`: 4, `Vhb`: 2, `aZhb`: 2, `Chb`: 1, `Khb`: 1 = **683 rows**) | **Undocumented in `bmtc/llms.txt`** (correlated with active buses: `status=null` in 681/683 rows across scheduled/new/unmatched trips; ignored by `reclaim.city` UI) | Recognized in `known_status_flags` as benign collector suffix so vehicles classify by their service/attribute flags rather than failing to `unknown` | Observed directly in `vehicles.json` + `vehicles_info.json` (2026-12-14) |

---

## 3. Daytime vs Night Comparison (`2026-12-14 IST`)

| Metric | Night (`01:26 IST`) | Daytime (`11:16 IST`) | Source / Fleet Comparison |
|---|---:|---:|---|
| Live buses tracked | **115** | **5,186** | ~73–75% of researched ~6,885–7,100 BMTC fleet (`docs/sources.md`); remainder in depots, private charter, or non-transmitting |
| `ordinary` (incl. Express, Big Circle, Shuttle, Special, Chakra) | 49 (42.6%) | **4,552** (87.8%) | City buses operate heavily during daytime (`service=null` + `X`/`B`/`S`/`Z`/`C`/`D`) |
| `vajra` | 9 (7.8%) | **309** (6.0%) | Matches daytime AC Volvo corridor schedule |
| `vayu_vajra` | 56 (48.7%) | **98** (1.9%) | Airport buses run 24/7, dominating midnight share |
| `feeder` | 0 (0.0%) | **179** (3.5%) | Metro Feeder (`MF*`) stops late-night and peaks daytime |
| `ac_volvo` (AC without Vajra/KIA family) | 1 (0.9%) | **29** (0.6%) | AC Express (`aX*`), AC Special (`aZhb`), `ao` |
| `electric` | 0 (0.0%) | **0** (0.0%) | `vehicles_info.electric` is `null` for 100% of feed rows; undocumented in upstream telemetry |
| `low_floor` | 0 (0.0%) | **0** (0.0%) | `vehicles_info.low_floor` is `null` for 100% of feed rows |
| `unknown` | **0 (0.0%)** | **0 (0.0%)** | Every observed flag combination and service type resolves cleanly |

*(Note: Both captures were collected from `maps.reclaim.city` on 2026-12-14 IST — `01:26 IST` overnight and `11:16 IST` daytime morning. Automated hourly counts are now also recorded continuously in `data/history.db` via `backend/history_report.py`, so evening 6 PM IST snapshots can be compared directly from live history logs.)*
