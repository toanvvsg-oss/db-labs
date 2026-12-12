#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

echo "=== 1. Ensuring pg-lab & MinIO are healthy ==="
mise exec -- kubectl wait --for=condition=Ready cluster/pg-lab --timeout=180s
mise exec -- kubectl rollout status deployment/minio --timeout=120s

PHASE=$(mise exec -- kubectl get pod write-sim -o jsonpath='{.status.phase}' 2>/dev/null || true)
if [ "$PHASE" != "Running" ]; then
  mise exec -- kubectl delete pod write-sim --ignore-not-found --wait=true >/dev/null 2>&1 || true
  cat <<'EOF' | mise exec -- kubectl apply -f -
apiVersion: v1
kind: Pod
metadata:
  name: write-sim
spec:
  restartPolicy: Never
  containers:
    - name: writer
      image: docker.io/library/postgres:17-bookworm
      imagePullPolicy: Never
      command: ["sleep", "3600"]
      env:
        - name: PGHOST
          value: pg-lab-rw
        - name: PGPORT
          value: "5432"
        - name: PGDATABASE
          value: app
        - name: PGUSER
          valueFrom:
            secretKeyRef:
              name: pg-lab-app
              key: username
        - name: PGPASSWORD
          valueFrom:
            secretKeyRef:
              name: pg-lab-app
              key: password
        - name: PGCONNECT_TIMEOUT
          value: "2"
EOF
fi
mise exec -- kubectl wait --for=condition=Ready pod/write-sim --timeout=60s

PRIMARY=$(mise exec -- kubectl get cluster pg-lab -o jsonpath='{.status.currentPrimary}')
echo "Current pg-lab primary: $PRIMARY"

echo "=== 2. Taking full base backup (pg-lab-base-backup) ==="
mise exec -- kubectl delete backup pg-lab-base-backup --ignore-not-found --wait=true >/dev/null 2>&1 || true
T_BKP_START=$(date +%s.%N)
cat <<'EOF' | mise exec -- kubectl apply -f -
apiVersion: postgresql.cnpg.io/v1
kind: Backup
metadata:
  name: pg-lab-base-backup
spec:
  method: barmanObjectStore
  target: primary
  cluster:
    name: pg-lab
EOF

BACKUP_PHASE=""
for _ in $(seq 1 120); do
  BACKUP_PHASE=$(mise exec -- kubectl get backup pg-lab-base-backup -o jsonpath='{.status.phase}' 2>/dev/null || true)
  if [ "$BACKUP_PHASE" = "completed" ]; then
    break
  elif [ "$BACKUP_PHASE" = "failed" ]; then
    echo "ERROR: Backup failed!"
    mise exec -- kubectl describe backup pg-lab-base-backup
    exit 1
  fi
  sleep 2
done
if [ "$BACKUP_PHASE" != "completed" ]; then
  echo "ERROR: Backup timed out in phase: $BACKUP_PHASE"
  mise exec -- kubectl describe backup pg-lab-base-backup
  exit 1
fi
T_BKP_END=$(date +%s.%N)
BACKUP_SEC=$(awk "BEGIN {printf \"%.2f\", $T_BKP_END - $T_BKP_START}")
BACKUP_ID=$(mise exec -- kubectl get backup pg-lab-base-backup -o jsonpath='{.status.backupId}')
echo "Base backup completed in ${BACKUP_SEC}s (backupId: $BACKUP_ID)"

echo "=== 3. Inserting pre-disaster writes (Batch 1: 500 rows, Batch 2: 250 rows) ==="
mise exec -- kubectl exec write-sim -- psql -q -v ON_ERROR_STOP=1 -c "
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
mise exec -- kubectl exec "$PRIMARY" -- psql -q -U postgres -c "SELECT pg_switch_wal();" >/dev/null

sleep 2

mise exec -- kubectl exec write-sim -- psql -q -v ON_ERROR_STOP=1 -c "
  INSERT INTO orders_pitr (id, batch, payload, payload_md5)
  SELECT g, 2, 'order-b2-' || g || '-' || md5(g::text), md5('order-b2-' || g || '-' || md5(g::text))
  FROM generate_series(501, 750) AS g;
"

PRE_DISASTER_TS=$(mise exec -- kubectl exec "$PRIMARY" -- psql -q -U postgres -d app -Atc "SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US+00');")
PRE_DISASTER_LSN=$(mise exec -- kubectl exec "$PRIMARY" -- psql -q -U postgres -d app -Atc "SELECT pg_current_wal_lsn();")
PRE_COUNT=$(mise exec -- kubectl exec write-sim -- psql -q -Atc "SELECT count(*) FROM orders_pitr;")
echo "Pre-disaster rows: $PRE_COUNT | Timestamp (UTC): $PRE_DISASTER_TS | LSN: $PRE_DISASTER_LSN"

echo "=== 4. Waiting 3s, then simulating accidental DROP TABLE orders_pitr ==="
sleep 3
DISASTER_TS=$(mise exec -- kubectl exec "$PRIMARY" -- psql -q -U postgres -d app -Atc "SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US+00');")
mise exec -- kubectl exec write-sim -- psql -v ON_ERROR_STOP=1 -c "DROP TABLE orders_pitr;"
echo "DROP TABLE executed at (UTC): $DISASTER_TS"

echo "Switching WAL and waiting 5s for archive upload to MinIO..."
mise exec -- kubectl exec "$PRIMARY" -- psql -q -U postgres -c "SELECT pg_switch_wal();" >/dev/null
sleep 5

PG_LAB_EXISTS=$(mise exec -- kubectl exec "$PRIMARY" -- psql -q -U postgres -d app -Atc "SELECT to_regclass('public.orders_pitr') IS NOT NULL;")
echo "orders_pitr exists on pg-lab after disaster: $PG_LAB_EXISTS"
mise exec -- kubectl exec "$PRIMARY" -- psql -U postgres -c "SELECT archived_count, last_archived_wal, failed_count FROM pg_stat_archiver;"

echo "=== 5. Deploying declarative PITR recovery cluster (pg-lab-pitr) to targetTime='$PRE_DISASTER_TS' ==="
mise exec -- kubectl delete cluster pg-lab-pitr --ignore-not-found --wait=true >/dev/null 2>&1 || true

T_REC_START=$(date +%s.%N)
cat <<EOF | mise exec -- kubectl apply -f -
apiVersion: postgresql.cnpg.io/v1
kind: Cluster
metadata:
  name: pg-lab-pitr
spec:
  instances: 1
  imageName: docker.io/library/pg17-barman:17-bookworm
  imagePullPolicy: Never
  postgresUID: 999
  postgresGID: 999
  storage:
    size: 1Gi
  bootstrap:
    recovery:
      source: pg-lab-archive
      recoveryTarget:
        targetTime: "$PRE_DISASTER_TS"
  externalClusters:
    - name: pg-lab-archive
      barmanObjectStore:
        destinationPath: s3://pg-backups/
        serverName: pg-lab
        endpointURL: http://minio.default.svc.cluster.local:9000
        s3Credentials:
          accessKeyId:
            name: minio-creds
            key: ACCESS_KEY_ID
          secretAccessKey:
            name: minio-creds
            key: ACCESS_SECRET_KEY
EOF

mise exec -- kubectl wait --for=condition=Ready cluster/pg-lab-pitr --timeout=240s
T_REC_END=$(date +%s.%N)
REC_SEC=$(awk "BEGIN {printf \"%.2f\", $T_REC_END - $T_REC_START}")
echo "pg-lab-pitr became Ready in ${REC_SEC}s!"

echo "=== 6. Verifying 100% Point-in-Time Recovery on pg-lab-pitr-1 ==="
REC_TOTAL=$(mise exec -- kubectl exec pg-lab-pitr-1 -- psql -q -U postgres -d app -Atc "SELECT count(*) FROM orders_pitr;")
REC_BAD_MD5=$(mise exec -- kubectl exec pg-lab-pitr-1 -- psql -q -U postgres -d app -Atc "SELECT count(*) FROM orders_pitr WHERE payload_md5 <> md5(payload);")
PG_LAB_STILL_GONE=$(mise exec -- kubectl exec "$PRIMARY" -- psql -q -U postgres -d app -Atc "SELECT to_regclass('public.orders_pitr') IS NOT NULL;")

echo "Recovered rows on pg-lab-pitr: $REC_TOTAL (expected: 750)"
echo "Corrupted MD5 rows:            $REC_BAD_MD5 (expected: 0)"
echo "orders_pitr still gone on pg-lab: $PG_LAB_STILL_GONE (expected: f)"

mise exec -- kubectl exec pg-lab-pitr-1 -- psql -U postgres -d app -c "
  SELECT batch, count(*) AS rows, min(id) AS min_id, max(id) AS max_id,
         min(created_at) AS first_ts, max(created_at) AS last_ts
  FROM orders_pitr
  GROUP BY batch
  ORDER BY batch;
"

echo "=== 7. MinIO pg-backups S3 object inventory ==="
mise exec -- kubectl exec pg-lab-pitr-1 -- python3 -c '
import boto3
s3 = boto3.client("s3", endpoint_url="http://minio.default.svc.cluster.local:9000",
                  aws_access_key_id="minioadmin", aws_secret_access_key="minioadmin123", region_name="us-east-1")
paginator = s3.get_paginator("list_objects_v2")
total_objs = 0
total_bytes = 0
wal_objs = 0
base_objs = 0
for page in paginator.paginate(Bucket="pg-backups"):
    for obj in page.get("Contents", []):
        total_objs += 1
        total_bytes += obj["Size"]
        if "/wals/" in obj["Key"]:
            wal_objs += 1
        elif "/base/" in obj["Key"]:
            base_objs += 1
print(f"Total objects: {total_objs} | Base backup files: {base_objs} | Archived WAL files: {wal_objs} | Total size: {total_bytes/1048576:.2f} MB")
'

if [ "$REC_TOTAL" -ne 750 ] || [ "$REC_BAD_MD5" -ne 0 ] || [ "$PG_LAB_STILL_GONE" != "f" ]; then
  echo "FAIL: PITR verification failed!"
  exit 1
fi

echo "PASS: 100% Point-in-Time Recovery confirmed (750/750 rows, 0 checksum errors)!"
