# 3D Bus Model Selection Rules & Evidence Log

Inspected directly from **Re:Claim** publicly served Bengaluru scripts (`2026-12-18`) and MIT-licensed companion repository [`reclaimchennai/mtc-bus-map`](https://github.com/reclaimchennai/mtc-bus-map) (reimplemented independently without copying third-party assets or branding).

---

## 1. Sources Examined
| File | Function / Symbol | Rule / Observation | License / Status |
|---|---|---|---|
| `https://maps.reclaim.city/bmtc/live.js?v=23` | `modelOf(reg, fl)` | Parses `^KA(\d\d)([A-Z]{1,3})(\d+)$` (`ser = "KA" + m[1] + m[2]`, `n = +m[3]`, `ac = fl.includes('a')`). Note in file: *"BMTC's API says only AC or not, so the type comes from the registration series, as `bengaluru_bus/fleet/fleet_types.py` (17 Nov 2026)."* | Public JS served on `maps.reclaim.city/bmtc/` (MIT core in `reclaimchennai/mtc-bus-map`). |
| `https://maps.reclaim.city/bmtc/buses.js?v=2` | `BUSART.L` & `BUSART.of(fl)` | 2D flat bus liveries (`sarige`, `feeder`, `express`, `vajra`, `vayu`, `astra`) keyed from flags (`e` -> `astra`, `K` -> `vayu`, `a` -> `vajra`, default `sarige`). | Public JS |
| `https://maps.reclaim.city/bmtc/bmtc3d.js?v=1` | `BUSISO.atlas` | Renders 3D-projected sprite sheet cells (`glow`, `snow`, `zzz`) using `COACH3D` + `BUSART` palettes. | Public JS |
| `docs/model-ground-truth.csv` | Manual observations | Visual ground truth (`KA51AK0583 -> tata-ev`; `KA51AJ8594 -> "light-blue regular bus, model not identified"`). | Project CSV |

---

## 2. Rules Documented in Re:Claim `live.js?v=23` (`modelOf`)
In exact evaluation order in Re:Claim's `modelOf(reg, fl)`:
1. `KA01AU`, `KA01AR`, `KA01AQ`, or (`KA51AK` with `ac=true`) → `vayuvajra-ev` *(Switch EiV12 AC airport EV)*
2. `KA51AH` → `astra-switch` *(Switch EiV12 non-AC electric)*
3. `KA51AK`, `KA51AJ`, `KA51AL` *(when `!ac`)* → `tata-ev` *(Tata Starbus EV)*
4. Any remaining bus with `ac=true` → `vajra-volvo` *(Volvo 8400 AC)*
5. `KA53F`, or (`KA57F` with `n >= 4700`) → `sarige-bs6` *(Ashok Leyland BS-VI Sarige)*
6. Remaining `KA57F` or `KA01F` → `ordinary-bs4` *(BS-IV Ordinary)*
7. Everything else (`KA41D`, `KA42F`, `KA01AT`, etc.) → Re:Claim defaults to `sarige-bs6` (with code comment noting unmapped series).

---

## 3. Our App's Evidence-Gated Rule (`shared/fleet_series.json` + `shared/bus_models.json`)
- **Hash split removed**: Prior FNV-1a `hash_pools` alternating `ordinary-bs4` / `sarige-bs6` and `tata-ev` / `astra-switch` are removed completely.
- **Override Gate**: A pattern in [`shared/fleet_series.json`](../shared/fleet_series.json) overrides the `BusType` default in [`shared/bus_models.json`](../shared/bus_models.json) **only** if `evidence` is `"code"` or `"ground_truth"` **and** its identified accuracy against [`docs/model-ground-truth.csv`](model-ground-truth.csv) is **>= 90%**.
- **Fallback for Unmatched / Unverified Series**: Uses a single default ordinary model (`ordinary-bs4` in `private` local mode; `city-ordinary` in `original` public builds) and marks `model_verified: false` so the Bus Panel displays **"Illustrative 3D model"**.

### MIT Notice (Independent Implementation Reference)
Portions of fleet-series design were informed by MIT-licensed `reclaimchennai/mtc-bus-map` conventions documented above; all Python (`backend/models.py`) and TypeScript (`frontend/src/types/bus.ts`) classifier and lookup implementations in this project are written cleanly from scratch.
