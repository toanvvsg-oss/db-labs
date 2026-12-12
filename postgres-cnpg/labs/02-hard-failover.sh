#!/usr/bin/env bash
# Lab 0.2: Hard failover (primary SIGKILL) under 8 concurrent checksummed writers.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
source "${SCRIPT_DIR}/../lib/common.sh"

WORKERS="${WORKERS:-8}"
trap 'stop_checksum_writers "hard" >/dev/null 2>&1 || true' EXIT

kctl wait --for=condition=Ready "cluster/${DEFAULT_CLUSTER}" --timeout=120s >/dev/null
ensure_write_sim
init_checksum_table "hard_failover_test"

initial_primary="$(get_primary)"
log "Starting ${WORKERS} concurrent checksummed writers against primary ${initial_primary}..."
start_checksum_writers "hard_failover_test" "${WORKERS}" 1 "hard" "0"
sleep 5
log "Pre-kill ACKed writes: $(count_acked_writers "hard")"

log "Force-killing primary pod ${initial_primary} (--force --grace-period=0)..."
t_kill="$(date +%s.%N)"
kctl delete pod "${initial_primary}" --force --grace-period=0

IFS='|' read -r new_primary promo_sec <<< "$(wait_for_primary_change "${DEFAULT_CLUSTER}" "${initial_primary}")"
log "Promoted ${new_primary} in ${promo_sec}s; continuing writes for 5s..."
sleep 5

stop_checksum_writers "hard"
verify_checksummed_writes "${new_primary}" "hard_failover_test" "hard"

kctl wait --for=condition=Ready "cluster/${DEFAULT_CLUSTER}" --timeout=180s >/dev/null
t_heal="$(date +%s.%N)"
log "Cluster 3/3 Ready in $(elapsed_sec "${t_kill}" "${t_heal}")s from kill."
print_replication_status "${new_primary}"
log "PASS: Hard failover verified with zero committed data loss."
