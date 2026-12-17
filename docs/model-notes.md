# Original 3D Bus Models Inventory (`frontend/public/assets/models-original/`)

Inspected directly with `scripts/inspect_models.mjs` (`@gltf-transform/core`). Self-authored models supplied for public builds (`models.json` note: *"Geometry generated from scratch by a script. No third-party model, texture or file was used or copied."*).

## 1. Model Inventory (`models-original/`)

| Model ID | File | Size | Triangles | `W × H × L` (m) | Draco / WebP | Mapped `BusType` (`shared/bus_models.json`) |
|---|---|---:|---:|---|---|---|
| `city-ordinary` | `city-ordinary.glb` | 115.70 KB | 986 | `2.67 × 3.205 × 10.92` | No / No | `ordinary`, `old_non_lowfloor`, `unknown` |
| `city-lowfloor` | `city-lowfloor.glb` | 115.71 KB | 986 | `2.67 × 3.305 × 12.12` | No / No | `low_floor`, `feeder` |
| `ac-coach` | `ac-coach.glb` | 118.22 KB | 1,010 | `2.72 × 3.72 × 12.32` | No / No | `vajra`, `ac_volvo` |
| `airport-ev` | `airport-ev.glb` | 118.20 KB | 1,010 | `2.72 × 3.73 × 12.32` | No / No | `vayu_vajra` |
| `ev-12m` | `ev-12m.glb` | 119.51 KB | 1,022 | `2.67 × 3.63 × 12.32` | No / No | `electric` |
| `ev-9m` | `ev-9m.glb` | 113.16 KB | 962 | `2.57 × 3.43 × 9.32` | No / No | *Unused unless small EV feed telemetry exists* |

- **Total size across all 6 models**: **700.50 KB** (`717,300` bytes; + `models.json` `4,573` bytes).
- **Normalisation**: All models already face **`+Z`**, centered on `X=0, Z=0`, grounded cleanly at **`minY = 0`**.

---

## 2. Mesh Decomposition & Runtime Quad Splitting

Each GLB contains 11 named child meshes under node `Bus`:
- **Exterior Body (`LOD >= 15`)**: `body_main`, `body_stripe`, `roof`, `trim`, `lights_front`, `lights_rear` (baked/merged cleanly into one vertex-colored shared body mesh at load time = 1 draw call).
- **Glass (`LOD >= 15`)**: `glass`.
- **Wheels (`LOD >= 16.5`)**: `wheels` + `wheel_hubs`.
- **`board_surface` (ONE mesh containing 3 flat quads with `[0..1]` UVs)**:
  Split automatically by triangle centroid at load time in `bus3dLayer.ts`:
  - `z > +1.0` → **Front LED board** (`+L/2`, shows Route + Destination)
  - `z < -1.0` → **Rear LED board** (`-L/2`, shows Route + Destination)
  - `x > +0.5` → **Curb-side LED board** (`+W/2`, shows Route + Destination)
- **`plate_surface` (ONE mesh containing 2 flat quads with `[0..1]` UVs)**:
  Split automatically at load time by `z > 0` (front) / `z < 0` (rear) and rendered at `LOD >= 17.5` (`plates`) with formatted vehicle registration text from the shared `TextAtlasManager`.
