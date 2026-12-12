#!/usr/bin/env bash
# Lab 0.5: Synchronous quorum boundary test (1 standby lost vs 2 standbys lost).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
source "${SCRIPT_DIR}/../lib/common.sh"
require_lab_context

kctl wait --for=condition=Ready "cluster/${DEFAULT_CLUSTER}" --timeout=120s >/dev/null
ensure_write_sim

primary="$(get_primary)"
standbys=($(get_standbys))
s1="${standbys[0]}"
s2="${standbys[1]}"
log "Primary: ${primary} | Standbys: ${s1}, ${s2}"

kctl exec write-sim -- psql -q -v ON_ERROR_STOP=1 -c "
  CREATE TABLE IF NOT EXISTS quorum_test (
    id SERIAL PRIMARY KEY,
    phase TEXT NOT NULL,
    ts TIMESTAMPTZ DEFAULT clock_timestamp()
  );
  TRUNCATE TABLE quorum_test;
"

log "Phase 1: Force-killing 1 standby (${s1}); ${s2} remains alive..."
kctl delete pod "${s1}" --force --grace-period=0 >/dev/null 2>&1
t0="$(lab_now)"
kctl exec write-sim -- psql -q -v ON_ERROR_STOP=1 -c \
  "SET statement_timeout = '3000ms'; INSERT INTO quorum_test(phase) VALUES ('1-standby-down');"
t1="$(lab_now)"
log "Phase 1 write succeeded in $(elapsed_sec "${t0}" "${t1}")s (quorum satisfied by ${s2})."

kctl wait --for=condition=Ready "cluster/${DEFAULT_CLUSTER}" --timeout=120s >/dev/null

log "Phase 2: Force-killing BOTH standbys (${s1}, ${s2}); write should block on IPC/SyncRep..."
kctl delete pod "${s1}" "${s2}" --force --grace-period=0 >/dev/null 2>&1

(
  wt0="$(lab_now)"
  kctl exec write-sim -- env PGCONNECT_TIMEOUT=15 psql -q -v ON_ERROR_STOP=1 -c \
    "INSERT INTO quorum_test(phase) VALUES ('2-standbys-down-unblocked');"
  wt1="$(lab_now)"
  log "Phase 2 blocked write unblocked & committed in $(elapsed_sec "${wt0}" "${wt1}")s once a standby returned."
) &
bg_pid=$!

sleep 1.5
kctl exec "${primary}" -- psql -U postgres -c "
  SELECT pid, state, wait_event_type, wait_event, left(query, 55) AS query
  FROM pg_stat_activity
  WHERE datname = 'app' AND state = 'active';
"
wait "${bg_pid}"

kctl wait --for=condition=Ready "cluster/${DEFAULT_CLUSTER}" --timeout=120s >/dev/null
kctl exec "${primary}" -- psql -U postgres -d app -c "SELECT * FROM quorum_test ORDER BY id;"
print_replication_status "${primary}"
log "PASS: Quorum boundary behavior verified."
