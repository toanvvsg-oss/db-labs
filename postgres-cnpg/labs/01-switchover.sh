#!/usr/bin/env bash
# Lab 0.1: Planned switchover with continuous checksummed writer (zero data loss).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
source "${SCRIPT_DIR}/../lib/common.sh"

trap 'stop_checksum_writers "sw" >/dev/null 2>&1 || true' EXIT

kctl wait --for=condition=Ready "cluster/${DEFAULT_CLUSTER}" --timeout=120s >/dev/null
ensure_write_sim
init_checksum_table "switchover_test"

initial_primary="$(get_primary)"
standbys=($(get_standbys))
target_primary="${standbys[0]}"
log "Planned switchover: ${initial_primary} -> ${target_primary}"

start_checksum_writers "switchover_test" 1 1 "sw" "0.15"
sleep 4
log "Pre-switchover ACKed writes: $(count_acked_writers "sw")"

t_start="$(date +%s.%N)"
kctl patch cluster "${DEFAULT_CLUSTER}" --subresource=status --type=merge \
  -p "{\"status\":{\"targetPrimary\":\"${target_primary}\"}}"

IFS='|' read -r new_primary switchover_sec <<< "$(wait_for_primary_change "${DEFAULT_CLUSTER}" "${initial_primary}")"
kctl wait --for=condition=Ready "cluster/${DEFAULT_CLUSTER}" --timeout=120s >/dev/null
log "Switched to ${new_primary} in ${switchover_sec}s; continuing writes on new primary..."

sleep 6
stop_checksum_writers "sw"
verify_checksummed_writes "${new_primary}" "switchover_test" "sw"
print_replication_status "${new_primary}"
log "PASS: Planned switchover verified with zero committed data loss."
