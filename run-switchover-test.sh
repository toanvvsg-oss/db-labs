#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

echo "=== 1. Launching write-sim pod ==="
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

mise exec -- kubectl wait --for=condition=Ready pod/write-sim --timeout=60s

echo "=== 2. Initializing switchover_test table ==="
mise exec -- kubectl exec write-sim -- psql -v ON_ERROR_STOP=1 -c "
  CREATE TABLE IF NOT EXISTS switchover_test (
    seq INT PRIMARY KEY,
    writer_ts TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    server_addr INET DEFAULT inet_server_addr()
  );
  TRUNCATE TABLE switchover_test;
"

INITIAL_PRIMARY=$(mise exec -- kubectl get cluster pg-lab -o jsonpath='{.status.currentPrimary}')
TARGET_PRIMARY="pg-lab-2"
if [ "$INITIAL_PRIMARY" = "pg-lab-2" ]; then
  TARGET_PRIMARY="pg-lab-1"
fi
echo "Initial primary: $INITIAL_PRIMARY (target: $TARGET_PRIMARY)"

echo "=== 3. Starting continuous write simulation ==="
mise exec -- kubectl exec write-sim -- sh -c '
  rm -f /tmp/acked.log /tmp/errors.log /tmp/stop_writer
  nohup sh -c "
    seq=1
    while [ ! -f /tmp/stop_writer ]; do
      ts=\$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)
      if out=\$(psql -q -v ON_ERROR_STOP=1 -Atc \"INSERT INTO switchover_test(seq) VALUES (\$seq) RETURNING seq, host(server_addr);\" 2>/dev/null); then
        echo \"\$out|\$ts\" >> /tmp/acked.log
      else
        echo \"\$seq|\$ts\" >> /tmp/errors.log
      fi
      seq=\$((seq + 1))
      sleep 0.15
    done
  " >/tmp/writer.out 2>&1 &
  echo $! > /tmp/writer.pid
'

sleep 4
PRE_COUNT=$(mise exec -- kubectl exec write-sim -- sh -c 'wc -l < /tmp/acked.log')
echo "Pre-switchover ACKed writes: $PRE_COUNT"

echo "=== 4. Triggering planned switchover to $TARGET_PRIMARY ==="
T_START=$(date +%s.%N)
mise exec -- kubectl patch cluster pg-lab --subresource=status --type=merge -p "{\"status\":{\"targetPrimary\":\"$TARGET_PRIMARY\"}}"

echo "Waiting for currentPrimary to become $TARGET_PRIMARY..."
for _ in $(seq 1 120); do
  CUR=$(mise exec -- kubectl get cluster pg-lab -o jsonpath='{.status.currentPrimary}')
  if [ "$CUR" = "$TARGET_PRIMARY" ]; then
    break
  fi
  sleep 0.5
done

mise exec -- kubectl wait --for=condition=Ready cluster/pg-lab --timeout=120s
T_END=$(date +%s.%N)
SWITCHOVER_SEC=$(awk "BEGIN {printf \"%.2f\", $T_END - $T_START}")
NEW_PRIMARY=$(mise exec -- kubectl get cluster pg-lab -o jsonpath='{.status.currentPrimary}')
echo "New primary: $NEW_PRIMARY (switchover took ${SWITCHOVER_SEC}s)"

echo "=== 5. Continuing writes on new primary for 4s ==="
sleep 4

echo "=== 6. Stopping write simulation ==="
mise exec -- kubectl exec write-sim -- sh -c '
  touch /tmp/stop_writer
  sleep 0.5
  if [ -f /tmp/writer.pid ]; then
    kill "$(cat /tmp/writer.pid)" 2>/dev/null || true
  fi
'

echo "=== 7. Verifying data integrity on new primary ($NEW_PRIMARY) ==="
mise exec -- kubectl exec write-sim -- sh -c 'cut -d"|" -f1 /tmp/acked.log | sort > /tmp/acked_seqs.txt'
mise exec -- kubectl exec "$NEW_PRIMARY" -- psql -U postgres -d app -Atc "SELECT seq FROM switchover_test ORDER BY seq;" | sort > /tmp/db_seqs.txt
mise exec -- kubectl cp default/write-sim:/tmp/acked_seqs.txt /tmp/acked_seqs.txt
mise exec -- kubectl cp default/write-sim:/tmp/acked.log /tmp/acked.log
mise exec -- kubectl cp default/write-sim:/tmp/errors.log /tmp/errors.log 2>/dev/null || true

ACKED_TOTAL=$(wc -l < /tmp/acked_seqs.txt)
DB_TOTAL=$(wc -l < /tmp/db_seqs.txt)
MISSING_COUNT=$(comm -23 /tmp/acked_seqs.txt /tmp/db_seqs.txt | wc -l)
ERR_COUNT=$( [ -f /tmp/errors.log ] && wc -l < /tmp/errors.log || echo 0 )

echo "--- RESULTS ---"
echo "Initial primary:       $INITIAL_PRIMARY"
echo "New primary:           $NEW_PRIMARY"
echo "Switchover duration:   ${SWITCHOVER_SEC}s"
echo "ACKed writes (client): $ACKED_TOTAL"
echo "Rows on new primary:   $DB_TOTAL"
echo "Missing ACKed writes:  $MISSING_COUNT"
echo "Failed attempts (win): $ERR_COUNT"

echo "--- ROWS BY SERVER IP ON NEW PRIMARY ---"
mise exec -- kubectl exec "$NEW_PRIMARY" -- psql -U postgres -d app -c "
  SELECT host(server_addr) AS server_ip, count(*) AS rows, min(seq) AS min_seq, max(seq) AS max_seq
  FROM switchover_test
  GROUP BY server_addr
  ORDER BY min_seq;
"

if [ "$MISSING_COUNT" -ne 0 ]; then
  echo "FAIL: Missing ACKed sequences:"
  comm -23 /tmp/acked_seqs.txt /tmp/db_seqs.txt
  exit 1
fi

echo "PASS: Zero committed data loss confirmed!"
