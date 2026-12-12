# CloudNativePG HA, Zero-Data-Loss & Limit Testing Report

**Date:** 2026-12-11
**Lab Directory:** `/home/toan/Work/platform-engineering/cnpg-switchover-lab`

---

## 1. Environment & Setup

| Component | Version / Configuration |
| :--- | :--- |
| **Kind** | `v0.33.0` — 3-node cluster `cnpg-lab` (`1` control-plane, `2` workers, Kubernetes `v1.37.0`) |
| **kubectl** | `v1.37.3` (managed via `mise.toml` in lab directory) |
| **CloudNativePG** | `v1.31.0` (`cnpg-system/cnpg-controller-manager`) |
| **PostgreSQL Cluster** | `pg-lab` — `3` instances (`pg-lab-1`, `pg-lab-2`, `pg-lab-3`), `1Gi` storage each (`local-path`) |
| **PostgreSQL Image** | `docker.io/library/postgres:17-bookworm` (`postgresUID: 999`, `postgresGID: 999`, pre-loaded into kind nodes) |
| **Replication Mode** | Synchronous quorum (`postgresql.synchronous.method: any`, `number: 1`) |

### Scripts & Manifests
- `kind-config.yaml` — 3-node kind cluster topology
- `pg-cluster.yaml` — 3-instance CNPG `Cluster` with synchronous replication (`any 1`)
- `run-switchover-test.sh` — Test 1: Planned switchover (single writer)
- `run-hard-failover-test.sh` — Test 2: 8-worker checksummed write storm + primary pod force-kill
- `run-pgbench-limit.sh` — Test 3: `pgbench` TPC-B concurrency & latency ceiling sweep
- `run-heavy-wal-failover.sh` — Test 4: Heavy WAL storm (`pgbench` 24c + 16× 4KB writers) + primary force-kill
- `run-quorum-limit-test.sh` — Test 5: Quorum boundary test (`1` standby killed vs `2` standbys killed)

---

## 2. Test Results Summary

| Test | Scenario | Write Volume | Failover / Promotion Time | Missing ACKed Writes | Checksum Errors | Full 3/3 Recovery |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Test 1** | Planned Switchover (`status.targetPrimary`) | 1 writer (~6 TPS) | **3.13s – 3.15s** | **0** (`28/28`, `29/29`) | N/A | Immediate |
| **Test 2** | Hard Failover (`--force --grace-period=0`) | 8 concurrent writers (~145 TPS, `1,088` ACKed) | **2.17s** (write gap `2.75s`) | **0** (`1,089` persisted, `1` in-flight) | **0** | **12.44s** |
| **Test 3** | `pgbench` Throughput Ceiling (TPC-B, Sync) | 8 / 16 / 32 / 64 clients (10s each) | N/A (steady state) | **0** failed txns | N/A | `0 B` lag |
| **Test 4** | Heavy WAL Storm + Hard Failover | `pgbench` 24c + 16× 4KB writers (`14.69 MB` WAL, `1,317` 4KB rows) | **17.62s** (write gap `16.36s`) | **0** (`1,317/1,317`) | **0** | **28.97s** |
| **Test 5** | Quorum Boundary (1 vs 2 Standbys Killed) | Sync `INSERT` during standby loss | **0s** (1 lost) / **2.17s** stall (2 lost) | **0** | N/A | **~15s** (`0 B` lag) |

---

## 3. Detailed Test Outcomes

### Test 1: Planned Switchover (Single Writer)
- **Run 1 (`pg-lab-1` → `pg-lab-2`):** `3.13s` switchover; `29` rows on `pg-lab-2` (`1..21` on old primary, `31..38` on new primary); `9` un-ACKed errors during the switchover window; **`0` missing ACKed writes**.
- **Run 2 (`pg-lab-2` → `pg-lab-1`):** `3.15s` switchover; `28/28` ACKed writes present on `pg-lab-1` (`1..22` on old primary, `31..36` on new primary); `8` un-ACKed errors during the window; **`0` missing ACKed writes**.

### Test 2: Hard Failover Under 8 Concurrent Checksummed Writers
- Force-killed `pg-lab-1` (`--force --grace-period=0`) after `728` ACKed writes.
- `pg-lab-2` promoted in **`2.17s`** (write gap `2.75s`).
- Client ACKed **`1,088`** rows; **`1,089`** rows persisted on `pg-lab-2` (`764` on `pg-lab-1`, `325` on `pg-lab-2`).
- **`0` missing ACKed writes**, **`0` corrupted checksums**, and **`1` in-flight committed write** (committed to WAL + sync standby right before `SIGKILL` severed the client socket).
- `pg-lab-1` was automatically recreated and rejoined via `pg_rewind` in **`12.44s`** total.

### Test 3: `pgbench` Write Throughput & Latency Ceiling (Sync `any 1`)
Scale `10` (~1,000,000 accounts), TPC-B write-heavy transactions, 10s per concurrency level:

| Clients | Transactions (10s) | TPS | Avg Latency | Failed Txns |
| :---: | :---: | :---: | :---: | :---: |
| **8** | 10,090 | **1,011.0** | `7.91 ms` | `0` |
| **16** | 10,195 | **1,022.8** | `15.64 ms` | `0` |
| **32** | 10,871 | **1,094.3** | `29.24 ms` | `0` |
| **64** | 11,075 | **1,115.3** | `57.38 ms` | `0` |

- Replication lag immediately after all 4 runs: **`0 bytes`** on both `pg-lab-1` and `pg-lab-3`.

### Test 4: Heavy WAL Storm (`pgbench` 24c + 16× 4KB Writers) + Hard Failover
- Combined `24` `pgbench` writers + `16` concurrent `4KB` checksummed writers (`40` simultaneous write clients), generating **`14.69 MB` of WAL** (`0/1C1ABD50` → `0/1D05D668`).
- Force-killed `pg-lab-2` mid-storm after `829` 4KB writes.
- `pg-lab-1` promoted in **`17.62s`** (write gap `16.36s`), full 3/3 recovery in **`28.97s`**.
- **`1,317 / 1,317`** ACKed 4KB rows intact on `pg-lab-1` (`973` from `pg-lab-2`, `344` from `pg-lab-1`), **`0` missing**, **`0` corrupted checksums**.

### Test 5: Quorum Boundary Test (`synchronous: any 1` on 3 Nodes)
- **Phase 1 — Kill 1 standby (`pg-lab-2`):** Write succeeded in **`137ms`** with zero interruption because `pg-lab-3` still satisfied `any 1`.
- **Phase 2 — Kill BOTH standbys (`pg-lab-2` and `pg-lab-3`):**
  - Primary (`pg-lab-1`) accepted the `INSERT` and **blocked** on `wait_event_type = IPC, wait_event = SyncRep` in `pg_stat_activity`.
  - As soon as Kubernetes/CNPG restarted one standby (`2.17s`), the blocked transaction **automatically unblocked and committed (`RC=0`)** with zero errors and zero data loss.

---

## 4. Limits Observed & Architectural Explanation

1. **Throughput Ceiling (~1,115 TPS) & Linear Latency Growth (`7.9ms` → `57.4ms`):**
   - With `synchronous_commit = on` and `any 1`, every transaction must flush WAL to local disk **and** wait for a network round-trip + WAL flush on at least 1 standby before returning `COMMIT`.
   - Adding more clients past `16–32` did not increase TPS significantly (due to WAL sync serialization and row-lock contention on `pgbench_branches`), and instead doubled per-transaction latency.
   - *Production takeaway:* Put a connection pooler (**CNPG `Pooler` / PgBouncer**) in front of `pg-lab-rw` to keep active backend connections near the sweet spot (`16–32`) and prevent latency blowup or `max_connections` exhaustion.

2. **RTO (Failover Time) Scales With WAL Load (`2.17s` → `17.62s`):**
   - Under light/medium load, hard failover promoted in **`2.17s`**.
   - Under `40` concurrent writers generating `14.69 MB` of WAL, promotion took **`17.62s`** because CNPG had to detect the unresponsive primary and wait for the target standby to finish replaying all queued WAL up to the latest flushed LSN before opening for writes.
   - **RPO remained strictly `0`** (zero committed writes lost) in both cases.

3. **In-Flight Commits (The Distributed Systems Edge Case):**
   - In Test 2, `1` row was committed in PostgreSQL even though the client received a connection error (`1,088` ACKed vs `1,089` stored).
   - This happens when `SIGKILL` hits the primary *after* WAL is flushed to the sync standby and committed, but *before* the TCP `COMMIT` response reaches the client.
   - *Production takeaway:* Application retries on connection drops must be **idempotent** (e.g., `INSERT ... ON CONFLICT DO NOTHING` or idempotency keys) so retrying an un-ACKed write doesn't duplicate business operations.

4. **Quorum / CAP Theorem Limit (`any 1` on 3 Nodes):**
   - Tolerates **1 node failure** (either the primary or 1 standby) with **zero data loss** and minimal/zero interruption.
   - If **2 standbys fail simultaneously** (only primary left), synchronous replication chooses **Consistency/Durability over Availability (CP)**: writes pause on `IPC / SyncRep` until at least 1 standby reconnects, preventing split-brain or un-replicated commits.
   - *Production takeaway:* Spread the 3 PostgreSQL pods across **3 separate failure domains (AZs / worker nodes)** using `topologySpreadConstraints` / pod anti-affinity so a single node or AZ outage never takes down 2 standbys at once.

---

## 5. Before vs After: PostgreSQL Tuning + CNPG Pooler (PgBouncer) + Grafana/Prometheus

### Changes Applied
1. **Monitoring Stack (`monitoring.yaml`):**
   - Deployed **Prometheus `v3.2.1`** (5s scrape interval on CNPG port `9187` and Pooler port `9127`) + **Grafana `11.5.2`** with auto-provisioned `CloudNativePG (pg-lab) — Performance & HA` dashboard.
2. **PostgreSQL Tuning (`pg-cluster.yaml`):**
   - `shared_buffers: 512MB`, `effective_cache_size: 1GB`, `wal_buffers: 16MB`, `max_wal_size: 2GB`, `checkpoint_completion_target: 0.9`, `random_page_cost: 1.1`, `max_connections: 200`.
3. **CNPG `Pooler` (`pooler-rw.yaml`):**
   - PgBouncer in `transaction` pooling mode (`default_pool_size: 25`, `max_client_conn: 500`, `type: rw`).

### Before vs After Comparison

| Metric | BEFORE (Direct to `pg-lab-rw`, Un-tuned) | AFTER (`pg-lab-pooler-rw` PgBouncer + Tuned) |
| :--- | :--- | :--- |
| **64 concurrent clients (25s)** | `1,096.05 TPS` · `58.39 ms` avg · `0` failed | `913.86 TPS` · `70.03 ms` avg · `0` failed |
| **80 concurrent clients** | **CRASHED** (`FATAL: sorry, too many clients already`) | **0 errors** |
| **200 concurrent clients (25s)** | **Impossible** (hard connection limit) | **`929.75 TPS` · `22,882` txns · `0` failed (0.000%)** |
| **Peak PostgreSQL Backend Connections** | **`81` (RED — near `max_connections` exhaustion)** | **`26` (GREEN — 3.1× fewer PG backends serving 200 clients!)** |
| **Peak WAL Generation Rate** | `4.71 MB/s` | **`5.12 MB/s`** |
| **Streaming Sync Replicas** | `2` | `2` |

### Grafana Dashboard Screenshots
- **Before (Direct, 81 PG Backends Red Alert):** `cnpg-dashboard-before.png`
- **After (PgBouncer, 200 Clients → 26 PG Backends Green):** `cnpg-dashboard-after.png`

*Key takeaway:* Adding a single extra hop (PgBouncer) adds a tiny bit of per-transaction overhead at 64 clients (`~1,096 → ~914 TPS`), **but completely eliminates connection-storm crashes**—scaling effortlessly from a hard crash at `80` clients to **`200+` concurrent clients with `0` errors** while cutting PostgreSQL backend memory/process pressure by **3.1× (`81 → 26`)**.

