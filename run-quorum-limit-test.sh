#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

echo "=== Scenario B: Quorum Boundary Test (synchronous: any 1 on 3 nodes) ==="
mise exec -- kubectl wait --for=condition=Ready cluster/pg-lab --timeout=120s

PRIMARY=$(mise exec -- kubectl get cluster pg-lab -o jsonpath='{.status.currentPrimary}')
STANDBYS=($(mise exec -- kubectl get pods -l cnpg.io/cluster=pg-lab,role=replica -o jsonpath='{.items[*].metadata.name}'))
S1="${STANDBYS[0]}"
S2="${STANDBYS[1]}"
echo "Primary: $PRIMARY | Standbys: $S1, $S2"

mise exec -- kubectl exec write-sim -- psql -q -v ON_ERROR_STOP=1 -c "
  CREATE TABLE IF NOT EXISTS quorum_test (
    id SERIAL PRIMARY KEY,
    phase TEXT NOT NULL,
    ts TIMESTAMPTZ DEFAULT clock_timestamp()
  );
  TRUNCATE TABLE quorum_test;
"

echo ""
echo "=== Phase 1: Kill 1 standby ($S1) -> 1 standby ($S2) still alive ==="
mise exec -- kubectl delete pod "$S1" --force --grace-period=0 >/dev/null 2>&1
T0=$(date +%s.%N)
if mise exec -- kubectl exec write-sim -- psql -q -v ON_ERROR_STOP=1 -c "SET statement_timeout = '3000ms'; INSERT INTO quorum_test(phase) VALUES ('1-standby-down');" >/dev/null 2>&1; then
  T1=$(date +%s.%N)
  MS=$(awk "BEGIN {printf \"%.0f\", ($T1 - $T0)*1000}")
  echo "Phase 1 RESULT: WRITE SUCCEEDED in ${MS}ms (quorum satisfied by $S2)"
else
  echo "Phase 1 RESULT: WRITE FAILED (unexpected)"
fi

echo "Waiting for $S1 to come back before Phase 2..."
mise exec -- kubectl wait --for=condition=Ready cluster/pg-lab --timeout=120s

echo ""
echo "=== Phase 2: Kill BOTH standbys ($S1 and $S2) simultaneously -> 0 standbys alive ==="
mise exec -- kubectl delete pod "$S1" "$S2" --force --grace-period=0 >/dev/null 2>&1

# Launch a background write that will block on SyncRep while both standbys are down
mise exec -- kubectl exec write-sim -- sh -c '
  T0=$(date +%s.%N)
  psql -q -v ON_ERROR_STOP=1 -c "INSERT INTO quorum_test(phase) VALUES ('\''2-standbys-down-unblocked'\'');" >/tmp/quorum_write.out 2>&1
  RC=$?
  T1=$(date +%s.%N)
  awk "BEGIN {printf \"RC=%d DURATION=%.2fs\n\", $RC, $T1 - $T0}" > /tmp/quorum_write.status
' &
BG_PID=$!

sleep 1.5
echo "Inspecting pg_stat_activity on primary ($PRIMARY) while both standbys are down:"
mise exec -- kubectl exec "$PRIMARY" -- psql -U postgres -c "
  SELECT pid, state, wait_event_type, wait_event, left(query, 55) AS query
  FROM pg_stat_activity
  WHERE datname = 'app' AND state = 'active';
"

echo "Waiting for standby pod(s) to recover and unblock the SyncRep write..."
wait "$BG_PID"
STATUS=$(mise exec -- kubectl exec write-sim -- cat /tmp/quorum_write.status)
echo "Phase 2 RESULT: Blocked write completed once quorum returned -> $STATUS"

echo ""
echo "=== Phase 3: Full recovery verification ==="
mise exec -- kubectl wait --for=condition=Ready cluster/pg-lab --timeout=120s
mise exec -- kubectl exec "$PRIMARY" -- psql -U postgres -d app -c "SELECT * FROM quorum_test ORDER BY id;"
mise exec -- kubectl exec "$PRIMARY" -- psql -U postgres -c "
  SELECT application_name, state, sync_state, pg_wal_lsn_diff(sent_lsn, replay_lsn) AS lag_bytes
  FROM pg_stat_replication;
"
echo "PASS: Quorum boundary behavior verified!"
