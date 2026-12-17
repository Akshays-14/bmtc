# UX Parity Gap Analysis: Official Namma BMTC 2.0 vs BMTC Live Web App

Assessment against verified official Namma BMTC 2.0 screens and features (`docs/sources.md`).

| Feature | What It Does | Our Status | Web-Feasible? | Plan |
|---|---|---|---|---|
| **Home / "Where to?" & Quick Shortcuts** | Landing map with "Where to?" search, quick Home/Work/Favorite shortcuts, and nearby access | **done** | Yes | Top search bar + saved Home/Work/Favorites chips on Map tab |
| **Live Bus Map ("Track")** | Shows live GPS positions of BMTC buses colored by service type | **done** | Yes | One WebGL MapLibre GeoJSON source updated via `setData` every 10s + `moveend` |
| **Track This Bus (Follow Mode + Share)** | Follow a specific bus on the map, inspect speed/updated time/tags/next stops, and share location | **done** | Yes | Bus Sheet with "Track this bus" live follow, next-stop ETAs (`ETA unavailable` if unmatched), and Web Share |
| **Unified Search (Stops, Routes, Bus No.)** | Single search box across stops (EN + KN), route numbers/names, and vehicle registrations | **done** | Yes | Grouped `Stops`, `Routes`, `Buses` results with prefix + typo tolerance + direct stop actions |
| **Search -> Directions / From / To Flow** | Pick origin & destination from search or map pin to plan a trip immediately | **done** | Yes | Stop results & Stop Card expose `Directions`, `From here`, `To here`, `Fare`, `Timetable`, `Arrivals`; long-press/pick on map drops pin |
| **Nearby Stops & Arrivals** | Finds closest bus stops by GPS with distance and next arrivals | **done** | Yes | Dedicated `Nearby` tab + `/api/nearby` merging live & scheduled arrivals |
| **Stop Page & Live Arrivals** | Routes serving stop + auto-refreshing upcoming buses with `LIVE` / `ESTIMATED` / `SCHEDULED` | **done** | Yes | Stop Sheet with 10s auto-refresh, favorite toggle, and quick action buttons |
| **Route Search, Route List & Timeline** | Browse routes, view UP/DOWN directions, deduplicated variants, stop-wise ETAs, and live bus dots | **done** | Yes | Deduplicated Route Sheet + Route List browser (`GET /api/routes`), UP/DOWN tabs, variant dropdown, live bus markers on timeline |
| **Journey Planner ("Where to?")** | Direct & 1-transfer bus itineraries with walk distances, times, fares, and step-by-step map preview | **done** | Yes | `Plan` tab backed by server-side RAPTOR (`/api/plan`), auto-run when both fields set, Home/Work/Favorites/Recents chips |
| **Fare Calculator & Fare Chart** | Informational fare lookup for board/destination stop, service type, passenger count, covering routes & official fare chart | **done** | Yes | Dedicated `Fare` bottom tab + `Fare` action on stops/plans + `Fare Chart` sub-tab (`Official fare table` vs `Approximate`) |
| **Timetable** | Scheduled departures by route, direction, stop, and day type (weekday/Saturday/Sunday/holiday) | **done** | Yes | Route Sheet `Timetable` tab + standalone Timetable tool in `More` (`/api/timetable`) |
| **Saved Places (Home / Work) & Favorites** | Save Home, Work, favorite stops/routes, and recent trip searches | **done** | Yes | Stored in `localStorage` with quick chips on Map & Plan and editor in `More` |
| **Language Switch (EN / ಕನ್ನಡ)** | Switch UI labels and stop names between English and Kannada | **done** | Yes | `shared/i18n.json` + GTFS Kannada stop names (97.5% coverage; 0% route translations in GTFS) |
| **SOS / Safety & Verified Helplines** | Click-to-call emergency/BMTC helplines + live location sharing + honest disclaimer | **done** | Yes | `More -> SOS & Help` with verified `tel:` numbers (`112`, `181`, `1091`, `100`, `080-22483777`), Web Share, Kannada disclaimer |
| **Feedback & Official BMTC Links** | Links to official BMTC grievance portal (`crm.mybmtc.com`), email, and portal | **done** | Yes | Included in `More -> Help & Feedback` |
| **Data & Coverage Screen** | Transparent live + static data counts and match rates | **done** | Yes | `/api/stats` + `More -> Data & Coverage` |
| **Digital Single Bus Tickets** | Buy & validate QR tickets in-app | **out of scope by design** | No (partnership) | Excluded per product scope |
| **Bus Passes (Daily/Monthly/Vajra/Vayu Vajra)** | Buy/renew digital passes | **out of scope by design** | No (partnership) | Excluded per product scope |
| **Unified Bus + Namma Metro QR** | Combined BMTC + BMRCL QR ticketing | **out of scope by design** | No (partnership) | Excluded per product scope |
| **In-App Wallet / UPI / NCMC Top-up** | Payment gateway & transit card reload | **out of scope by design** | No (partnership) | Excluded per product scope |
| **Casual Contract / Charter Bus Booking** | Book dedicated BMTC buses | **out of scope by design** | No (partnership) | Excluded per product scope |
| **Direct BMTC SOS Backend Dispatch** | Automated silent alert into BMTC control room | **out of scope by design** | No (private API) | Replaced with honest disclaimer + verified `tel:` helplines + Web Share |

### Summary Counts
- **done**: `16`
- **partial**: `0`
- **missing**: `0`
- **out of scope by design**: `6`
