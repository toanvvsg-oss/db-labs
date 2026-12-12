#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

WORKERS=8
PRE_KILL_SEC=5
POST_FAILOVER_SEC=5

echo "=== 1. Ensuring pg-lab is healthy and write-sim pod is ready ==="
mise exec -- kubectl wait --for=condition=Ready cluster/pg-lab --timeout=120s
if ! mise exec -- kubectl get pod write-sim >/dev/null 2>&1; then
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

INITIAL_PRIMARY=$(mise exec -- kubectl get cluster pg-lab -o jsonpath='{.status.currentPrimary}')
INITIAL_PRIMARY_IP=$(mise exec -- kubectl get pod "$INITIAL_PRIMARY" -o jsonpath='{.status.podIP}')
echo "Initial primary: $INITIAL_PRIMARY ($INITIAL_PRIMARY_IP)"

echo "=== 2. Initializing hard_failover_test table ==="
mise exec -- kubectl exec write-sim -- psql -v ON_ERROR_STOP=1 -c "
  CREATE TABLE IF NOT EXISTS hard_failover_test (
    worker_id INT NOT NULL,
    seq INT NOT NULL,
    payload TEXT NOT NULL,
    payload_md5 TEXT NOT NULL,
    server_addr INET DEFAULT inet_server_addr(),
    committed_at TIMESTAMPTZ DEFAULT clock_timestamp(),
    PRIMARY KEY (worker_id, seq)
  );
  TRUNCATE TABLE hard_failover_test;
"

echo "=== 3. Starting $WORKERS concurrent writers (tight loop, checksummed payloads) ==="
mise exec -- kubectl exec -i write-sim -- sh -s "$WORKERS" <<'WORKER_EOF'
WORKERS="$1"
rm -f /tmp/hard_acked_*.log /tmp/hard_err_*.log /tmp/hard_stop /tmp/hard_pids
cat <<'INNER' > /tmp/run_worker.sh
#!/bin/sh
w="$1"
seq=1
while [ ! -f /tmp/hard_stop ]; do
  payload="w${w}-s${seq}-$(date +%s%N)"
  ts="$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)"
  if out="$(psql -q -v ON_ERROR_STOP=1 -Atc "INSERT INTO hard_failover_test(worker_id, seq, payload, payload_md5) VALUES ($w, $seq, '$payload', md5('$payload')) RETURNING worker_id, seq, payload_md5, host(server_addr);" 2>/dev/null)"; then
    if [ -n "$out" ]; then
      echo "$out|$ts" >> "/tmp/hard_acked_${w}.log"
    fi
  else
    echo "${w}|${seq}|$ts" >> "/tmp/hard_err_${w}.log"
  fi
  seq=$((seq + 1))
done
INNER
chmod +x /tmp/run_worker.sh

for w in $(seq 1 "$WORKERS"); do
  nohup /tmp/run_worker.sh "$w" >/tmp/hard_worker_${w}.out 2>&1 &
  echo $! >> /tmp/hard_pids
done
WORKER_EOF

sleep "$PRE_KILL_SEC"
PRE_ACKED=$(mise exec -- kubectl exec write-sim -- sh -c 'cat /tmp/hard_acked_*.log 2>/dev/null | wc -l')
echo "Pre-kill ACKed writes across $WORKERS workers: $PRE_ACKED"

echo "=== 4. HARD KILLING primary pod: $INITIAL_PRIMARY (--force --grace-period=0) ==="
T_KILL=$(date +%s.%N)
mise exec -- kubectl delete pod "$INITIAL_PRIMARY" --force --grace-period=0

echo "Waiting for CNPG to detect failure and promote a new primary..."
NEW_PRIMARY="$INITIAL_PRIMARY"
for _ in $(seq 1 240); do
  CUR=$(mise exec -- kubectl get cluster pg-lab -o jsonpath='{.status.currentPrimary}')
  if [ -n "$CUR" ] && [ "$CUR" != "$INITIAL_PRIMARY" ]; then
    NEW_PRIMARY="$CUR"
    break
  fi
  sleep 0.5
done
T_PROMOTED=$(date +%s.%N)
FAILOVER_SEC=$(awk "BEGIN {printf \"%.2f\", $T_PROMOTED - $T_KILL}")
NEW_PRIMARY_IP=$(mise exec -- kubectl get pod "$NEW_PRIMARY" -o jsonpath='{.status.podIP}')
echo "New primary promoted: $NEW_PRIMARY ($NEW_PRIMARY_IP) in ${FAILOVER_SEC}s"

echo "=== 5. Continuing $WORKERS-worker write storm on new primary for ${POST_FAILOVER_SEC}s ==="
sleep "$POST_FAILOVER_SEC"

echo "=== 6. Stopping all $WORKERS writers ==="
mise exec -- kubectl exec write-sim -- sh -c '
  touch /tmp/hard_stop
  sleep 1
  if [ -f /tmp/hard_pids ]; then
    while read -r pid; do
      kill "$pid" 2>/dev/null || true
    done < /tmp/hard_pids
  fi
'

echo "=== 7. Verifying data integrity & checksums on new primary ($NEW_PRIMARY) ==="
mise exec -- kubectl exec write-sim -- sh -c 'cat /tmp/hard_acked_*.log 2>/dev/null | cut -d"|" -f1-3 | sort > /tmp/hard_acked_keys.txt'
mise exec -- kubectl exec write-sim -- sh -c 'cat /tmp/hard_err_*.log 2>/dev/null | wc -l' > /tmp/hard_err_count.txt
mise exec -- kubectl cp default/write-sim:/tmp/hard_acked_keys.txt /tmp/hard_acked_keys.txt

mise exec -- kubectl exec "$NEW_PRIMARY" -- psql -q -U postgres -d app -Atc "
  SELECT worker_id || '|' || seq || '|' || payload_md5 FROM hard_failover_test;
" | sort > /tmp/hard_db_keys.txt

BAD_CHECKSUMS=$(mise exec -- kubectl exec "$NEW_PRIMARY" -- psql -q -U postgres -d app -Atc "
  SELECT count(*) FROM hard_failover_test WHERE payload_md5 <> md5(payload);
")

ACKED_TOTAL=$(wc -l < /tmp/hard_acked_keys.txt)
DB_TOTAL=$(wc -l < /tmp/hard_db_keys.txt)
MISSING_COUNT=$(comm -23 /tmp/hard_acked_keys.txt /tmp/hard_db_keys.txt | wc -l)
IN_FLIGHT_COMMITTED=$(comm -13 /tmp/hard_acked_keys.txt /tmp/hard_db_keys.txt | wc -l)
ERR_COUNT=$(cat /tmp/hard_err_count.txt)

echo "--- HARD FAILOVER RESULTS ---"
echo "Killed primary:          $INITIAL_PRIMARY ($INITIAL_PRIMARY_IP)"
echo "Promoted primary:        $NEW_PRIMARY ($NEW_PRIMARY_IP)"
echo "Failover promotion time: ${FAILOVER_SEC}s"
echo "Concurrent workers:      $WORKERS"
echo "ACKed writes (client):   $ACKED_TOTAL"
echo "Rows on new primary:     $DB_TOTAL"
echo "Missing ACKed writes:    $MISSING_COUNT"
echo "In-flight committed:     $IN_FLIGHT_COMMITTED (un-ACKed to client, safely persisted)"
echo "Corrupted checksums:     $BAD_CHECKSUMS"
echo "Failed attempts (win):   $ERR_COUNT"

echo "--- ROWS BY SERVER IP ON NEW PRIMARY ---"
mise exec -- kubectl exec "$NEW_PRIMARY" -- psql -U postgres -d app -c "
  SELECT host(server_addr) AS server_ip, count(*) AS rows, min(committed_at) AS first_ts, max(committed_at) AS last_ts
  FROM hard_failover_test
  GROUP BY server_addr
  ORDER BY first_ts;
"

echo "=== 8. Waiting for full cluster self-healing (3/3 Ready) ==="
T_HEAL_START=$(date +%s.%N)
mise exec -- kubectl wait --for=condition=Ready cluster/pg-lab --timeout=180s
T_HEAL_END=$(date +%s.%N)
TOTAL_RECOVERY_SEC=$(awk "BEGIN {printf \"%.2f\", $T_HEAL_END - $T_KILL}")
echo "Cluster fully healthy (3/3 Ready) in ${TOTAL_RECOVERY_SEC}s from kill!"

mise exec -- kubectl get cluster pg-lab -o wide
mise exec -- kubectl get pods -l cnpg.io/cluster=pg-lab -o wide
mise exec -- kubectl exec "$NEW_PRIMARY" -- psql -U postgres -c "
  SELECT application_name, client_addr, state, sync_state, sent_lsn, replay_lsn
  FROM pg_stat_replication;
"

if [ "$MISSING_COUNT" -ne 0 ] || [ "$BAD_CHECKSUMS" -ne 0 ]; then
  echo "FAIL: Data loss or corruption detected!"
  exit 1
fi

echo "PASS: Zero committed data loss & zero corruption confirmed under HARD FAILOVER!"
