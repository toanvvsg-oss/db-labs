# CloudNativePG HA, PITR, Chaos & High-Scale Labs (`cnpg-ha-lab`)

Hands-on Kubernetes PostgreSQL high-availability, disaster recovery, chaos engineering, and write-scaling labs built with **CloudNativePG (`v1.31.0`)**, **PostgreSQL 17**, **PgBouncer**, **MinIO (S3)**, **Redpanda**, **Prometheus + Grafana**, **Kind (`v0.33.0`)**, and **CockroachDB (`v24.3.6`)**.

---

## Completed Labs & Results

| Lab | Scenario | Key Outcome | Report |
| :--- | :--- | :--- | :--- |
| **Lab 0** | Planned Switchover, Hard `SIGKILL` Failover, `pgbench` Limits, PgBouncer Pooler & Grafana | `0` lost ACKed writes; `2.17s` hard failover (`17.62s` under 14.69 MB WAL storm); PgBouncer scaled `80` crash → `200` clients (`0` errs, `81 → 26` PG backends) | [CNPG-Switchover-Lab-Report.md](./docs/CNPG-Switchover-Lab-Report.md) · [HTML Blog](./docs/cnpg-ha-switchover-blog.html) |
| **Lab 1** | PITR Disaster Recovery (`DROP TABLE`) with MinIO S3 & Barman | Restored `pg-lab-pitr` in `25.92s` to 3.35s before `DROP TABLE`; **`750 / 750`** rows recovered, `0` MD5 errors | [CNPG-Lab1-PITR-Report.md](./docs/CNPG-Lab1-PITR-Report.md) |
| **Lab 2** | Chaos & Split-Brain (`tc netem` latency + `iptables` primary partition + CNPG fencing) | `0ms: 962.14 TPS` → `50ms: 128.35 TPS` → `150ms: 45.83 TPS`; partition failover `55.70s` (`0` lost, `0` split-brain); fencing verified | [CNPG-Lab2-Chaos-Report.md](./docs/CNPG-Lab2-Chaos-Report.md) |
| **Lab 3** | High-Throughput Write Scaling (Redpanda + Micro-Batch `COPY`) | `1,045.9 rows/s` single-row `INSERT` → **`68,583.2 rows/s` E2E (`65.6×`)** / **`179,416.0 rows/s` DB-only (`171.5×`)**, `0` lag | [CNPG-Lab3-Scaling-Report.md](./docs/CNPG-Lab3-Scaling-Report.md) |
| **Lab 4** | Multi-Shard CNPG vs 3-Node CockroachDB (`16`-thread ACID + node kill) | 2-Shard CNPG: `1,753.2 TPS` (`9.08 ms`, `0` errs on Shard 2 when Shard 1 killed) vs CockroachDB: `2,486.2 TPS` (`6.42 ms`, `11` errs on kill, `0` lost) | [CNPG-Lab4-Comparison-Guide.md](./docs/CNPG-Lab4-Comparison-Guide.md) |

- **Master Roadmap:** [CNPG-Master-Lab-Plan.md](./docs/CNPG-Master-Lab-Plan.md)

---

## Grafana Screenshots

- **PgBouncer Before vs After (81 RED → 26 GREEN PG Backends):** [Before](./docs/cnpg-dashboard-before.png) · [After](./docs/cnpg-dashboard-after.png)
- **Lab 2 Chaos (`tc netem` & Primary Partition):** [Latency](./docs/cnpg-lab2-latency.png) · [Partition & Failover](./docs/cnpg-lab2-partition.png)
- **Lab 3 Redpanda + `COPY` WAL Spike:** [Redpanda COPY](./docs/cnpg-lab3-redpanda-copy.png)

---

## Repository Contents

### Manifests & Images
- `mise.toml` — Pins `kind@0.33.0` and `kubectl@1.37.3`
- `kind-config.yaml` — 3-node kind cluster (`1` control-plane + `2` workers)
- `pg-cluster.yaml` — 3-instance tuned PostgreSQL 17 CNPG `Cluster` (`any 1` sync quorum + S3 archiving)
- `pooler-rw.yaml` — 2-replica CNPG `Pooler` (PgBouncer in `transaction` mode)
- `monitoring.yaml` — Prometheus `v3.2.1` + Grafana `11.5.2` + auto-provisioned CNPG dashboard
- `Dockerfile.pg17-barman` — `postgres:17-bookworm` + `barman-cli-cloud`
- `minio.yaml` — Local MinIO S3 (`cgr.dev/chainguard/minio:latest`) + credentials Secret
- `redpanda.yaml` — Redpanda `v24.3.7` broker + Python Kafka benchmark pod
- `sharded-cnpg.yaml` — 2-shard synchronous CNPG setup (`pg-shard-1`, `pg-shard-2`)
- `cockroachdb.yaml` — 3-node CockroachDB `v24.3.6` StatefulSet

### Test & Benchmark Scripts
- `run-switchover-test.sh` — Planned switchover write simulation
- `run-hard-failover-test.sh` — 8-worker checksummed write storm + primary `SIGKILL`
- `run-pgbench-limit.sh` — `pgbench` TPC-B concurrency sweep (`8 → 64` clients)
- `run-heavy-wal-failover.sh` — `pgbench` 24c + 16× 4KB writers + primary `SIGKILL`
- `run-quorum-limit-test.sh` — Quorum boundary (`1` vs `2` standbys killed, `IPC/SyncRep`)
- `run-pitr-lab.sh` — Base backup, `DROP TABLE`, declarative PITR restore & MD5 check
- `run-chaos-lab.sh` — `tc netem` latency sweep + `iptables` primary partition + fencing
- `run-redpanda-copy-lab.sh` — Single-row `INSERT` baseline vs Redpanda + micro-batch `COPY`
- `run-sharded-cnpg-lab.sh` — 2-shard CNPG throughput + shard blast-radius isolation test
- `run-crdb-lab.sh` — 3-node CockroachDB throughput + node-kill test

---

## Quickstart

```bash
mise trust
mise exec -- kind create cluster --config kind-config.yaml
mise exec -- kubectl apply --server-side -f \
  https://raw.githubusercontent.com/cloudnative-pg/cloudnative-pg/release-1.31/releases/cnpg-1.31.0.yaml
mise exec -- kubectl apply -f monitoring.yaml
mise exec -- kubectl apply -f pg-cluster.yaml
mise exec -- kubectl apply -f pooler-rw.yaml
```

View Grafana dashboard:

```bash
mise exec -- kubectl port-forward -n monitoring svc/grafana 3000:3000
# Open http://localhost:3000/d/cnpg-lab
```
