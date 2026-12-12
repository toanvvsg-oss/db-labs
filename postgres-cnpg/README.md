# PostgreSQL / CloudNativePG Labs (`postgres-cnpg`)

End-to-end HA, PITR, Chaos, High-Throughput Write Scaling, and Multi-Shard vs Distributed SQL labs on a 3-node `kind` cluster.

---

## Directory Layout

```text
postgres-cnpg/
├── mise.toml                 # Pins kind@0.33.0 & kubectl@1.37.3
├── manifests/                # Kubernetes YAML & custom pg17-barman Dockerfile
├── lib/
│   ├── common.sh             # Shared kctl, write-sim, checksum writer, netns & Grafana helpers
│   └── bench.py              # Typed Python CLI for Kafka/COPY, sharded CNPG, CRDB & S3
├── labs/                     # Executable lab scripts (01 through 10)
└── docs/                     # Reports, Grafana screenshots & offline HTML blog
```

---

## Lab Scripts (`labs/`)

| Script | Lab | What It Tests | Report |
| :--- | :---: | :--- | :--- |
| `01-switchover.sh` | Lab 0 | Planned switchover (`status.targetPrimary`) under live writes | [Switchover Report](./docs/CNPG-Switchover-Lab-Report.md) |
| `02-hard-failover.sh` | Lab 0 | 8-worker checksummed write storm + primary `SIGKILL` | [Switchover Report](./docs/CNPG-Switchover-Lab-Report.md) |
| `03-pgbench-ceiling.sh` | Lab 0 | `pgbench` TPC-B concurrency sweep (`8 → 64` clients, sync `any 1`) | [Switchover Report](./docs/CNPG-Switchover-Lab-Report.md) |
| `04-heavy-wal-failover.sh` | Lab 0 | `pgbench` 24c + 16× 4KB writers + primary `SIGKILL` | [Switchover Report](./docs/CNPG-Switchover-Lab-Report.md) |
| `05-quorum-boundary.sh` | Lab 0 | Quorum boundary (`1` vs `2` standbys killed, `IPC/SyncRep`) | [Switchover Report](./docs/CNPG-Switchover-Lab-Report.md) |
| `06-pitr-recovery.sh` | Lab 1 | MinIO S3 base backup + `DROP TABLE` + declarative PITR | [PITR Report](./docs/CNPG-Lab1-PITR-Report.md) |
| `07-chaos-split-brain.sh` | Lab 2 | `tc netem` standby latency + `iptables` primary partition + fencing | [Chaos Report](./docs/CNPG-Lab2-Chaos-Report.md) |
| `08-redpanda-copy.sh` | Lab 3 | Redpanda + micro-batch `COPY` vs single-row `INSERT` | [Scaling Report](./docs/CNPG-Lab3-Scaling-Report.md) |
| `09-sharded-cnpg.sh` | Lab 4A | 2-shard synchronous CNPG throughput + shard blast-radius | [Comparison Guide](./docs/CNPG-Lab4-Comparison-Guide.md) |
| `10-cockroachdb.sh` | Lab 4B | 3-node CockroachDB `v24.3.6` throughput + node-kill test | [Comparison Guide](./docs/CNPG-Lab4-Comparison-Guide.md) |

- **Master Roadmap:** [CNPG-Master-Lab-Plan.md](./docs/CNPG-Master-Lab-Plan.md)
- **Engineering Blog (HTML):** [cnpg-ha-switchover-blog.html](./docs/cnpg-ha-switchover-blog.html)

---

## Quickstart

```bash
cd postgres-cnpg
mise trust
mise exec -- kind create cluster --config manifests/kind-config.yaml
mise exec -- kubectl apply --server-side -f \
  https://raw.githubusercontent.com/cloudnative-pg/cloudnative-pg/release-1.31/releases/cnpg-1.31.0.yaml

# Build & load pg17 + barman-cli-cloud image into kind nodes
docker build -f manifests/Dockerfile.pg17-barman -t docker.io/library/pg17-barman:17-bookworm manifests/
for node in cnpg-lab-control-plane cnpg-lab-worker cnpg-lab-worker2; do
  docker save docker.io/library/pg17-barman:17-bookworm | docker exec -i "$node" ctr --namespace=k8s.io images import -
done

# Deploy MinIO, Prometheus/Grafana, PostgreSQL cluster & PgBouncer Pooler
mise exec -- kubectl apply -f manifests/minio.yaml
mise exec -- kubectl apply -f manifests/monitoring.yaml
mise exec -- kubectl apply -f manifests/pg-cluster.yaml
mise exec -- kubectl apply -f manifests/pooler-rw.yaml

# Run any lab
./labs/01-switchover.sh
```
