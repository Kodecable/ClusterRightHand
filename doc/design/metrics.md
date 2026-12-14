# Metrics

`crhs` pulls a small, fixed set of host metrics from every node, stores them at decreasing resolutions,
and exposes them to node pages and agents via API. Monitoring and alerting are separate concerns;
nothing here raises alerts. Pulling from `crhs` keeps `crha` stateless and lets SSH nodes share the same
pipeline.

## Scope

- All approved `crha` and SSH nodes while `metrics.enabled` is true (pending and upgrade-only nodes record
  `up` only).
- Host metrics only: CPU, load, memory, swap, configured filesystems, aggregate network traffic, uptime,
  and reachability (`up`). System work — no rules, tasks, or audit events.

## Metrics

| Series | Kind | Unit | Source |
|---|---|---|---|
| `up` | gauge | 0 or 1 | Sample succeeded (average = availability) |
| `uptime` | gauge | seconds | `/proc/uptime` |
| `cpu.total`, `cpu.core.<n>` | gauge | ratio 0–1 | `/proc/stat` delta between samples |
| `load.1`, `load.5`, `load.15` | gauge | load | `/proc/loadavg` |
| `mem.{total,available,cached,free}_bytes` | gauge | bytes | `/proc/meminfo` |
| `swap.{total,free}_bytes` | gauge | bytes | `/proc/meminfo` |
| `disk.<name>.{total,used}_bytes` | gauge | bytes | Configured filesystems (`statfs`) |
| `net.{rx,tx}_bytes_per_sec` | gauge | bytes/s | Selected interfaces delta / elapsed |
| `net.{rx,tx}_{bytes,packets}` | delta | bytes, packets | Selected interfaces delta (sums across buckets) |

Missing fields are omitted rather than recorded as zero.

## Collection

`crhs` polls each node once per `metrics.interval` (divides 1 minute: `15`, `20`, `30`, or `60` s;
default `60` s) at a deterministic per-node offset in the first half of each slot so polling spreads
evenly. Samples are timestamped at the slot start on `crhs`'s clock (missed slots become gaps, never
`up = 0`), while rates divide by `crhs`'s monotonic elapsed time. A non-stored baseline sample runs
at startup and on `crha` connect so the first stored sample already yields rates and deltas.

### Availability

`up = 0` means no sample succeeded before the slot deadline (end of slot):
- Disconnected `crha` nodes wait through the reconnect grace ([Reconnect](execution.md#reconnect)):
  returning within grace with the same `bootId` leaves gaps (not downtime); returning with a new `bootId`
  or exceeding grace backfills `up = 0` from disconnect onward.
- Connected `crha` nodes or SSH nodes failing to answer by deadline record `up = 0`.

### crha nodes

`crhs` sends optional command `metrics.collect` (protocol minor 2, full connections only; older nodes
record `up` only). `crha` returns raw optional snake_case fields (`boot_id`, `uptime_sec`, `cpu`, `loads`
in thousandths, `memory`, `swap`, `disks`, `interfaces`) using 64-bit unsigned counters. Filesystem
checks run concurrently with a 2 s timeout, and a hung mount is not re-entered while blocked. Configured
disks and interfaces come from `[metrics]` in [`crha.toml`](../guide/reference/crha-config.md#metrics).

### SSH nodes

`crhs` runs a fixed read-only script over the pooled SSH connection (not a task; no output storage) to
report root filesystem (`root`) and the default-route interface. Collection failures log on state
transitions only.

## Computation

`crhs` retains per-node previous raw counters in memory (keyed by CPU total, core index, and interface
name):
- New counters, counters that moved backwards, and `bootId` changes establish a baseline without emitting
  a delta/rate (negative deltas are never stored).
- Samples closer than half `metrics.interval` withhold rates/deltas and keep the previous baseline so
  connect-time baselines do not cause spikes.
- Network deltas sum per-interface deltas before storing, preventing counter jumps when interfaces appear
  or disappear. Cores/interfaces absent for 10 consecutive samples are evicted from memory.
- Filesystem series follow configured `name` (not device/path); removed series keep historical buckets
  until retention expires without backfilling.

## Storage

Buckets are stored in `metric_series` and `metric_buckets` (SQLite and PostgreSQL; see
[Data model](data-model.md#nodes)). Every sample upserts into all applicable levels inside a
batched 5-second flush transaction (eliminating separate rollup jobs); flushes and hourly retention sweeps
serialize so a sweep never deletes a series being written.

| Level | Bucket | Default retention | Setting |
|---|---|---|---|
| 1 | 1 minute | 24 hours | `metrics.retention.l1` |
| 2 | 5 minutes | 7 days | `metrics.retention.l2` |
| 3 | 1 hour | 30 days | `metrics.retention.l3` |
| 4 | 1 day | 365 days | `metrics.retention.l4` |

`cpu.core.<n>` is stored at level 1 only; levels 2–4 keep `cpu.total`. Each level's retention must be
at least 10 buckets of that level and at least as long as the preceding level so coarser views never
cover a shorter window. Runtime settings live under **System settings → Metrics**
([crhs configuration reference](../guide/reference/crhs-config.md#system-settings)).

### Size

Measured for an 8-core, 3-filesystem node (33 series) at full retention:

| | SQLite | PostgreSQL |
|---|---|---|
| Per node | ~6.7 MB | ~14 MB |
| 100 nodes | ~0.67 GB | ~1.4 GB |
| 500 nodes | ~3.4 GB | ~7 GB |

## Traffic totals

`node_traffic` stores cumulative `rx_bytes`/`tx_bytes` per node for a rolling 30-day (`30 × 86,400,000`
ms UTC) period, updated in the same flush transaction from `net.*_bytes` deltas (surviving reconnects,
reboots, and level-4 retention). Expired periods roll forward lazily on read and on flush; buffered deltas
from before `period_start` are discarded so resets never bleed old traffic.

Administrators manage periods via `POST /api/nodes/{id}/traffic/reset` (`node.traffic_reset`) and
`PUT /api/nodes/{id}/traffic/next-reset` (`node.traffic_next_reset_set`, future instant ≤ 30 days ahead).

## Reading

- **API**: `GET /api/nodes/:id/metrics` (scoped by node access) returns bucketed series (`range` or
  `from`/`to`, optional `series` globs, `points` downsampling or explicit `level`, `fields`, pre-merge
  `summary`), `traffic`, and `diskOrder`. Automatic level selection picks the coarsest level covering the
  range with ≥ 200 points (capped at 200,000 points per query). Metrics are API-only (`api_request` for
  built-in agents; not exposed over MCP).
- **Latest sample & list traffic**: `crhs` keeps each node's newest sample in memory for node list/detail
  summaries without querying buckets, and rolls expired traffic periods in memory for list views.
  Collection failure details may reveal SSH route info, so non-admins receive a generic failure message.
- **WebUI**: charts, cards, availability strip, and traffic controls are described in
  [Using the WebUI](../guide/webui.md#the-node-page) and [WebUI design](webui.md#node-pages).

## Limits

Per-sample caps: **1,024 cores**, **64 filesystems**, **256 interfaces** (exceeding counts rejects the
sample as malformed). Within those counts, individual entries with invalid names/indices are dropped
independently while keeping the rest of the sample ([The metrics map](protocol.md#the-metrics-map)):
filesystem names are 1–64 `[A-Za-z0-9_-]`, interface names are 1–15 UTF-8 bytes safe for logs, and core
indices are `< 1024`. Each node is capped at **1,170 distinct series** so churn in dynamic names cannot
grow storage unboundedly.
