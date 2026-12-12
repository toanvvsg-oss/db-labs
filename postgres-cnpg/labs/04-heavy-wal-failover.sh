#!/usr/bin/env bash
# Lab 0.4: Heavy WAL storm (pgbench 24c + 16x 4KB writers) + primary SIGKILL failover.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
source "${SCRIPT_DIR}/../lib/common.sh"
require_lab_context

kctl wait --for=condition=Ready "cluster/${DEFAULT_CLUSTER}" --timeout=120s >/dev/null
ensure_write_sim

if ! kctl exec write-sim -- psql -q -Atc "SELECT 1 FROM pgbench_accounts LIMIT 1;" >/dev/null 2>&1; then
  kctl exec write-sim -- pgbench -i -s 10 -q
fi

init_checksum_table "heavy_wal_test"
initial_primary="$(get_primary)"
start_lsn="$(kctl exec "${initial_primary}" -- psql -q -U postgres -Atc "SELECT pg_current_wal_lsn();")"
log "Initial primary: ${initial_primary} (Start LSN: ${start_lsn})"

# Start 24-client pgbench background storm + 16x 4KB checksummed writers (repeat=128 * 32B = 4KB).
cleanup() {
  stop_checksum_writers "wal" >/dev/null 2>&1 || true
  kctl exec write-sim -- sh -c '[ -f /tmp/pgbench_storm.pid ] && kill "$(cat /tmp/pgbench_storm.pid)" 2>/dev/null || true' >/dev/null 2>&1 || true
}
trap cleanup EXIT

kctl exec write-sim -- sh -c 'nohup pgbench -c 24 -j 8 -T 20 >/tmp/pgbench_storm.out 2>&1 & echo $! > /tmp/pgbench_storm.pid'
start_checksum_writers "heavy_wal_test" 16 128 "wal" "0"

sleep 6
pre_acked="$(count_acked_writers "wal")"
require_positive_count "${pre_acked}" "heavy WAL failover before fault"
log "Pre-kill 4KB ACKed writes: ${pre_acked}"

t_kill="$(lab_now)"
log "Force-killing primary ${initial_primary} mid-WAL-storm..."
kctl delete pod "${initial_primary}" --force --grace-period=0

change="$(wait_for_primary_change "${DEFAULT_CLUSTER}" "${initial_primary}" "${DEFAULT_NS}" 180 "${t_kill}")" ||
  die "Primary change failed."
IFS='|' read -r new_primary primary_change_sec <<< "${change}"
log "CNPG reported primary ${new_primary} after ${primary_change_sec}s."
client_sec="$(wait_for_writer_ack "wal" "${new_primary}" "${t_kill}")"
log "Observed a workload write ACK from ${new_primary} by ${client_sec}s."

sleep 5

stop_checksum_writers "wal"
kctl exec write-sim -- sh -c '[ -f /tmp/pgbench_storm.pid ] && kill "$(cat /tmp/pgbench_storm.pid)" 2>/dev/null || true'

end_lsn="$(kctl exec "${new_primary}" -- psql -q -U postgres -Atc "SELECT pg_current_wal_lsn();")"
wal_mb="$(kctl exec "${new_primary}" -- psql -q -U postgres -Atc "SELECT round(pg_wal_lsn_diff('${end_lsn}', '${start_lsn}') / 1048576.0, 2);")"
log "WAL generated across storm: ${wal_mb} MB (${start_lsn} -> ${end_lsn})"

verify_checksummed_writes "${new_primary}" "heavy_wal_test" "wal"
kctl wait --for=condition=Ready "cluster/${DEFAULT_CLUSTER}" --timeout=180s >/dev/null
t_heal="$(lab_now)"
log "Cluster 3/3 Ready in $(elapsed_sec "${t_kill}" "${t_heal}")s from kill."
log "PASS: Heavy WAL storm failover verified with all recorded client ACKs preserved."
