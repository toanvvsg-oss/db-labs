# PostgreSQL / CloudNativePG Labs (`postgres-cnpg`)

End-to-end HA, PITR, Chaos, High-Throughput Write Scaling, and Multi-Shard vs Distributed SQL labs on a 3-node `kind` cluster.

---

## Study in the browser

From the repository root, use `./lab up` and open [PostgreSQL Fundamentals](http://127.0.0.1:8710/#postgres)
or [CloudNativePG](http://127.0.0.1:8710/#cnpg). The ten CloudNativePG
guide numbers match the scripts below. Each quiz checks your interpretation of
an example. The page shows read-only source snapshots. It cannot run the cluster scripts and has no kubeconfig.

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

## Optional infrastructure setup

The following procedure is separate from the web course. It can download tools,
images and manifests, build software, delete pods and replace synthetic data.
Use only a disposable local `kind-cnpg-lab` context. Review the operator manifest,
base images and dependencies before provisioning. Use a reviewed local copy
of the CNPG release manifest. The web course needs none of these downloads.

The scripts require Python 3 on the host. They check the current context,
compare its API address and certificate authority with the local kind cluster,
then pin the connection for the run. Use one script at a time. These checks
do not protect data inside the intended disposable cluster. Reserve the lab
table names for synthetic data.

* Labs 01, 02, 04 and 07 report the observed primary change and when the
  polling client first found a write acknowledgment from the new primary.
  This is an upper bound on the observed recovery time.
* Lab 06 refuses to replace an existing backup or recovery cluster. Keep
  the restored database for inspection. Use a fresh lab for a repeat run.
* Lab 07 verifies a fencing metric separately. Its partition exercise cannot
  establish that two primaries never overlapped.
* Labs 09 and 10 require unused namespaces. Their reported promotion and
  rollout timings are control-plane observations.

Run `bash tests/cnpg-safety.sh` from the repository root to test the guards
with mocked commands. No cluster is required.

Lab 08 expects a reviewed, preloaded `db-labs/kafka-bench:local` image on
each node with Python, psycopg2 and kafka-python-ng. There is no runtime pip
installation. The consumer reports `consumer_sec` and `consumer_rate` excluding
producer time, replacing the former `e2e_sec` and `e2e_rate` fields.


```bash
cd postgres-cnpg
mise trust
mise exec -- kind create cluster --config manifests/kind-config.yaml
mise exec -- kubectl --context kind-cnpg-lab apply --server-side -f \
  "${CNPG_MANIFEST:?Set CNPG_MANIFEST to the reviewed local cnpg-1.31.0.yaml}"

# Build & load pg17 + barman-cli-cloud image into kind nodes
docker build -f manifests/Dockerfile.pg17-barman -t docker.io/library/pg17-barman:17-bookworm manifests/
for node in cnpg-lab-control-plane cnpg-lab-worker cnpg-lab-worker2; do
  docker save docker.io/library/pg17-barman:17-bookworm | docker exec -i "$node" ctr --namespace=k8s.io images import -
done

# Deploy MinIO, Prometheus/Grafana, PostgreSQL cluster & PgBouncer Pooler
mise exec -- kubectl --context kind-cnpg-lab apply -f manifests/minio.yaml
mise exec -- kubectl --context kind-cnpg-lab apply -f manifests/monitoring.yaml
mise exec -- kubectl --context kind-cnpg-lab apply -f manifests/pg-cluster.yaml
mise exec -- kubectl --context kind-cnpg-lab apply -f manifests/pooler-rw.yaml

# Run any lab
./labs/01-switchover.sh
```
