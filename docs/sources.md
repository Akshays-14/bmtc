# BMTC Research Sources & Verification Log

Retrieval date: **2026-12-14**

All external facts used in the application (app flows, service categories, fares, helplines, and official feedback/info links) are recorded below with independent cross-checks and confidence notes. Items that could not be fully verified from official tables are explicitly marked **unverified** and kept in configuration files (`shared/helplines.json`, `shared/fares_fallback.json`, `shared/bus_types.json`).

> **Product Scope Note**: This web app is strictly a **live tracker and transit information provider**. Ticketing, pass purchases, UPI/NCMC, Metro QR, and bus booking are intentionally out of scope by design and are excluded from UI and links.

---

## 1. Official Namma BMTC 2.0 App Flows (UX Parity Reference)

| Feature / Screen | Verified Behavior | Sources (Cross-checked) | Confidence |
|---|---|---|---|
| **Home / Dashboard & "Where to?"** | Central map/home view with "Where to?" trip prompt, Home/Work/Favorite shortcuts, nearby stops, and SOS quick access. | 1. Google Play Store (`com.bmtc.bmtcavls.two`) <br> 2. Indian Express / The Hindu Namma BMTC 2.0 coverage | **High** |
| **Live Tracking ("Track")** | Real-time GPS bus markers on map + following a selected bus with next-stop ETAs. | 1. Google Play Store (`com.bmtc.bmtcavls.two`) <br> 2. Apple App Store (`id6450756775`) | **High** |
| **Nearby Stops & TTMCs** | Uses GPS to list closest bus stops with distance and upcoming services. | 1. Apple App Store (`id6450756775`) <br> 2. The Hindu walkthrough | **High** |
| **Journey Planner ("Where to?")** | Origin/destination search, swap, time selection, direct + transfer routes, travel time, and estimated fare. | 1. Google Play Store (`com.bmtc.bmtcavls.two`) <br> 2. The Hindu Namma BMTC 2.0 report | **High** |
| **Fare Calculator** | Select boarding stop, destination stop, and service category to view trip fare before travel. *(Official app shows informational fare; passenger count selector is omitted or 1-to-N informational multiplier where not documented in store listing).* | 1. Apple App Store (`id6450756775`) <br> 2. BLRPost / Google Play listing | **High** (passenger count multiplier in calculator UI is **unverified** as an official app control; kept as an optional informational multiplier) |
| **Timetable & Route List** | Browse routes, view UP/DOWN directions, stop-wise timeline, first/last bus, and scheduled departures. | 1. Google Play Store (`com.bmtc.bmtcavls.two`) <br> 2. Apple App Store (`id6450756775`) | **High** |
| **Feedback & Grievance** | Official grievance portal (`http://crm.mybmtc.com/`), email (`complaints@mybmtc.com`), and main portal (`https://mybmtc.karnataka.gov.in`). | 1. `mybmtc.com` grievance references <br> 2. IndiaCustomerCare / The Hindu | **Medium–High** |

---

## 2. BMTC Fleet & Service Types

| Service / Fleet Category | Description & Identifiers | Sources | Confidence |
|---|---|---|---|
| **Ordinary / Bengaluru Sarige** | Standard non-AC diesel high-floor buses; backbone city/suburban routes. Shakti scheme free travel for eligible women/transgender Karnataka residents. | 1. Karnataka.com BMTC overview <br> 2. GTFS `routes.txt`, `vehicles_info.json` | **High** |
| **Express** | Limited-stop non-AC routes (`X` flag, `Express` service). | 1. `reclaim.city` `bmtc/llms.txt` & `vehicles_info.json` <br> 2. GTFS `routes.txt` | **High** |
| **Low Floor (Non-AC)** | Accessible low-floor non-AC buses (`l` flag, `low_floor: true` in `vehicles_info.json`). | 1. Wikipedia / Karnataka.com <br> 2. `reclaim.city` `vehicles_info.json` | **High** |
| **Vajra (AC)** | Air-conditioned city buses (`V` flag, `service: "Vajra (AC)"`, or `V-` route prefix). | 1. Wikipedia BMTC article <br> 2. `reclaim.city` `vehicles_info.json` + GTFS `routes.txt` | **High** |
| **Vayu Vajra (Airport AC)** | 24/7 AC services to Kempegowda International Airport (`KIA-*` routes, `K` flag, `service: "Vayu Vajra (airport)"`). | 1. `bengaluruairport.com` <br> 2. `reclaim.city` `bmtc/llms.txt` + `vehicles_info.json` | **High** |
| **Electric (`electric_a`, `electric_b`)** | Battery-electric buses split into AC electric (`electric_a`) and non-AC electric (`electric_b`). Identified by `e` flag or `electric: true`. | 1. The Hindu & Times of India (GCC e-bus induction) <br> 2. `reclaim.city` `vehicles_info.json` | **High** |
| **Metro Feeder (`feeder`)** | Short/last-mile routes to Namma Metro (`MF-*`, `F` flag, `service: "Metro feeder"`). | 1. Karnataka.com & Wikipedia BMTC <br> 2. `reclaim.city` `vehicles_info.json` | **High** |
| **Big Circle / Chakra / Shuttle / Special** | `B` (`Big Circle`), `C` (`Chakra`), `S` (`Callbus / shuttle`), `D` (`Depot run`), `Z` (`Special or contract`), `R` (`V-KSRTC`). | 1. `reclaim.city` `bmtc/llms.txt` <br> 2. Live `vehicles_info.json` | **High** |
### Official Fleet Size vs Live Feed Coverage (2025–2026)
| Metric | Researched Fleet Size | Observed in Live Feed (`reclaim.city`) | Gap Explanation | Sources |
|---|---:|---|---|---|
| **Total Operating Fleet** | **~6,885 – 7,100 buses** (>6,000 daily schedules) | **92 buses** (01:03 IST night) / **998 buses** (23:33 IST evening) | Night hours have minimal service (mostly `KIA` airport & night trunk routes); even during active hours, not all BMTC/GCC buses report into the public feed continuously. | 1. Wikipedia BMTC <br> 2. The Hindu / ConstructionWorld (2025–2026) |
| **Electric Buses** | **~1,700 – 1,800 buses** (~25% of fleet: Tata, Switch, JBM under GCC; +4,500 sanctioned under PM e-Drive) | **0 tagged `electric: true` or `e`** (92/92 and 996/996 `None`) | Upstream `vehicles_info.json` omits `electric`, `low_floor`, `depot`, and `operator` when not supplied by BMTC's public feed (`"A key is left out when not known"`). | 1. Sustainable-Bus / The Hindu <br> 2. Live `vehicles_info.json` |
| **AC Vajra & Vayu Vajra** | Includes **235 electric Vajra** + **85+ electric Vayu Vajra** + diesel Volvos | **55 AC** at 01:03 IST (`46` Vayu Vajra, `8` Vajra, `1` AC Express); **173 AC** at 23:33 IST | `ac: true` and `service` (`Vayu Vajra (airport)`, `Vajra (AC)`) ARE reliably reported. | 1. The Hindu / New Indian Express <br> 2. Live `vehicles_info.json` |
| **Low-Floor / Non-Low-Floor** | Modern e-buses & Volvos are low-floor; legacy diesel non-AC buses are high-floor | **0 tagged `low_floor`** in observed snapshots | `low_floor` is omitted upstream; uncertain buses stay `ordinary` (never guessed as `old_non_lowfloor`). | 1. New Indian Express <br> 2. Live `vehicles_info.json` |

> **Electric Category Merge**: Because `electric_a` and `electric_b` cannot be distinguished in the real Bengaluru feed (`electric` is `None` for 100% of observed buses), we merged them into a single **`electric`** `BusType` in `shared/bus_types.json` rather than inventing a split.

### `old_non_lowfloor` live classification | `vehicles_info.json` omits `low_floor` when unknown; only explicit `low_floor: false` (non-AC) maps to `old_non_lowfloor`. Uncertain non-AC buses safely remain `ordinary` (or `unknown` if unrecognized). | 1. Live `vehicles_info.json` payload inspection | **Unverified** (upstream rarely sets `low_floor: false`) |

---

## 3. BMTC Fare Structure & GTFS Validation

### Researched Fare Chart (`docs/sources.md` -> Fare Chart Screen)
| Service Category | Minimum Fare | Maximum Fare | Rules & Notes | Sources | Confidence |
|---|---:|---:|---|---|---|
| **Ordinary / Express (Non-AC)** | **₹10** (first ~2 km / stage 1) | **₹45** | Stage-based; Shakti Scheme ₹0 for eligible women & transgender Karnataka residents; night 1.5x surcharge **abolished** (24/7 standard fare). | 1. UrbanAcres / IBTimes India (2025 revision) <br> 2. Hindustan Times / BengaluruBus.one | **High** |
| **Vajra (AC City)** | **₹20** | **₹90** | Stage-based AC city services; standard fare applies day and night. | 1. MapMyTimes / AngelOne <br> 2. GTFS `fare_rules.txt` (`V-500CA`: ₹20–₹60) | **High** |
| **Vayu Vajra (KIA Airport AC)** | **₹150** *(reported hub floor; ₹20–₹35 short intermediate city hops in GTFS)* | **₹425** *(reported hub ceiling; up to ₹460 on `KIA-8C` in GTFS)* | Hub-based airport corridors (`KIA-*`); 24/7 service. | 1. MyPropertyPoint / BengaluruBus.one <br> 2. GTFS `fare_rules.txt` (`KIA-9`, `KIA-14`, `KIA-8C`) | **Medium–High** |
| **Exact Stage-by-KM Slab Table** | — | — | Exact per-stage distance boundaries beyond min/max caps are not published as a machine-readable CSV; `1,279` `BMTC-API:*` routes missing from `fare_rules.txt` use distance estimates marked `Approximate`. | 1. Citizen Matters Bengaluru <br> 2. GTFS `fare_rules.txt` | **Unverified** |

### Validation & KIA-8C Mismatch Resolution (12 Sample Trips)
- **11 / 12** GTFS `fare_rules.txt` sample trips matched researched bounds (`500-CA` ₹10–₹40, `500-A` ₹10–₹38, `G-4` ₹10–₹38, `401-K` ₹10–₹42, `252-E` ₹10–₹35, `V-500CA` ₹20–₹60, `KIA-9` ₹335, `KIA-14` ₹350).
- **KIA-8C Mismatch**:
  - `fare_rules.txt` value: **₹460** (`Chandapura -> Airport Trumpet`, `44.28 km`), plus short airport toll-zone anomalies (`Military Dairy Farm -> Navayuga Toll` `0.03 km` = `₹215` in GTFS).
  - Researched reported ceiling: **₹425** (hub-to-airport reports).
  - **Resolution in App**: When `fare_rules.txt` has a route fare (e.g. `₹460` for `KIA-8C`), the app displays the **`fare_rules.txt` value** with an `"Airport service (KIA) — toll/zone rules may apply; reported city-hub ceiling ₹425"` note, guards `<0.5 km` toll-zone anomalies (`>₹80`), and lists `KIA-8C` max-fare discrepancy under **Unverified items**.

---

## 4. Verified Helplines & Feedback Contacts

Stored in [shared/helplines.json](file:///C:/Users/Akshay/.gemini/antigravity/scratch/bmtc-live/shared/helplines.json):

| Service | Contact | Sources (Cross-checked) | Status in App |
|---|---|---|---|
| **National / Karnataka Emergency (ERSS)** | `112` | `myscheme.gov.in` & Karnataka Police / NIC (`dk.nic.in`) | **Verified & Visible** |
| **Women's Helpline (24x7)** | `181` | Karnataka / NIC Women Helpline directory (`tnsw.in`, `dk.nic.in`) | **Verified & Visible** |
| **Women Police Helpline** | `1091` | Karnataka NIC district directory (`dk.nic.in`) | **Verified & Visible** |
| **Bengaluru City Police Control Room** | `100` | Karnataka NIC district directory (`dk.nic.in`) | **Verified & Visible** |
| **BMTC Control Room / General Enquiry** | `080-22483777` | `mybmtc.karnataka.gov.in`, Namma BMTC listing, `indiacustomercare.com` | **Verified & Visible** |
| **BMTC Official Feedback / Grievance** | `https://mybmtc.karnataka.gov.in`, `http://crm.mybmtc.com/`, `complaints@mybmtc.com` | `mybmtc.com` / `mybmtc.karnataka.gov.in` | **Verified & Visible** |
| **BMTC WhatsApp Support** | `77609 91212` | Single directory (`indiacustomercare.com`) | **Unverified — Hidden in UI** |
| **BMTC Toll-Free 1800 Helpline** | *Not verified in crawl* | — | **Unverified — Omitted** |

---

## 5. 3D Bus Models & Licensing Status (Updated `2026-12-14`)

Two distinct 3D asset sets are supported cleanly via `VITE_MODEL_SET` (`"original"` default vs `"private"` local-only):

1. **Public Default Set — `frontend/public/assets/models-original/` (`original`)**:
   - **Files**: `city-ordinary.glb`, `city-lowfloor.glb`, `ac-coach.glb`, `airport-ev.glb`, `ev-12m.glb`, `ev-9m.glb`, and `models.json`.
   - **Provenance**: Self-authored procedural GLBs generated for this project (`models.json` note: *"Geometry generated from scratch by a script. No third-party model, texture or file was used or copied."*). Contains zero third-party meshes or textures.
   - **License**: **`[LICENSE PLACEHOLDER — owner to choose final license terms; do not assume CC0 until confirmed by project owner]`**.
2. **Private Local-Testing Set — `frontend/public/assets/models-private/` & `models-private-lod/` (`private`)**:
   - **Files**: `ordinary-bs4.glb`, `sarige-bs6.glb`, `vajra-volvo.glb`, `vayuvajra-ev.glb`, `tata-ev.glb`, `astra-switch.glb` (+ generated LOD1/LOD2 files in gitignored `models-private-lod/`).
   - **Audit checked (`2026-12-14`)**: `https://api.github.com/users/reclaimchennai/repos?per_page=50`, `https://github.com/reclaimchennai/mtc-bus-map` (`MIT` code/2D canvas sprites only), `https://maps.reclaim.city/bmtc/llms.txt` (`reclaim.city` data attribution only), and `https://maps.reclaim.city/bmtc/live.js`.
   - **License Status**: **Unconfirmed — local testing ONLY**. Never committed to git (`.gitignore`), never copied into Docker/Vercel builds (`.dockerignore`, `.vercelignore`), and blocked from production `vite build` via `scripts/check_no_private_assets.mjs`. See [docs/model-permission.md](file:///C:/Users/Akshay/.gemini/antigravity/scratch/bmtc-live/docs/model-permission.md) template if explicit written permission is obtained later.
