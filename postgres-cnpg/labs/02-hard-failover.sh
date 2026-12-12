#!/usr/bin/env bash
# Lab 0.2: Hard failover (primary SIGKILL) under 8 concurrent checksummed writers.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
source "${SCRIPT_DIR}/../lib/common.sh"
require_lab_context

WORKERS="${WORKERS:-8}"
kctl wait --for=condition=Ready "cluster/${DEFAULT_CLUSTER}" --timeout=120s >/dev/null
ensure_write_sim
init_checksum_table "hard_failover_test"

initial_primary="$(get_primary)"
log "Starting ${WORKERS} concurrent checksummed writers against primary ${initial_primary}..."
start_checksum_writers "hard_failover_test" "${WORKERS}" 1 "hard" "0"
trap 'stop_checksum_writers "hard" >/dev/null 2>&1 || true' EXIT
sleep 5
pre_acked="$(count_acked_writers "hard")"
require_positive_count "${pre_acked}" "failover before fault"
log "Pre-kill ACKed writes: ${pre_acked}"

log "Force-killing primary pod ${initial_primary} (--force --grace-period=0)..."
t_kill="$(lab_now)"
kctl delete pod "${initial_primary}" --force --grace-period=0

change="$(wait_for_primary_change "${DEFAULT_CLUSTER}" "${initial_primary}" "${DEFAULT_NS}" 120 "${t_kill}")" ||
  die "Primary change failed."
IFS='|' read -r new_primary primary_change_sec <<< "${change}"
log "CNPG reported primary ${new_primary} after ${primary_change_sec}s."
client_sec="$(wait_for_writer_ack "hard" "${new_primary}" "${t_kill}")"
log "Observed a workload write ACK from ${new_primary} by ${client_sec}s."

sleep 5

stop_checksum_writers "hard"
trap - EXIT
verify_checksummed_writes "${new_primary}" "hard_failover_test" "hard"

kctl wait --for=condition=Ready "cluster/${DEFAULT_CLUSTER}" --timeout=180s >/dev/null
t_heal="$(lab_now)"
log "Cluster 3/3 Ready in $(elapsed_sec "${t_kill}" "${t_heal}")s from kill."
print_replication_status "${new_primary}"
log "PASS: Hard failover verified with all recorded client ACKs preserved."
