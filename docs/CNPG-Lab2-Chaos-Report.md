# CloudNativePG Lab 2: Chaos & Split-Brain Report

**Date:** 2026-12-12  
**Lab Script:** `/home/toan/Work/platform-engineering/cnpg-switchover-lab/run-chaos-lab.sh`  
**Status:** **PASS — Zero data loss & zero split-brain under network latency, primary partition, and fencing**

---

## 1. Part 2A: Artificial Cross-AZ Network Latency (`tc netem`)

Injected egress delay via `tc qdisc replace dev eth0 root netem delay <ms>` directly into the network namespaces of both synchronous standbys (`pg-lab-2`, `pg-lab-3`) while running `pgbench -c 16 -j 8 -T 15` against `pg-lab-rw` (`any 1` synchronous quorum):

| Added Standby Egress Delay | Transactions (15s) | Write TPS | Avg Commit Latency | Failed Txns | Throughput Drop vs 0ms |
| :---: | :---: | :---: | :---: | :---: | :---: |
| **0 ms (Baseline)** | 14,397 | **962.14 TPS** | `16.63 ms` | 0 | `1.0×` |
| **50 ms** | 1,935 | **128.35 TPS** | `124.66 ms` | 0 | **`7.5×` slower** |
| **150 ms** | 710 | **45.83 TPS** | `349.11 ms` | 0 | **`21.0×` slower** |

- **Screenshot:** `cnpg-lab2-latency.png`
- **Why it dropped 21×:** Under synchronous replication, every `COMMIT` blocks until at least 1 standby receives, flushes, and ACKs the WAL record. Worse, when concurrent transactions update shared hot rows (`pgbench_branches`), holding row locks open across a `50–150 ms` network RTT serializes lock waiters, multiplying latency degradation.
- **Production takeaway:** Keep synchronous replicas **intra-region** (sub-2ms cross-AZ RTT). Use **asynchronous** replication (or CNPG Replica Clusters) for cross-region DR.

---

## 2. Part 2B: Primary Network Partition (`iptables`) & Split-Brain Prevention

Isolated the active primary `pg-lab-1` (`10.244.2.23`) at the network namespace level (`iptables -I INPUT 1 ! -i lo -j DROP && iptables -I OUTPUT 1 ! -o lo -j DROP`) while `8` concurrent checksummed writers hammered `pg-lab-rw`:

| Metric | Observed Result |
| :--- | :--- |
| **Partitioned Primary** | `pg-lab-1` (`10.244.2.23`) |
| **Promoted Primary** | `pg-lab-2` (`10.244.1.11`) |
| **Partition Failover Time (RTO)** | **`55.70s`** |
| **Full 3/3 Healing Time (after `iptables -F`)** | **`79.62s` from partition** (`pg-lab-1` rejoined as `quorum` sync standby) |
| **Client-ACKed Writes** | `592` |
| **Rows Persisted on `pg-lab-2`** | `597` (`592` from `pg-lab-1` + `5` committed on `pg-lab-2` after failover) |
| **Missing ACKed Writes** | **`0`** |
| **Corrupted MD5 Checksums** | **`0`** |
| **Failed Write Attempts (outage window)** | `264` |

- **Why RTO was `55.70s` (vs `2.17s` on `SIGKILL`):** A pod force-delete triggers an immediate Kubernetes API deletion event. A *silent network drop* forces Kubernetes kubelet liveness/readiness probes and the CNPG operator's HTTP health checks to time out across `failureThreshold` retries before declaring the primary dead and promoting `pg-lab-2`.
- **Zero Split-Brain:** Once `iptables` healed, `pg-lab-1` reconciled cleanly as a `quorum` streaming replica (`lag_bytes: 4072` catching up to `0`), never accepting stale writes as a dual-primary.

---

## 3. Part 2C: Explicit CNPG Fencing Verification

- Applied `cnpg.io/fencedInstances=["pg-lab-1"]` on `cluster/pg-lab`.
- Verified pod restarted in fenced standby mode and exported `cnpg_collector_fencing_on 1` on `:9187/metrics`.
- Removed the annotation; cluster returned to `3/3` healthy state.
- **Screenshot:** `cnpg-lab2-partition.png`
