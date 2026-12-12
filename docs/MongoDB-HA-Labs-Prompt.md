Help me build a complete, hands-on MongoDB HA, Disaster Recovery, Chaos, and High-Scale Lab suite on a local 3-node kind cluster (`mongo-lab`), documenting every setup, test outcome, Grafana screenshot, and a master checklist with check marks in `/home/toan/Dropbox/home-omarchy-docs/` (workspace under `/home/toan/Work/platform-engineering/mongo-ha-lab/`).

Use the latest **Percona Operator for MongoDB (PSMDB)** (or MongoDB Community Operator + PBM) on Kubernetes. Configure every HA write test with `writeConcern: { w: "majority", j: true }` and `readConcern: "majority"` to guarantee RPO=0 durability.

Please build and run these labs sequentially, verifying zero committed data loss (0 missing ACKed writes, 0 MD5 checksum errors) and updating `/home/toan/Dropbox/home-omarchy-docs/MongoDB-Master-Lab-Plan.md` with `[x]` check marks as each lab passes:

### Lab 0: Foundation HA, Failover, Throughput Limits, Pooling & Observability
1. Spin up a 3-node `kind` cluster (`1` control-plane + `2` workers) and deploy a 3-member MongoDB Replica Set (`rs0`) with `w: "majority", j: true`.
2. Deploy **Prometheus** (scraping `mongodb_exporter`) + **Grafana** with an auto-provisioned MongoDB HA & Performance dashboard (ops/sec, connections, oplog window/rate, replication lag, WiredTiger cache hit ratio).
3. **Test 1 — Planned Switchover:** Trigger `rs.stepDown()` while a continuous writer inserts monotonic checksummed documents; measure election RTO and verify 0 lost ACKed writes.
4. **Test 2 — Hard Failover (`SIGKILL`):** Run 8 concurrent checksummed writers hammering the primary, then force-kill the primary pod (`--force --grace-period=0`); verify 0 lost majority-ACKed writes, report any un-ACKed in-flight commits, measure failover RTO and full 3/3 recovery time.
5. **Test 3 — Write Concurrency Sweep & Connection Pooling (Before vs After):**
   - Benchmark concurrent writers (`8 → 16 → 32 → 64 → 200` workers) **before** tuning/pooling (unpooled connections + default WiredTiger cache) and capture a **BEFORE** Grafana screenshot (`mongo-dashboard-before.png`).
   - Apply WiredTiger cache tuning + client connection pooling (`maxPoolSize`) + `readPreference: secondaryPreferred` for reads, re-run the benchmark, and capture an **AFTER** Grafana screenshot (`mongo-dashboard-after.png`).
6. **Test 4 — Quorum Boundary (CAP / CP Test):**
   - Kill 1 secondary → confirm `w: "majority"` writes succeed with 0 interruption (2/3 majority intact).
   - Kill 2 secondaries simultaneously → confirm the primary automatically steps down to `SECONDARY` (preventing stale writes), then confirm writes resume automatically once quorum returns.

### Lab 1: PITR Disaster Recovery (Accidental `dropCollection()` Recovery with MinIO S3)
1. Deploy local MinIO S3 (`cgr.dev/chainguard/minio:latest`) with a `mongo-backups` bucket.
2. Enable **Percona Backup for MongoDB (PBM)** with continuous **oplog slicing** and take a full base backup.
3. Insert 2 timestamped batches of MD5-checksummed documents (`500` + `250` = `750` docs), record the exact UTC timestamp after Batch 2, wait 3s, then execute an accidental `db.orders_pitr.drop()`.
4. Run a Point-in-Time Recovery (PITR) to the pre-disaster timestamp and verify `750/750` documents and `0` MD5 mismatches.

### Lab 2: Chaos & Split-Brain (`tc netem` Latency + Primary Network Partition)
1. Using `tc netem` inside the kind node pod network namespaces, inject `0ms`, `50ms`, and `150ms` egress delay on both secondaries and measure the exact `w: "majority"` write TPS and commit latency drop; capture `mongo-lab2-latency.png`.
2. Network-partition the active primary with `iptables` (`DROP` non-loopback) while 8 checksummed writers are running — do NOT kill the pod. Verify the isolated primary steps down when it loses majority heartbeats (preventing split-brain), a secondary wins election, writes resume with 0 lost majority-ACKed docs, and the old primary rolls back/re-syncs cleanly when healed; capture `mongo-lab2-partition.png`.

### Lab 3: High-Throughput Write Scaling (Redpanda + Micro-Batch `bulk_write`)
1. Deploy lightweight Redpanda (`v24.3.7`), topic `events` (4 partitions).
2. Compare **8-thread single-doc `insert_one`** (`w: "majority", j: true`) vs producing `100,000` events into Redpanda and consuming them in micro-batches of `2,000` documents using `insert_many(..., ordered=False)` / `bulk_write`.
3. Verify `100,000/100,000` documents, `0` replication lag, compute the exact speedup multiplier, and capture `mongo-lab3-redpanda-bulk.png`.

### Lab 4: MongoDB Sharded Cluster vs Single Replica Set Comparison
1. Deploy a **2-shard MongoDB Sharded Cluster** (`mongos` + Config Server RS + `shard0` RS + `shard1` RS) with hashed shard key `{ tenant_id: "hashed" }`.
2. Run a 16-thread write throughput benchmark against `mongos` and compare TPS & latency against the single Replica Set.
3. Run a **blast-radius test**: force-kill `shard0`'s primary mid-storm and verify `shard1` tenants experience 0 failed writes while `shard0` fails over with 0 lost majority-ACKed writes.
4. Write a head-to-head architecture comparison guide (`MongoDB-Lab4-Comparison-Guide.md`) comparing Single RS vs Redpanda+`bulk_write` vs Sharded MongoDB (and vs PostgreSQL/CNPG).

### Final Deliverable
After all labs pass and are checked off in `MongoDB-Master-Lab-Plan.md`, write a self-contained, offline-ready HTML engineering blog post (`/home/toan/Dropbox/home-omarchy-docs/mongodb-ha-labs-blog.html`) with inline SVG diagrams, light/dark toggle, comparison tables, and all embedded Grafana screenshots.
