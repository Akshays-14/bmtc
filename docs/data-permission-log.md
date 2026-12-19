# Data & 3D Model Permission Log (Re:Claim)

Not affiliated with BMTC or Re:Claim. This file tracks outreach and maintainer-recorded permission terms for Re:Claim's live BMTC feeds and 3D bus models.

## Outreach Log

| Date | Contact / Channel | Request Sent | Reply Status | Reply Summary | Agreed Scope / Limits |
| --- | --- | --- | --- | --- | --- |
| 2026-12-19 | Re:Claim (`maps.reclaim.city/bmtc`) | Requested permission to reference/fetch live BMTC feeds (`vehicles.json`, `vehicles_info.json`, `trip_updates`) via CDN-cached proxy and reuse the 6 bus `.glb` models in this non-commercial web tracker with visible attribution & kill switches. | Pending reply | _(Record Re:Claim's exact reply here)_ | _(Record rate limits, caching requirements, or model restrictions here)_ |

## Technical Kill Switches Available Immediately
- `DISABLE_RECLAIM_UPSTREAM=1`: Stops all server/proxy/client calls to `maps.reclaim.city` and displays **"Live tracking is paused"**.
- `VITE_ENABLE_RECLAIM_MODELS=false`: Disables loading/rendering Re:Claim `.glb` 3D bus models and falls back to 2D map discs only.
