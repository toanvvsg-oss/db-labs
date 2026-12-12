# Database Labs

Explore 70 lessons across nine tracks. Practice on MongoDB 8, PostgreSQL 17 and Redis 6.2 in a disposable kind pod. Use interactive models for distributed systems and study recorded CloudNativePG runs.

## Start the web course

Use a local Docker engine, kind, kubectl and Bash. The tested machine already
had the images listed in [mongodb/kind/images](mongodb/kind/images). The launcher
stops on a missing image or ID mismatch. Review any new image source and digest
before changing those pins. No package installation is part of startup.

```sh
./lab up
```

Open [Database Labs](http://localhost:8710/) and choose a track.

| Track | Format | What you learn |
|---|---|---|
| [MongoDB](http://localhost:8710/#mongodb) | 8 live shell lessons | Write queries, inspect execution plans and test transactions |
| [PostgreSQL Fundamentals](http://localhost:8710/#postgres) | 6 guided lessons | Read SQL and reason about indexes, MVCC, vacuum, locks and WAL |
| [CloudNativePG](http://localhost:8710/#cnpg) | 10 guided labs | Interpret failover, recovery, ingestion and scaling experiments |
| [PostgreSQL practice](http://localhost:8710/#sql) | 6 live | Compare transaction snapshots and reproduce contention in sessions A and B |
| [Database Fundamentals](http://localhost:8710/#internals) | 6 live, 4 models | Step through a B-tree split and inspect pages, estimates and bloat |
| [Advanced MongoDB](http://localhost:8710/#advanced) | 10 live, 2 models | Analyze index plans, aggregations, migration and BSON restore |
| [On call](http://localhost:8710/#incidents) | 4 live, 4 models | Investigate symptoms, collect evidence and verify a fix |
| [Engine Comparisons](http://localhost:8710/#compare) | 5 models | Compare PostgreSQL, MongoDB and CockroachDB under the same conditions |
| [Redis & Kafka](http://localhost:8710/#streams) | 2 live Redis, 3 Kafka models | Test conditional writes, trace offsets and reason about replay |

For a first live exercise, open [Documents and BSON](http://localhost:8710/#lesson-1).

Type `db.getName()` in Shell input and click **Run**. Try the task, click
**Check work**, then try the experiment. A hint and a worked answer are
available in each lesson. **Put answer in terminal** lets you inspect the
command before running it. Check results reflect your data or output, so compare
intermediate observations too.

| Lessons | Focus |
|---|---|
| 1–2 | BSON dates, unique IDs, filters, projection and sorting |
| 3–4 | Conditional updates, deletes and matching embedded array elements |
| 5–6 | Aggregation pipelines and compound index measurements |
| 7–8 | Transaction rollback, commit and change streams |

Try [failover under heavy WAL load](http://localhost:8710/#cnpg-4) to
separate the recovery clocks, or [Redpanda and COPY](http://localhost:8710/#cnpg-8)
to inspect the nested timers. Choose a stage in each diagram, predict the
result, read the annotated code and work through the exercise before opening
the solution. Each CNPG study includes three checks. Previously earned
completion badges are preserved.

The guides use recorded results and cannot launch operational scripts. See
[the CNPG guide](postgres-cnpg/README.md) for the separate cluster.
For live SQL, try [the snapshot lab](http://localhost:8710/#sql-3).
Run the commands in order in the indicated terminals. Use Check work
after committing. Opening a model requires no live database session.

### Keep your progress

Use one browser tab and keep using the same address and browser profile.
The catalog remembers completions, CNPG checkpoints, workshop notes and
where you left off. Use **Export progress** for a JSON backup before clearing
site data or moving machines. **Import progress** merges completions and keeps
both versions of differing notes. The file contains plain text. Keep secrets out.
If you previously used 127.0.0.1, export there and import at localhost.
There is no account or cloud sync.

Starting or resetting a live lesson replaces its practice state. The backup
excludes terminal history, transactions and database contents. Ctrl-C stops
forwarding. Use `./lab serve` to reconnect. Redeploying resets the databases
while progress stays in the browser.

| Command | Effect |
|---|---|
| `./lab status` | Check the dedicated course pod |
| `./lab serve` | Reconnect to the existing course without redeploying |
| `./lab deploy` | Replace the course pod and discard practice data after edits. Restart forwarding afterward |
| `./lab test` | Reset practice and check all 36 live lessons against the three engines. Run between learning sessions |
| `./tests/browser` | Test the UI and progress offline with a simulated shell and the pinned local platform-labs test image |
| `./lab down` | Delete only the managed db-labs-mongo cluster and its disposable data |

### Local use and trust

The launcher creates a single-node kind cluster with a separate kubeconfig
under ignored `.mongodb-kind/`. Keep that directory private. The course runs as
a non-root user with a read-only filesystem, no service account token, host
mounts or Docker socket. All database processes and the web server bind to pod loopback.
There is no public Service. The port-forward listens on 127.0.0.1 only.

The terminal runs real JavaScript with the privileges of the course container.
Anyone with local access to the endpoint can control that session. Default kind
networking may allow outbound traffic. Use synthetic data, trusted commands
and a personal machine. Never expose the port or paste credentials.
Image ID checks detect cache changes after pinning. They do not authenticate
the original publisher. The launcher imports the host platform's cached layers
into kind. The pod uses `imagePullPolicy: Never`.

See the [architecture and roadmap](ARCHITECTURE.md) for the interface contract
and future tracks. The single-member replica set supports transactions and
change streams. Elections and multi-node failover belong in a separate topology.

## Lab Modules

| Module | Stack | Status | Guide |
| :--- | :--- | :---: | :--- |
| **`postgres-cnpg/`** | CloudNativePG `v1.31.0`, PostgreSQL 17, PgBouncer, MinIO S3, Redpanda, Prometheus + Grafana, CockroachDB `v24.3.6` | **16 web guides and 10 separate scripts** | [postgres-cnpg/README.md](./postgres-cnpg/README.md) |
| **`mongodb/`** | MongoDB 8.0, mongosh and kind | **8 web lessons** | [Start here](#start-the-web-course) |
| **`curriculum/`** | SQL, internals, advanced MongoDB, incidents, comparisons, Redis and Kafka | 46 workshops | [Web course](#start-the-web-course) |

---

## Highlights from `postgres-cnpg/`

- **Historical runs** reported no missing acknowledged writes across planned switchovers (`3.13s–3.15s`), primary `SIGKILL` (`2.17s` promotion), heavy WAL storms (`14.69 MB` WAL, `17.62s` promotion), and silent `iptables` network partitions (`55.70s` promotion). These times measure primary changes. They do not establish client recovery time or exclude a transient split brain.
- **PgBouncer Connection Pooling:** Scaled from a hard crash at `80` direct connections to **`200` concurrent clients with `0` failed transactions**, reducing PostgreSQL backends by **3.1× (`81 → 26`)**.
- **Point-in-Time Recovery (PITR):** Restored **`750 / 750`** checksummed rows in `25.92s` after an accidental `DROP TABLE` using Barman + MinIO S3.
- **Redpanda + Micro-Batch `COPY`:** Accelerated ingest from `1,045.9 rows/s` (single-row ACID `INSERT`) to **`68,583.2 rows/s` in the consumer phase (`65.6×`, excluding production)** / **`179,416.0 rows/s` DB-only (`171.5×`)** with `0` replication lag at the final sample.
- **2-Shard CNPG vs CockroachDB:** Measured `1,753.2 TPS` (`9.08 ms`, `0` errors on healthy shard during primary kill) vs `2,486.2 TPS` (`6.42 ms`, `11` transient errors on node kill).
