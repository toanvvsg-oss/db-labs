# `db-labs` — Hands-On Database HA, DR, Chaos & Scaling Labs

A practical collection of Kubernetes database engineering labs verifying real RPO=0 durability, RTO under failure, throughput scaling limits, and multi-engine trade-offs on local `kind` clusters.

---

## Lab Modules

| Module | Stack | Status | Guide |
| :--- | :--- | :---: | :--- |
| **`postgres-cnpg/`** | CloudNativePG `v1.31.0`, PostgreSQL 17, PgBouncer, MinIO S3, Redpanda, Prometheus + Grafana, CockroachDB `v24.3.6` | **Complete (Labs 0–4)** | [postgres-cnpg/README.md](./postgres-cnpg/README.md) |
| **`mongodb/`** | Percona Operator for MongoDB, PBM PITR, Redpanda + `bulk_write`, Sharded `mongos` | *Planned* | — |
| **`fundamentals/`** | WAL, MVCC, vacuum, B-tree vs LSM-tree, lock contention, isolation levels | *Planned* | — |

---

## Highlights from `postgres-cnpg/`

- **Zero Committed Data Loss (`RPO = 0`):** Confirmed across planned switchovers (`3.13s–3.15s`), primary `SIGKILL` (`2.17s` promotion), heavy WAL storms (`14.69 MB` WAL, `17.62s` promotion), and silent `iptables` network partitions (`55.70s` promotion, zero split-brain).
- **PgBouncer Connection Pooling:** Scaled from a hard crash at `80` direct connections to **`200` concurrent clients with `0` failed transactions**, reducing PostgreSQL backends by **3.1× (`81 → 26`)**.
- **Point-in-Time Recovery (PITR):** Restored **`750 / 750`** checksummed rows in `25.92s` after an accidental `DROP TABLE` using Barman + MinIO S3.
- **Redpanda + Micro-Batch `COPY`:** Accelerated ingest from `1,045.9 rows/s` (single-row ACID `INSERT`) to **`68,583.2 rows/s` end-to-end (`65.6×`)** / **`179,416.0 rows/s` DB-only (`171.5×`)** with `0` replication lag.
- **2-Shard CNPG vs CockroachDB:** Measured `1,753.2 TPS` (`9.08 ms`, `0` errors on healthy shard during primary kill) vs `2,486.2 TPS` (`6.42 ms`, `11` transient errors on node kill).
