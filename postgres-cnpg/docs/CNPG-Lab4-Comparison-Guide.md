# Lab 4: Single CNPG vs Redpanda+`COPY` vs 2-Shard CNPG vs CockroachDB

**Date:** 2026-12-12  
**Lab Scripts:** `run-sharded-cnpg-lab.sh`, `run-crdb-lab.sh`  
**Status:** **PASS — 0 missing ACKed writes & 0 checksum errors across both architectures**

---

## 1. Head-to-Head Comparison (Same 3-Node Kind Cluster Hardware)

| Architecture | 16-Thread Workload | Write Throughput | Avg Commit Latency | Hard-Kill Failover Impact | Blast Radius | Cross-Shard ACID |
| :--- | :--- | :---: | :---: | :--- | :--- | :--- |
| **Single CNPG (`pg-lab`, 3 nodes, sync `any 1`)** | `pgbench` 16c / single-row `INSERT` | **~1,023 – 1,046 TPS** | `15.64 ms` | `2.17s` – `17.62s` RTO (all writes pause briefly) | 100% of writers pause briefly | Full single-DB ACID |
| **CNPG + Redpanda + Micro-Batch `COPY` (2k/batch)** | 100k events (`events_ingest`) | **68,583 rows/s (consumer through commit)** / **179,416 rows/s (DB-only)** | Batched (`~11 ms/2k rows`) | Decoupled (Redpanda buffers during DB failover) | Buffered at broker | Eventual between broker & DB |
| **2-Shard CNPG (`pg-shard-1` + `pg-shard-2`, sync `any 1`)** | 16 Python threads (8/shard, 1-row ACID) | **1,753.2 TPS** (`877.5 + 875.7`) | **`9.08 ms`** | **`16.53s`** RTO on killed shard (`82` errs); **`0` errs on healthy shard** | **50%** (`13,797` writes on Shard 2 untouched) | **No** (app-routed) |
| **3-Node CockroachDB (`v24.3.6`, Raft)** | 16 Python threads (identical 1-row ACID) | **2,486.2 TPS** | **`6.42 ms`** | Only **`11` errs** across 8 writers; **`10.26s`** full 3/3 recovery | Partial (only ranges led by killed node briefly pause) | **Yes** (serializable Raft + 2PC) |

---

## 2. Lab 4 Detailed Observations

### Part 4A: 2-Shard CloudNativePG (`pg-shard-1` + `pg-shard-2`)
- **Linear Scaling:** Splitting writes `tenant_id % 2` across two independent CNPG clusters raised 16-thread throughput from `~1,023 TPS` (`15.64 ms`) to **`1,753.2 TPS`** (**`1.71×`**) while cutting latency nearly in half (**`9.08 ms`**).
- **Fault Isolation (Blast Radius = 1 Shard):** When `pg-shard-1-1` was force-killed mid-storm, `pg-shard-1-2` promoted in `16.53s` with `0` lost ACKed writes (`3,246` rows, `82` outage errors). Meanwhile, `pg-shard-2` processed **`13,797` writes with `0` errors**.

### Part 4B: 3-Node CockroachDB (`v24.3.6`)
- **Multi-Active Writes:** All 3 CockroachDB nodes accept writes simultaneously across Raft ranges (`Pebble` LSM-tree storage + Raft group commit), hitting **`2,486.2 TPS`** at **`6.42 ms`** average latency on the exact same 16-thread Python workload.
- **Smooth Node-Kill Recovery:** Force-killing `cockroachdb-0` caused only **`11` total client errors** (most connections on `cockroachdb-1` and `cockroachdb-2` kept writing; ranges with leaseholders on `cockroachdb-0` transferred automatically) and **`0` lost ACKed writes** (`7,751` rows, `0` corrupt MD5), recovering to `3/3` in **`10.26s`**.

---

## 3. When to Choose Which Architecture

1. **Single CNPG Cluster (+ PgBouncer + S3 PITR):** Default choice for **90% of OLTP workloads (<15k–30k write TPS)** — full PostgreSQL ecosystem (extensions, triggers, `pgvector`, PostGIS, full ACID), zero cross-shard complexity, and simple operations.
2. **CNPG + Redpanda/Kafka + `COPY`:** Best when ingesting **50k–500k+ events/sec** (telemetry, clickstreams, IoT, ledger ingestion) that can tolerate 100ms–1s micro-batching. Gives **`65×–170×`** higher throughput on the *exact same* PostgreSQL cluster.
3. **Sharded CNPG (or Citus):** Best when pure PostgreSQL features/performance are mandatory and your data cleanly partitions by `tenant_id` or `user_id` beyond what one primary can handle, **with blast-radius isolation**.
4. **CockroachDB / Distributed SQL:** Best when you need **multi-active horizontal write scaling + automatic rebalancing + cross-shard ACID transactions** without building application-level sharding — accepting slightly different SQL semantics (`SERIALIZABLE` retries) and fewer Postgres extensions.
