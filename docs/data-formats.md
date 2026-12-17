# BMTC Data Formats (Verified Live & Static Schemas)

All field descriptions below were verified directly against live responses from `maps.reclaim.city` and the extracted GTFS files in `./gtfs/`.

---

## 1. Live Feeds (`reclaim.city`)

### 1.1 `https://maps.reclaim.city/bengaluru/live/vehicles.json`
- **Format**: JSON object (`fmt: 2`), updates roughly every 5–15 seconds (~776–998 vehicles depending on time of day).
- **Top-level keys**:
  - `t` (`int`): Unix epoch timestamp in seconds of the snapshot.
  - `fmt` (`int`): Compact array row format version (`2`).
  - `polled` (`int`), `cycle` (`int`): Upstream poll counters.
  - `src` (`str`): `"bmtc+bengawalk"`.
  - `credit` (`str`): `"Bengawalk / BLRTransit (gtfs.bengawalk.com)"`.
  - `eta` (`dict`): Summary metadata for ETA predictions.
  - `inc` (`dict`): Active traffic/incident associations keyed by vehicle registration.
  - `v` (`list[list]`): Array of compact vehicle rows, length **8** or **9**:

| Index | Type | Example | Meaning |
|---:|---|---|---|
| `0` | `str` | `"KA57F2454"` | Vehicle registration / `vehicle_no` |
| `1` | `str` | `"BMTC:cb327d399cc2"` or `"BMTC:07fe3d29d46f~1"` or `"c:501-BH"` | Active working route/variant ID (`~1` indicates variant; `c:` prefix indicates route short name fallback) |
| `2` | `float` | `12.78999` | Latitude (WGS84) |
| `3` | `float` | `77.7067` | Longitude (WGS84) |
| `4` | `int \| float` | `204` | Bearing / heading in degrees (`0–359`) |
| `5` | `int` | `1797184961` | Vehicle GPS fix Unix timestamp (seconds) |
| `6` | `str` | `"aKu"`, `"Xhb"`, `"Z"`, `""` | Compact single-character flags string (see flag table below) |
| `7` | `list` | `[5, 146, 6, 477, ...]` or `[]` | Flat pairs `[stop_sequence, eta_seconds, ...]` for upcoming stops |
| `8` *(optional)* | `str` | `"258-P KBS-KGH"` | Optional human-readable route label when present |

#### Observed Flag Characters (`row[6]`)
Per `maps.reclaim.city/bmtc/llms.txt` and live observation (`['B', 'D', 'F', 'K', 'S', 'V', 'X', 'Z', 'a', 'b', 'h', 'n', 'o', 'u']`, plus documented `C`, `R`, `e`, `l`, `p`, `g`):
- **Uppercase (service family)**:
  - `K`: Vayu Vajra (airport, `KIA-*`)
  - `V`: Vajra (AC)
  - `F`: Metro feeder
  - `X`: Express
  - `B`: Big Circle
  - `C`: Chakra
  - `S`: Callbus / shuttle
  - `R`: V-KSRTC
  - `D`: Depot run *(not in passenger service)*
  - `Z`: Special or contract service
- **Lowercase (attributes & trip status)**:
  - `a`: AC (`ac: true`)
  - `e`: Electric (`electric: true`)
  - `l`: Low floor (`low_floor: true`)
  - `u`: Waiting at terminus for next trip
  - `n`: No trip assigned *(out of service)*
  - `p`: Stood at depot/terminus >5 min from next stop *(not in service)*
  - `o`: Trip data mismatch with GPS position
  - `g`: Tracking runs no trips on this route (GPS-derived route)
  - `h`, `b`: Observed on active in-service trips

---

### 1.2 `https://maps.reclaim.city/bengaluru/rt/vehicles_info.json`
- **Format**: JSON object keyed by `vehicle.id` (registration string).
- **Top-level keys**: `t` (`int`), `network` (`"bengaluru"`), `about` (`str`), `v` (`dict[str, dict]`).
- **Keys inside `v[vehicle_no]`** (omitted when unknown):
  - `ac` (`bool`), `electric` (`bool`), `low_floor` (`bool`)
  - `service` (`str`, observed: `"Big Circle"`, `"Callbus / shuttle"`, `"Depot run"`, `"Express"`, `"Metro feeder"`, `"Special or contract service"`, `"Vajra (AC)"`, `"Vayu Vajra (airport)"`)
  - `operator` (`str`), `depot` (`str`)
  - `status` (`str`: `"waiting_for_next_trip"`, `"in_depot"`, `"no_trip"`)
  - `route` (`str`), `working` (`str`), `trip` (`str`: `"scheduled"`, `"new"`, `"none"`)

---

### 1.3 `https://maps.reclaim.city/bengaluru/rt/trip_updates.json` (Phase 2)
- **Format**: GTFS-Realtime JSON feed (`header` + `entity` list; ~87 active trip updates observed).
- **Entity structure**:
  - `id` (`str`): `"tu-<vehicle_no>"` (e.g. `"tu-KA01AQ9972"`)
  - `tripUpdate.trip`:
    - `tripId` (`str`): GTFS `trip_id` (e.g. `"SmA6dVLl:0iWOyNOr"`) or synthetic `"new-BMTC:<route>-<vehicle>-<date>"`
    - `startDate` (`str`): `YYYYMMDD`
    - `scheduleRelationship` (`str`): `"SCHEDULED"` or `"NEW"`
    - `routeId` (`str`): GTFS `route_id` (e.g. `"BMTC:879cdad2403a"`)
  - `tripUpdate.stopTimeUpdate` (`list[dict]`):
    - `stopSequence` *(optional `int`)*
    - `stopId` (`str`): GTFS `stop_id`
    - `arrival` / `departure`: `{"time": "<unix_epoch_str>", "delay": <int_seconds>}`
    - `scheduleRelationship` (`str`): `"SCHEDULED"`

---

## 2. Static GTFS (`./gtfs/` from `https://maps.reclaim.city/gtfs/bengaluru.zip`)

| File | Size | Rows / Notes | Columns (exact header) |
|---|---:|---|---|
| `agency.txt` | 127 B | 1 agency (`BMTC`) | `agency_id,agency_name,agency_url,agency_timezone,agency_lang` |
| `calendar.txt` | 2.8 KB | 62 `days:XXXXXXX` schedules (`20261109–20271109`) | `service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date` |
| `stops.txt` | 697 KB | 10,165 stops (`location_type` in `{'', '0', '1'}`) | `stop_id,stop_code,stop_name,stop_desc,stop_lat,stop_lon,zone_id,stop_url,location_type,parent_station,platform_code,wheelchair_boarding` |
| `routes.txt` | 579 KB | 5,359 routes (`BMTC:*` and `BMTC-API:*`) | `route_id,agency_id,route_short_name,route_long_name,route_desc,route_type,route_url` |
| `trips.txt` | 7.06 MB | 76,675 trips, 9,242 unique `shape_id`s | `route_id,service_id,trip_id,trip_headsign,trip_short_name,direction_id,shape_id,wheelchair_accessible,bikes_allowed` |
| `stop_times.txt` | 133.6 MB | 2,273,542 rows; **2,534 rows >= `24:00:00`** (max `26:59:46`) | `trip_id,arrival_time,departure_time,stop_id,stop_sequence,shape_dist_traveled,timepoint` |
| `shapes.txt` | 64.2 MB | 1,626,526 points across 9,242 shapes | `shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence,shape_dist_traveled` |
| `fare_attributes.txt` | 4.2 KB | 159 fare IDs (`F6` ₹6 to `F870` ₹870, INR) | `fare_id,price,currency_type,payment_method,transfers,transfer_duration,agency_id` |
| `fare_rules.txt` | 167.2 MB | 4,076,274 rules across 4,080 routes (`contains_id` unused) | `fare_id,route_id,origin_id,destination_id,contains_id` |
| `translations.txt` | 786 KB | 9,910 Kannada (`kn`) `stops.stop_name` rows (97.5%); 0 route rows | `table_name,field_name,record_id,language,translation` |
