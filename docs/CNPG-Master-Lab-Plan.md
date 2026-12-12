# CloudNativePG & High-Scale Database Lab Roadmap

**Workspace:** `/home/toan/Work/platform-engineering/cnpg-switchover-lab`
**Docs Folder:** `/home/toan/Dropbox/home-omarchy-docs/`

---

## Completed Foundation
- [x] **Lab 0: CloudNativePG HA, Hard Failover, Limits & PgBouncer**
  - [x] 3-node kind cluster (`cnpg-lab`, Kubernetes `v1.37.0`) + CNPG `v1.31.0`
  - [x] 3-instance synchronous PostgreSQL 17 cluster (`any 1` quorum)
  - [x] Test 1: Planned switchover (`3.13s–3.15s`, `0` lost ACKed writes)
  - [x] Test 2: Hard failover (`SIGKILL`, 8 writers, `2.17s` promotion, `0` lost, `1` in-flight commit)
  - [x] Test 3: `pgbench` concurrency sweep (`8 → 64` clients, `~1,115 TPS` sync ceiling)
  - [x] Test 4: Heavy WAL storm (`14.69 MB` WAL, 40 writers, `17.62s` promotion, `0` lost)
  - [x] Test 5: Quorum boundary (`1` standby lost = `0s` impact; `2` standbys lost = `IPC/SyncRep` stall → auto-recovery)
  - [x] Prometheus + Grafana dashboard + PostgreSQL tuning + CNPG `Pooler` (PgBouncer: `80` crash → `200` clients `0` errors, `81 → 26` PG backends)
  - [x] Report ([CNPG-Switchover-Lab-Report.md](./CNPG-Switchover-Lab-Report.md)) & HTML Blog ([cnpg-ha-switchover-blog.html](./cnpg-ha-switchover-blog.html))

---

## Upcoming Labs

### Lab 1: PITR Disaster Recovery (`DROP TABLE` Recovery with MinIO S3)
- [x] Deploy local MinIO (S3-compatible object store) in `cnpg-lab` & create `pg-backups` bucket (`cgr.dev/chainguard/minio:latest` + `pg-backups`)
- [x] Configure CNPG continuous WAL archiving + S3 object store credentials (`pg17-barman:17-bookworm` + `barman-cli-cloud`)
- [x] Take a full base backup and verify WAL files are archiving to MinIO (`backupId: 20261212T004358` in `4.27s`, `ContinuousArchiving: True`)
- [x] Insert timestamped pre-disaster rows (`750` checksummed rows across 2 batches), record exact pre-disaster timestamp (`2026-12-12 00:44:05.320843+00`), then execute accidental `DROP TABLE` (`00:44:08.673432+00`)
- [x] Restore a new cluster (`pg-lab-pitr`) to **before `DROP TABLE`** using declarative CNPG `recoveryTarget` (`Ready` in `25.92s`)
- [x] Verify 100% of pre-disaster rows are recovered & document outcome (`750/750` rows, `0` MD5 errors — [CNPG-Lab1-PITR-Report.md](./CNPG-Lab1-PITR-Report.md))

### Lab 2: Chaos & Split-Brain (Network Partition + Artificial Latency)
- [x] Inject `50ms` & `150ms` artificial network latency (`tc netem`) between primary and standbys (`pg-lab-2`, `pg-lab-3`)
- [x] Measure exact impact of cross-AZ RTT on synchronous `pgbench` TPS & Grafana WAL sync metrics (`0ms: 962.14 TPS` → `50ms: 128.35 TPS` → `150ms: 45.83 TPS`)
- [x] Simulate a primary network partition (isolate `pg-lab-1` with `iptables` DROP while 8 writers are running; `55.70s` RTO, `0` lost ACKed writes)
- [x] Verify CNPG fencing (`cnpg_collector_fencing_on 1`) prevents split-brain and cleanly promotes a standby with `0` data loss
- [x] Capture Grafana screenshots (`cnpg-lab2-latency.png`, `cnpg-lab2-partition.png`) & document findings ([CNPG-Lab2-Chaos-Report.md](./CNPG-Lab2-Chaos-Report.md))

### Lab 3: High-Throughput Write Scaling (Redpanda/Kafka + Micro-Batch `COPY`)
- [x] Deploy lightweight Redpanda (Kafka-compatible) broker in `cnpg-lab` (`redpandadata/redpanda:v24.3.7`, topic `events`, 4 partitions)
- [x] Produce high-volume event stream (`100,000` events in `2.954s` = `33,857.4 events/s`) into Redpanda
- [x] Run micro-batch consumer using PostgreSQL `COPY` (`2,000` rows/batch) into `pg-lab` (`100,000` rows in `1.458s` = `68,583.2 rows/s` E2E, `179,416.0 rows/s` DB-only, `0` lag)
- [x] Compare Grafana TPS, WAL rate, and rows/sec against single-row `INSERT`s (`1,045.9 rows/s` → **`65.6×` E2E / `171.5×` DB-only speedup**)
- [x] Document results & screenshots (`cnpg-lab3-redpanda-copy.png` — [CNPG-Lab3-Scaling-Report.md](./CNPG-Lab3-Scaling-Report.md))

### Lab 4: Multi-Shard / Distributed SQL Comparison
- [x] Deploy a 2-shard CNPG setup (`pg-shard-1` + `pg-shard-2`) and 3-node CockroachDB (`v24.3.6`) on kind
- [x] Run concurrent write-storm + node-kill test across shards (`pg-shard-1` killed → `0` errs on `pg-shard-2`; `cockroachdb-0` killed → `11` errs, `0` lost)
- [x] Compare throughput, commit latency, failover RTO, and operational complexity head-to-head against single-cluster CNPG (`1,023 TPS` single → `1,753 TPS` 2-shard CNPG → `2,486 TPS` CockroachDB)
- [x] Write final architecture comparison guide ([CNPG-Lab4-Comparison-Guide.md](./CNPG-Lab4-Comparison-Guide.md))
