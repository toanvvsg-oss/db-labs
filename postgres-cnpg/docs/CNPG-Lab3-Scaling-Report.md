# CloudNativePG Lab 3: High-Throughput Write Scaling (Redpanda + Micro-Batch `COPY`)

**Date:** 2026-12-12  
**Lab Script:** `./postgres-cnpg/labs/08-redpanda-copy.sh`  
**Status:** **PASS — 100,000 / 100,000 events ingested (`65.6×` consumer through commit / `171.5×` DB-only speedup) with `0` lag**

---

## 1. Setup

- **Broker:** Redpanda `v24.3.7` (`--smp 1 --memory 512M`), topic `events` (`4` partitions)
- **Client Pod:** `kafka-bench` (`python:3.12-slim` + `psycopg2-binary` + `kafka-python-ng`)
- **Target Database:** `pg-lab` (`pg-lab-2` primary, synchronous quorum `any 1`, `synchronous_commit = on`)
- **Table:** `events_ingest(event_id BIGINT PRIMARY KEY, tenant_id INT, payload TEXT, ingested_at TIMESTAMPTZ)` (~80-byte payload/row)

---

## 2. Benchmark Results: Single-Row `INSERT` vs Redpanda + Micro-Batch `COPY`

The producer ran separately before consumption. The consumer timer includes batch commits and client cleanup. The database-only timer measures COPY and commit calls. Neither measures the entire pipeline.

| Workload | Rows | Duration | Throughput (rows/sec) | Speedup vs Baseline |
| :--- | :---: | :---: | :---: | :---: |
| **Baseline: 8-thread Single-Row ACID `INSERT`** | 4,000 | `3.824 s` | **1,045.9 rows/s** | `1.0×` |
| **Redpanda Kafka Produce (`linger_ms=10`)** | 100,000 | `2.954 s` | **33,857.4 events/s** | `32.4×` |
| **Redpanda Consume + PG `COPY` (2,000 rows/batch, consumer through commit)** | 100,000 | `1.458 s` | **68,583.2 rows/s** | **`65.6×`** |
| **PostgreSQL `COPY`-only (50 commits total)** | 100,000 | `0.557 s` | **179,416.0 rows/s** | **`171.5×`** |

- **Data Verification:** `count = 100,000`, `min(event_id) = 1`, `max(event_id) = 100,000`
- **WAL Generated:** `22.51 MB` across all `100,000` rows (`~236 bytes` WAL/row)
- **Post-Ingest Replication Lag:** **`0 bytes`** on both `pg-lab-1` and `pg-lab-3` (`sync_state = quorum`)
- **Screenshot:** `cnpg-lab3-redpanda-copy.png`

---

## 3. Why This Breaks the 1k TPS Ceiling on the Same Hardware

1. **Amortizing Synchronous WAL RTT:** Instead of paying 100,000 separate local `fsync` + standby network round-trips (`~1,046 rows/s`), micro-batching `2,000` rows per `COPY` transaction pays only **50 sync round-trips** for all `100,000` rows.
2. **Zero SQL Parse/Bind Overhead:** `COPY ... FROM STDIN` bypasses per-row SQL parsing, planning, and executor startup, pushing PostgreSQL's DB-only ingest rate to **`179,416 rows/s`** even with synchronous replication enabled.
3. **Shock Absorber:** Redpanda decouples spiky client ingestion (`33.8k+ events/s`) from PostgreSQL — if `pg-lab` performs a failover (`2–18s`), events buffer durably in Redpanda and catch up at `68k+ rows/s` once the new primary is ready.
