#!/usr/bin/env bash
# Lab 0.1: Planned switchover with continuous checksummed writer (zero data loss).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
source "${SCRIPT_DIR}/../lib/common.sh"
require_lab_context

kctl wait --for=condition=Ready "cluster/${DEFAULT_CLUSTER}" --timeout=120s >/dev/null
ensure_write_sim
init_checksum_table "switchover_test"

initial_primary="$(get_primary)"
standbys=($(get_standbys))
target_primary="${standbys[0]:-}"
[ -n "${target_primary}" ] || die "Switchover needs a standby target."
log "Planned switchover: ${initial_primary} -> ${target_primary}"

start_checksum_writers "switchover_test" 1 1 "sw" "0.15"
trap 'stop_checksum_writers "sw" >/dev/null 2>&1 || true' EXIT
sleep 4
pre_acked="$(count_acked_writers "sw")"
require_positive_count "${pre_acked}" "switchover before fault"
log "Pre-switchover ACKed writes: ${pre_acked}"

t_start="$(lab_now)"
kctl patch cluster "${DEFAULT_CLUSTER}" --subresource=status --type=merge \
  -p "{\"status\":{\"targetPrimary\":\"${target_primary}\"}}"

change="$(wait_for_primary_change "${DEFAULT_CLUSTER}" "${initial_primary}" "${DEFAULT_NS}" 120 "${t_start}")" ||
  die "Primary change failed."
IFS='|' read -r new_primary primary_change_sec <<< "${change}"
[ "${new_primary}" = "${target_primary}" ] || die "Unexpected switchover primary: ${new_primary}."
log "CNPG reported primary ${new_primary} after ${primary_change_sec}s."
client_sec="$(wait_for_writer_ack "sw" "${new_primary}" "${t_start}")"
log "Observed a workload write ACK from ${new_primary} by ${client_sec}s."
kctl wait --for=condition=Ready "cluster/${DEFAULT_CLUSTER}" --timeout=120s >/dev/null

sleep 6
stop_checksum_writers "sw"
trap - EXIT
verify_checksummed_writes "${new_primary}" "switchover_test" "sw"
print_replication_status "${new_primary}"
log "PASS: Planned switchover verified with all recorded client ACKs preserved."
