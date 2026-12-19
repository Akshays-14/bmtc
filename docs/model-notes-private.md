# Private 3D Bus Models Notes (`frontend/public/assets/models-private/` — Local Testing ONLY)

Inspected directly with `scripts/inspect_models.mjs` (`@gltf-transform/core` + `draco3dgltf`) on untouched `.glb` binaries from `C:\Users\Akshay\Downloads\3d\`. These files are **excluded from git (`.gitignore`), excluded from Docker builds (`.dockerignore`), and strictly forbidden in production builds (`scripts/check_no_private_assets.mjs`)**.

> Files are **NOT edited or re-exported**; orientation, centering, and atlas board/plate texture replacement happen at load time in client code.

---

## 1. Model Inventory (`models-private/`)

| File | Size | Triangles | Draco / WebP | Raw BBox (`min` → `max`) | `W × H × L` (m) |
|---|---:|---:|---|---|---|
| `ordinary-bs4.glb` | 257.65 KB (`263,832 B`) | 53,814 | Yes / Yes | `[-0.50, -0.50, -1.605]` → `[11.24, 3.245, 1.605]` *(node shifted `-5.5` on X)* | `11.74` (X) × `3.745` (Y) × `3.21` (Z) |
| `sarige-bs6.glb` | 241.63 KB (`247,424 B`) | 52,170 | Yes / Yes | `[-0.50, -0.50, -1.475]` → `[11.35, 3.20, 1.475]` *(node shifted `-5.5` on X)* | `11.85` (X) × `3.70` (Y) × `2.95` (Z) |
| `vajra-volvo.glb` | 252.93 KB (`259,004 B`) | 57,872 | Yes / Yes | `[-0.50, -0.50, -1.475]` → `[12.65, 3.435, 1.475]` *(node shifted `-6.145` on X)* | `13.15` (X) × `3.935` (Y) × `2.95` (Z) |
| `vayuvajra-ev.glb` | 277.20 KB (`283,856 B`) | 67,554 | Yes / Yes | `[-0.50, -0.50, -1.475]` → `[12.35, 3.555, 1.475]` *(node shifted `-6.0` on X)* | `12.85` (X) × `4.055` (Y) × `2.95` (Z) |
| `tata-ev.glb` | 269.23 KB (`275,688 B`) | 66,118 | Yes / Yes | `[-0.50, -0.50, -1.50]` → `[12.40, 3.445, 1.50]` *(node shifted `-6.025` on X)* | `12.90` (X) × `3.945` (Y) × `3.00` (Z) |
| `astra-switch.glb` | 229.37 KB (`234,876 B`) | 54,562 | Yes / Yes | `[-0.50, -0.50, -1.50]` → `[12.35, 3.385, 1.50]` *(node shifted `-6.0` on X)* | `12.85` (X) × `3.885` (Y) × `3.00` (Z) |

- **Total size across all 6 private GLBs**: **1,528.01 KB (`1.49 MB`, `1,564,680` bytes)** (+ self-hosted Draco decoder).

---

## 2. Verified Node Structure, Forward Axis & Materials

- **Nodes & Meshes per model**:
  - Root group `BMTC_<name>`
  - `<name>_Body` (child multi-material mesh), `<name>_Glass`, `<name>_Interior`
  - Four wheel meshes: `<name>_Wheel_Front_L`, `<name>_Wheel_Front_R`, `<name>_Wheel_Rear1_L`, `<name>_Wheel_Rear1_R`
- **Verified Forward Axis (`+X`)**:
  - Front wheels (`*_Wheel_Front_*`) sit at `x = +3.24..+3.55`, headlights (`lens_white`) at `x = +10.98..+12.08`, and front boards (`*_board`) at `x = +10.80..+12.07`.
  - Taillights (`lens_red`) sit at `x = -0.03..+0.02` and rear wheels (`*_Wheel_Rear1_*`) at `x = -2.24..-2.98`.
  - **Runtime fix**: Load-time rotation `rotateY(-Math.PI / 2)` maps `+X` nose cleanly to **`+Z` forward** matching MapLibre heading transforms.
- **Destination Board & Plate Materials inside `*_Body`**:
  - `ordinary-bs4`: `ordinary-bs4_board`, `ordinary-bs4_sideled`, `ordinary-bs4_plate`
  - `sarige-bs6`: `sarige-bs6_board`, `sarige-bs6_sideled`, `sarige-bs6_plate`
  - `vajra-volvo`: `vajra-volvo_board`, `vajra-volvo_sideled`, `vajra-volvo_boardin`, `vajra-volvo_plate`
  - `vayuvajra-ev`: `vayuvajra-ev_board`, `vayuvajra-ev_boardin`, `vayuvajra-ev_plate`
  - `tata-ev`: `tata-ev_board`, `tata-ev_boardin`, `tata-ev_plate`
  - `astra-switch`: `astra-switch_board`, `astra-switch_plate`
  - **Runtime behavior**: Material primitives matching `*_board`, `*_sideled`, `*_boardin`, and `*_plate` have `uv.y` normalized (`1 - v`) at load time and share **one `InstancedMesh` per model (`TextAtlasManager.createInstancedAtlasMaterial()`, `aCellIndex` shader)** instead of un-instanced per-bus clones. Solid untextured materials bake vertex colors into a single instanced `opaqueBody` mesh per model; all 4 wheels merge into a single `wheels` `InstancedMesh`; `*_Interior` is instanced only on LOD0 nearest 4 buses at close zoom. Beyond the 3D budget, buses render as cartoon mini-bus symbols / 2D dots (never mixed with `models-original`).

---

## 3. Derived Private LOD Levels (`frontend/public/assets/models-private-lod/`, gitignored)

Generated non-destructively via `node scripts/generate_private_lods.mjs` (`@gltf-transform/functions` `weld` + `simplify` + `MeshoptSimplifier`):

| Model ID | LOD0 Tris (Full) | LOD1 Tris (% of LOD0) | LOD1 Size | LOD2 Tris (% of LOD0) | LOD2 Size |
|---|---:|---:|---:|---:|---:|
| `ordinary-bs4` | 53,814 | 10,158 (`18.9%`) | 79.5 KB | 2,404 (`4.5%`) | 28.8 KB |
| `sarige-bs6` | 52,170 | 9,777 (`18.7%`) | 78.2 KB | 2,254 (`4.3%`) | 28.9 KB |
| `vajra-volvo` | 57,872 | 9,851 (`17.0%`) | 75.2 KB | 2,333 (`4.0%`) | 26.6 KB |
| `vayuvajra-ev` | 67,554 | 11,175 (`16.5%`) | 87.8 KB | 2,982 (`4.4%`) | 35.3 KB |
| `tata-ev` | 66,118 | 10,455 (`15.8%`) | 82.2 KB | 2,566 (`3.9%`) | 31.9 KB |
| `astra-switch` | 54,562 | 9,883 (`18.1%`) | 74.6 KB | 2,061 (`3.8%`) | 24.2 KB |

- **LOD budgets**: `LOD0` = nearest 14 buses (`LOD0` interior only on nearest 4 at `zoom >= 17.5`), `LOD1` = next 60 buses, `LOD2` = remaining buses up to 3D cap (default 150 private / 400 original), beyond that cartoon mini-bus symbols / 2D dots.
