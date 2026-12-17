# UX Reference: Namma BMTC 2.0 Information & Tracking Flows (Adapted for Web)

This document describes the official **Namma BMTC 2.0** commuter tracking and information flows in our own words and maps them to our mobile-first web UI. Ticketing, passes, UPI/NCMC payments, Metro QR, and charter booking are excluded by design.

---

## 1. Navigation & One-Handed Mobile Ergonomics
- **Full-Screen Live Map**: Always rendered beneath collapsible bottom sheets with peek/expanded snap points so the map stays accessible with one hand.
- **5-Tab Bottom Navigation Bar** (>= 48 px tap targets):
  1. **Map**: Live buses colored by `bus_type`, `"Where to?"` unified search bar, saved **Home / Work / Favorites** quick chips, **Locate me**, **Types** legend, long-press map pin (`From here / To here`), tap-a-bus sheet, and tap-a-stop sheet.
  2. **Nearby**: Nearest stops from user GPS (or Bengaluru center fallback) with walking distance and next arrivals (`LIVE` / `ESTIMATED` / `SCHEDULED`).
  3. **Plan**: Two searchable `FROM` (defaulting to My location) & `TO` fields, Swap button, `Leave now / Depart at / Arrive by`, Home/Work/Favorites/Recents quick chips, auto-running RAPTOR itinerary cards, step-by-step map preview, Fare jump button, and Share trip.
  4. **Fare**: Dedicated informational Fare Calculator (board/destination searchable stops, Swap, My location, service type selector, passenger count multiplier, official vs approximate label, routes covering the pair) + **Fare Chart** sub-tab.
  5. **More**: Saved **Home & Work** places editor, **Route List & Timetable** browser, **SOS & Helplines** (verified `tel:` buttons + location share + Kannada-translated disclaimer), **Feedback & Official Portal**, **Data & Coverage** (`/api/stats`), and **EN / ಕನ್ನಡ** toggle.

---

## 2. Core Commuter Flows

### A. Unified Search & Actionable Stop Results
- Typing into `"Search stop, route or bus number"` returns grouped results under **Stops**, **Routes**, and **Buses**.
- Every **Stop** result and **Stop Card** provides direct one-tap actions: **Directions** (sets `TO = stop`, `FROM = My location`, opens Plan and auto-runs), **From here**, **To here**, **Fare**, **Timetable**, and **Arrivals**.
- **Route** results open the deduplicated Route Sheet (UP/DOWN directions, variant selector, live bus positions on the stop timeline, stop ETAs, first/last/frequency, timetable).
- **Bus** results fly to the bus and open the Bus Sheet (`Track this bus` follow mode, `Share bus`, next stops, or `"ETA unavailable"` when no trip is matched).
