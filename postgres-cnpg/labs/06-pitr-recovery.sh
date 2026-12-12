#!/usr/bin/env bash
# Lab 1: Base backup + accidental DROP TABLE + declarative PITR recovery via MinIO S3.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
source "${SCRIPT_DIR}/../lib/common.sh"

kctl wait --for=condition=Ready "cluster/${DEFAULT_CLUSTER}" --timeout=180s >/dev/null
kctl rollout status deployment/minio --timeout=120s >/dev/null
ensure_write_sim

primary="$(get_primary)"
log "Current primary: ${primary}"

log "Ensuring pg-backups bucket exists in MinIO..."
kctl exec -i write-sim -- python3 - s3-ensure-bucket < "${PG_LAB_ROOT}/lib/bench.py"

log "Taking full base backup (pg-lab-base-backup)..."
kctl delete backup pg-lab-base-backup --ignore-not-found --wait=true >/dev/null 2>&1 || true
t_bkp0="$(date +%s.%N)"
cat <<EOF | kctl apply -f -
apiVersion: postgresql.cnpg.io/v1
kind: Backup
metadata:
  name: pg-lab-base-backup
spec:
  method: barmanObjectStore
  target: primary
  cluster:
    name: ${DEFAULT_CLUSTER}
EOF

phase=""
for _ in $(seq 1 120); do
  phase="$(kctl get backup pg-lab-base-backup -o jsonpath='{.status.phase}' 2>/dev/null || true)"
  [ "${phase}" = "completed" ] && break
  [ "${phase}" = "failed" ] && die "Base backup failed!"
  sleep 2
done
[ "${phase}" = "completed" ] || die "Base backup timed out (phase=${phase})"
log "Base backup completed in $(elapsed_sec "${t_bkp0}" "$(date +%s.%N)")s (backupId=$(kctl get backup pg-lab-base-backup -o jsonpath='{.status.backupId}'))"

log "Inserting 750 MD5-checksummed rows across 2 batches..."
kctl exec write-sim -- psql -q -v ON_ERROR_STOP=1 -c "
  DROP TABLE IF EXISTS orders_pitr;
  CREATE TABLE orders_pitr (
    id INT PRIMARY KEY,
    batch INT NOT NULL,
    payload TEXT NOT NULL,
    payload_md5 TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
  );
  INSERT INTO orders_pitr (id, batch, payload, payload_md5)
  SELECT g, 1, 'order-b1-' || g || '-' || md5(g::text), md5('order-b1-' || g || '-' || md5(g::text))
  FROM generate_series(1, 500) AS g;
"
kctl exec "${primary}" -- psql -q -U postgres -c "SELECT pg_switch_wal();" >/dev/null
sleep 2

kctl exec write-sim -- psql -q -v ON_ERROR_STOP=1 -c "
  INSERT INTO orders_pitr (id, batch, payload, payload_md5)
  SELECT g, 2, 'order-b2-' || g || '-' || md5(g::text), md5('order-b2-' || g || '-' || md5(g::text))
  FROM generate_series(501, 750) AS g;
"

pre_ts="$(kctl exec "${primary}" -- psql -q -U postgres -d app -Atc "SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US+00');")"
log "Pre-disaster recoveryTarget UTC: ${pre_ts}"

sleep 3
log "Simulating accidental DROP TABLE orders_pitr..."
kctl exec write-sim -- psql -v ON_ERROR_STOP=1 -c "DROP TABLE orders_pitr;"
kctl exec "${primary}" -- psql -q -U postgres -c "SELECT pg_switch_wal();" >/dev/null
sleep 5

log "Restoring new cluster pg-lab-pitr to ${pre_ts}..."
kctl delete cluster pg-lab-pitr --ignore-not-found --wait=true >/dev/null 2>&1 || true
t_rec0="$(date +%s.%N)"
cat <<EOF | kctl apply -f -
apiVersion: postgresql.cnpg.io/v1
kind: Cluster
metadata:
  name: pg-lab-pitr
spec:
  instances: 1
  imageName: ${PG_IMAGE}
  imagePullPolicy: Never
  postgresUID: 999
  postgresGID: 999
  storage:
    size: 1Gi
  bootstrap:
    recovery:
      source: pg-lab-archive
      recoveryTarget:
        targetTime: "${pre_ts}"
  externalClusters:
    - name: pg-lab-archive
      barmanObjectStore:
        destinationPath: s3://pg-backups/
        serverName: ${DEFAULT_CLUSTER}
        endpointURL: http://minio.default.svc.cluster.local:9000
        s3Credentials:
          accessKeyId:
            name: minio-creds
            key: ACCESS_KEY_ID
          secretAccessKey:
            name: minio-creds
            key: ACCESS_SECRET_KEY
EOF

kctl wait --for=condition=Ready cluster/pg-lab-pitr --timeout=240s >/dev/null
log "pg-lab-pitr Ready in $(elapsed_sec "${t_rec0}" "$(date +%s.%N)")s"

rec_total="$(kctl exec pg-lab-pitr-1 -- psql -q -U postgres -d app -Atc "SELECT count(*) FROM orders_pitr;")"
rec_bad="$(kctl exec pg-lab-pitr-1 -- psql -q -U postgres -d app -Atc "SELECT count(*) FROM orders_pitr WHERE payload_md5 <> md5(payload);")"
src_exists="$(kctl exec "${primary}" -- psql -q -U postgres -d app -Atc "SELECT to_regclass('public.orders_pitr') IS NOT NULL;")"
kctl exec -i pg-lab-pitr-1 -- python3 - s3-stats < "${PG_LAB_ROOT}/lib/bench.py"

[ "${rec_total}" -eq 750 ] && [ "${rec_bad}" -eq 0 ] && [ "${src_exists}" = "f" ] \
  || die "PITR check failed: total=${rec_total}, bad_md5=${rec_bad}, src_exists=${src_exists}"

log "PASS: 750/750 rows recovered via PITR with 0 checksum errors."
