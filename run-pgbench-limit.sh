#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

echo "=== Scenario A1: pgbench Write Throughput & Latency Ceiling (Sync Replication: any 1) ==="
mise exec -- kubectl wait --for=condition=Ready cluster/pg-lab --timeout=120s
mise exec -- kubectl wait --for=condition=Ready pod/write-sim --timeout=60s

echo "Initializing pgbench schema (scale=10, ~1,000,000 accounts)..."
mise exec -- kubectl exec write-sim -- pgbench -i -s 10 -q

for CLIENTS in 8 16 32 64; do
  echo ""
  echo "--- pgbench: clients=$CLIENTS, threads=8, duration=10s (TPC-B write-heavy) ---"
  mise exec -- kubectl exec write-sim -- pgbench -c "$CLIENTS" -j 8 -T 10 | grep -E "tps =|latency average|number of transactions actually processed|number of failed transactions"
done

echo ""
echo "=== Checking replication lag & WAL size after pgbench ==="
PRIMARY=$(mise exec -- kubectl get cluster pg-lab -o jsonpath='{.status.currentPrimary}')
mise exec -- kubectl exec "$PRIMARY" -- psql -U postgres -c "
  SELECT application_name, state, sync_state,
         pg_wal_lsn_diff(sent_lsn, replay_lsn) AS replay_lag_bytes
  FROM pg_stat_replication;
"
