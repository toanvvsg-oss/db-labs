# CloudNativePG Lab 1: Point-in-Time Recovery (PITR) After Accidental `DROP TABLE`

**Date:** 2026-12-12  
**Lab Directory:** `/home/toan/Work/platform-engineering/cnpg-switchover-lab`  
**Status:** **PASS — 750/750 rows recovered (`0` checksum errors)**

---

## 1. Setup & Infrastructure

| Component | Details |
| :--- | :--- |
| **PostgreSQL Image** | `docker.io/library/pg17-barman:17-bookworm` (`postgres:17-bookworm` + `barman-cli-cloud` `3.21.0-1.pgdg12+1`) |
| **S3 Object Store** | MinIO (`cgr.dev/chainguard/minio:latest`) in `default` namespace (`http://minio.default.svc.cluster.local:9000`, bucket `pg-backups`) |
| **Source Cluster** | `pg-lab` (`3` instances, `pg-lab-1` primary, sync quorum `any 1`, `ContinuousArchiving: True`) |
| **WAL Compression** | `gzip` via `spec.backup.barmanObjectStore` |
| **Recovery Cluster** | `pg-lab-pitr` (`1` instance bootstrapped declaratively via `spec.bootstrap.recovery.recoveryTarget.targetTime`) |

### Files Added / Updated
- `Dockerfile.pg17-barman` — Adds `barman-cli-cloud` on top of `postgres:17-bookworm`
- `minio.yaml` — MinIO deployment, `minio-creds` Secret, and Service
- `pg-cluster.yaml` — Updated `pg-lab` with `pg17-barman:17-bookworm` and `spec.backup.barmanObjectStore`
- `run-pitr-lab.sh` — End-to-end automated PITR backup, disaster, restore, and verification script

---

## 2. Exact Event Timeline (UTC)

| Event | Timestamp / Details |
| :--- | :--- |
| **1. Base Backup (`pg-lab-base-backup`)** | Completed in **`4.27s`** (`backupId: 20261212T004358`) |
| **2. Pre-Disaster Batch 1 (500 rows)** | `id 1..500` committed (`00:44:02.933494+00` – `00:44:02.9354+00`), followed by `pg_switch_wal()` |
| **3. Pre-Disaster Batch 2 (250 rows)** | `id 501..750` committed (`00:44:05.198202+00` – `00:44:05.199147+00`) |
| **4. Recovery Target Captured** | **`2026-12-12 00:44:05.320843+00`** (LSN `0/3A00D410`, `750` rows present) |
| **5. Accidental Disaster (`DROP TABLE`)** | `DROP TABLE orders_pitr;` executed at **`2026-12-12 00:44:08.673432+00`** + `pg_switch_wal()` |
| **6. Declarative PITR Restore (`pg-lab-pitr`)** | Restored from MinIO `s3://pg-backups/` to `targetTime` in **`25.92s`** |

---

## 3. Verification Output

- **Source cluster (`pg-lab`):** `to_regclass('public.orders_pitr') IS NOT NULL` → **`f`** (table remained dropped)
- **Recovered cluster (`pg-lab-pitr-1`):**
  - Total rows in `orders_pitr`: **`750`** (Batch 1: `500` rows `1..500`; Batch 2: `250` rows `501..750`)
  - Corrupted MD5 checksums (`payload_md5 <> md5(payload)`): **`0`**
- **WAL Archiver (`pg_stat_archiver` on `pg-lab-1`):** `archived_count: 46` (`last_archived_wal: 00000005000000000000003A`)
- **MinIO `pg-backups` S3 Inventory:** `9` total objects (`2` base backup files + `7` archived WAL files, **`186.52 MB`** total)

---

## 4. Key Engineering Takeaways

1. **HA ≠ Disaster Recovery:** Synchronous replicas immediately replayed `DROP TABLE orders_pitr` in milliseconds—only continuous WAL archiving + base backups to S3 (`barmanObjectStore`) saved the data.
2. **Declarative PITR in Seconds:** Creating a brand-new `Cluster` (`pg-lab-pitr`) with `bootstrap.recovery.recoveryTarget.targetTime` automatically pulled the base backup and replayed WAL segments up to `00:44:05.320843+00`, stopping safely **3.35 seconds before** the `DROP TABLE`.
3. **Production Migration Note (CNPG 1.32.0):** CloudNativePG `v1.31.0` emitted a deprecation warning for native `spec.backup.barmanObjectStore` (scheduled for removal in CNPG `1.32.0`). For long-term production deployments on `1.32+`, migrate to the **CNPG Barman Cloud Plugin** (`plugin-barman-cloud` + `cert-manager` + `ObjectStore` CRD).
4. **Always Set `archive_timeout` in Production:** PostgreSQL archives a WAL segment only when 16 MB fills or `pg_switch_wal()` / `archive_timeout` triggers. Setting `archive_timeout` (e.g., `60s`–`300s`) bounds your maximum RPO on low-traffic databases.
