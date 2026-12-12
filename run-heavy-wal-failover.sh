#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

WORKERS=16
PRE_KILL_SEC=6
POST_FAILOVER_SEC=5

echo "=== Scenario A2: Heavy WAL Storm (pgbench 24c + 16x 4KB checksummed writers) + Hard Failover ==="
mise exec -- kubectl wait --for=condition=Ready cluster/pg-lab --timeout=120s
mise exec -- kubectl wait --for=condition=Ready pod/write-sim --timeout=60s

INITIAL_PRIMARY=$(mise exec -- kubectl get cluster pg-lab -o jsonpath='{.status.currentPrimary}')
INITIAL_PRIMARY_IP=$(mise exec -- kubectl get pod "$INITIAL_PRIMARY" -o jsonpath='{.status.podIP}')
START_LSN=$(mise exec -- kubectl exec "$INITIAL_PRIMARY" -- psql -q -U postgres -Atc "SELECT pg_current_wal_lsn();")
echo "Initial primary: $INITIAL_PRIMARY ($INITIAL_PRIMARY_IP), Start LSN: $START_LSN"

echo "Initializing heavy_wal_test table..."
mise exec -- kubectl exec write-sim -- psql -v ON_ERROR_STOP=1 -c "
  CREATE TABLE IF NOT EXISTS heavy_wal_test (
    worker_id INT NOT NULL,
    seq INT NOT NULL,
    payload TEXT NOT NULL,
    payload_md5 TEXT NOT NULL,
    server_addr INET DEFAULT inet_server_addr(),
    committed_at TIMESTAMPTZ DEFAULT clock_timestamp(),
    PRIMARY KEY (worker_id, seq)
  );
  TRUNCATE TABLE heavy_wal_test;
"

echo "Starting background pgbench storm (24 clients) + $WORKERS 4KB checksummed writers..."
mise exec -- kubectl exec -i write-sim -- sh -s "$WORKERS" <<'WORKER_EOF'
WORKERS="$1"
rm -f /tmp/wal_acked_*.log /tmp/wal_err_*.log /tmp/wal_stop /tmp/wal_pids /tmp/pgbench_storm.out

nohup pgbench -c 24 -j 8 -T 18 >/tmp/pgbench_storm.out 2>&1 &
echo $! > /tmp/pgbench_pid

cat <<'INNER' > /tmp/run_wal_worker.sh
#!/bin/sh
w="$1"
seq=1
while [ ! -f /tmp/wal_stop ]; do
  seed="w${w}-s${seq}-$(date +%s%N)"
  ts="$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)"
  if out="$(psql -q -v ON_ERROR_STOP=1 -Atc "WITH d AS (SELECT repeat(md5('$seed'), 128) AS p) INSERT INTO heavy_wal_test(worker_id, seq, payload, payload_md5) SELECT $w, $seq, p, md5(p) FROM d RETURNING worker_id, seq, payload_md5, host(server_addr);" 2>/dev/null)"; then
    if [ -n "$out" ]; then
      echo "$out|$ts" >> "/tmp/wal_acked_${w}.log"
    fi
  else
    echo "${w}|${seq}|$ts" >> "/tmp/wal_err_${w}.log"
  fi
  seq=$((seq + 1))
done
INNER
chmod +x /tmp/run_wal_worker.sh

for w in $(seq 1 "$WORKERS"); do
  nohup /tmp/run_wal_worker.sh "$w" >/tmp/wal_worker_${w}.out 2>&1 &
  echo $! >> /tmp/wal_pids
done
WORKER_EOF

sleep "$PRE_KILL_SEC"
PRE_ACKED=$(mise exec -- kubectl exec write-sim -- sh -c 'cat /tmp/wal_acked_*.log 2>/dev/null | wc -l')
echo "Pre-kill 4KB ACKed writes (while pgbench 24c also running): $PRE_ACKED"

echo "=== HARD KILLING primary pod: $INITIAL_PRIMARY (--force --grace-period=0) ==="
T_KILL=$(date +%s.%N)
mise exec -- kubectl delete pod "$INITIAL_PRIMARY" --force --grace-period=0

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

sleep "$POST_FAILOVER_SEC"

echo "Stopping all writers..."
mise exec -- kubectl exec write-sim -- sh -c '
  touch /tmp/wal_stop
  sleep 1
  if [ -f /tmp/wal_pids ]; then
    while read -r pid; do kill "$pid" 2>/dev/null || true; done < /tmp/wal_pids
  fi
  if [ -f /tmp/pgbench_pid ]; then
    kill "$(cat /tmp/pgbench_pid)" 2>/dev/null || true
  fi
'

echo "=== Verifying 4KB checksummed writes on new primary ($NEW_PRIMARY) ==="
mise exec -- kubectl exec write-sim -- sh -c 'cat /tmp/wal_acked_*.log 2>/dev/null | cut -d"|" -f1-3 | sort > /tmp/wal_acked_keys.txt'
mise exec -- kubectl exec write-sim -- sh -c 'cat /tmp/wal_err_*.log 2>/dev/null | wc -l' > /tmp/wal_err_count.txt
mise exec -- kubectl cp default/write-sim:/tmp/wal_acked_keys.txt /tmp/wal_acked_keys.txt

mise exec -- kubectl exec "$NEW_PRIMARY" -- psql -q -U postgres -d app -Atc "
  SELECT worker_id || '|' || seq || '|' || payload_md5 FROM heavy_wal_test;
" | sort > /tmp/wal_db_keys.txt

BAD_CHECKSUMS=$(mise exec -- kubectl exec "$NEW_PRIMARY" -- psql -q -U postgres -d app -Atc "
  SELECT count(*) FROM heavy_wal_test WHERE payload_md5 <> md5(payload);
")
END_LSN=$(mise exec -- kubectl exec "$NEW_PRIMARY" -- psql -q -U postgres -Atc "SELECT pg_current_wal_lsn();")
WAL_MB=$(mise exec -- kubectl exec "$NEW_PRIMARY" -- psql -q -U postgres -Atc "SELECT round(pg_wal_lsn_diff('$END_LSN', '$START_LSN') / 1048576.0, 2);")

ACKED_TOTAL=$(wc -l < /tmp/wal_acked_keys.txt)
DB_TOTAL=$(wc -l < /tmp/wal_db_keys.txt)
MISSING_COUNT=$(comm -23 /tmp/wal_acked_keys.txt /tmp/wal_db_keys.txt | wc -l)
IN_FLIGHT_COMMITTED=$(comm -13 /tmp/wal_acked_keys.txt /tmp/wal_db_keys.txt | wc -l)
ERR_COUNT=$(cat /tmp/wal_err_count.txt)

echo "--- HEAVY WAL FAILOVER RESULTS ---"
echo "Killed primary:          $INITIAL_PRIMARY ($INITIAL_PRIMARY_IP)"
echo "Promoted primary:        $NEW_PRIMARY ($NEW_PRIMARY_IP)"
echo "Failover promotion time: ${FAILOVER_SEC}s"
echo "WAL generated (LSN diff): ${WAL_MB} MB ($START_LSN -> $END_LSN)"
echo "4KB ACKed writes:        $ACKED_TOTAL"
echo "4KB Rows on new primary: $DB_TOTAL"
echo "Missing ACKed writes:    $MISSING_COUNT"
echo "In-flight committed:     $IN_FLIGHT_COMMITTED"
echo "Corrupted checksums:     $BAD_CHECKSUMS"
echo "Failed 4KB attempts:     $ERR_COUNT"

mise exec -- kubectl exec "$NEW_PRIMARY" -- psql -U postgres -d app -c "
  SELECT host(server_addr) AS server_ip, count(*) AS rows,
         pg_size_pretty(sum(octet_length(payload))) AS payload_bytes,
         min(committed_at) AS first_ts, max(committed_at) AS last_ts
  FROM heavy_wal_test
  GROUP BY server_addr
  ORDER BY first_ts;
"

echo "Waiting for full cluster recovery (3/3 Ready)..."
mise exec -- kubectl wait --for=condition=Ready cluster/pg-lab --timeout=180s
T_HEAL_END=$(date +%s.%N)
TOTAL_RECOVERY_SEC=$(awk "BEGIN {printf \"%.2f\", $T_HEAL_END - $T_KILL}")
echo "Cluster fully healthy (3/3 Ready) in ${TOTAL_RECOVERY_SEC}s from kill!"

if [ "$MISSING_COUNT" -ne 0 ] || [ "$BAD_CHECKSUMS" -ne 0 ]; then
  echo "FAIL: Data loss or corruption detected!"
  exit 1
fi
echo "PASS: Zero committed data loss under heavy WAL storm + hard failover!"
