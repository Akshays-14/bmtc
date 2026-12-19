# 3D Bus Models & LOD Inventory (Re:Claim Set Only)

Single model manifest: `frontend/public/assets/models/models.json`  
Self-hosted Draco decoder: `/assets/draco/` (`draco_decoder.wasm`, `draco_decoder.js`, `draco_wasm_wrapper.js`)  
Kill switch: `VITE_ENABLE_RECLAIM_MODELS` (`true` by default; `false` disables 3D model loading and renders discs only)

## 1. Model Inventory (LOD0 Original Unchanged + Derived LOD1/LOD2)

| Model ID | Forward Axis | LOD0 Bytes | LOD0 Triangles | LOD1 Triangles | LOD2 Triangles | Total Bytes (LOD0+1+2) |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| `ordinary-bs4` | `+X` (rotated to `+Z`) | 263,832 | 53,814 | 10,158 | 2,404 | 374,748 |
| `sarige-bs6` | `+X` (rotated to `+Z`) | 247,424 | 52,170 | 9,777 | 2,254 | 357,168 |
| `vajra-volvo` | `+X` (rotated to `+Z`) | 259,004 | 57,872 | 9,851 | 2,333 | 363,280 |
| `vayuvajra-ev` | `+X` (rotated to `+Z`) | 283,856 | 67,554 | 11,175 | 2,982 | 409,908 |
| `tata-ev` | `+X` (rotated to `+Z`) | 275,688 | 66,118 | 10,455 | 2,566 | 392,532 |
| `astra-switch` | `+X` (rotated to `+Z`) | 234,876 | 54,562 | 9,883 | 2,061 | 336,032 |
| **Total (6 models)** | — | **1,564,680 B (1,528.0 KB)** | **352,090** | **61,299** | **14,600** | **2,233,668 B (2,181.3 KB)** |

## 2. Registration Series Mapping (`shared/fleet_series.json` + `shared/bus_models.json`)

- `KA01AU` / `KA01AR` / `KA01AQ` and AC `KA51AK` -> `vayuvajra-ev` (electric, by registration series)
- `KA51AH` -> `astra-switch` (electric, by registration series)
- `KA51AK` / `KA51AJ` / `KA51AL` (non-AC) -> `tata-ev` (electric, by registration series)
- Other AC -> `vajra-volvo`
- `KA53F` and `KA57F >= 4700` -> `sarige-bs6`
- Other `KA57F` and `KA01F` -> `ordinary-bs4`
- Any other non-AC registration -> `sarige-bs6` (labelled `Illustrative 3D model`)
- Unparsable: AC -> `vajra-volvo`, else `sarige-bs6` (labelled `Illustrative 3D model`)
