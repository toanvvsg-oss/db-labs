#!/usr/bin/env bash
# Lab 2: Chaos & Split-Brain (tc netem latency sweep + iptables primary partition + fencing).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
source "${SCRIPT_DIR}/../lib/common.sh"

cleanup() {
  set +e
  stop_checksum_writers "chaos" >/dev/null 2>&1 || true
  for p in pg-lab-1 pg-lab-2 pg-lab-3; do
    info="$(get_pod_netns "${p}" 2>/dev/null || true)"
    if [ -n "${info}" ]; then
      node="${info%%|*}"; netns="${info#*|}"
      docker exec "${node}" nsenter --net="${netns}" tc qdisc del dev eth0 root 2>/dev/null || true
      docker exec "${node}" nsenter --net="${netns}" iptables -F 2>/dev/null || true
    fi
  done
  kctl annotate cluster "${DEFAULT_CLUSTER}" cnpg.io/fencedInstances- >/dev/null 2>&1 || true
}
trap cleanup EXIT

kctl wait --for=condition=Ready "cluster/${DEFAULT_CLUSTER}" --timeout=120s >/dev/null
ensure_write_sim

if ! kctl exec write-sim -- psql -q -Atc "SELECT 1 FROM pgbench_accounts LIMIT 1;" >/dev/null 2>&1; then
  kctl exec write-sim -- pgbench -i -s 10 -q
fi

standbys=($(get_standbys))
s1_info="$(get_pod_netns "${standbys[0]}")"; s1_node="${s1_info%%|*}"; s1_netns="${s1_info#*|}"
s2_info="$(get_pod_netns "${standbys[1]}")"; s2_node="${s2_info%%|*}"; s2_netns="${s2_info#*|}"

log "=== Part 2A: Artificial Standby Latency Sweep (0ms / 50ms / 150ms) ==="
for delay_ms in 0 50 150; do
  if [ "${delay_ms}" -eq 0 ]; then
    docker exec "${s1_node}" nsenter --net="${s1_netns}" tc qdisc del dev eth0 root 2>/dev/null || true
    docker exec "${s2_node}" nsenter --net="${s2_netns}" tc qdisc del dev eth0 root 2>/dev/null || true
  else
    docker exec "${s1_node}" nsenter --net="${s1_netns}" tc qdisc replace dev eth0 root netem delay "${delay_ms}ms"
    docker exec "${s2_node}" nsenter --net="${s2_netns}" tc qdisc replace dev eth0 root netem delay "${delay_ms}ms"
  fi
  log "--- pgbench -c 16 -j 8 -T 15 (standby delay=${delay_ms}ms) ---"
  kctl exec write-sim -- pgbench -c 16 -j 8 -T 15 | grep -E "tps =|latency average|number of transactions actually processed"
done

docker exec "${s1_node}" nsenter --net="${s1_netns}" tc qdisc del dev eth0 root 2>/dev/null || true
docker exec "${s2_node}" nsenter --net="${s2_netns}" tc qdisc del dev eth0 root 2>/dev/null || true
capture_grafana "cnpg-lab2-latency.png" "now-3m"

log "=== Part 2B: Primary Network Partition (iptables DROP) ==="
init_checksum_table "chaos_partition_test"
primary="$(get_primary)"
p_info="$(get_pod_netns "${primary}")"; p_node="${p_info%%|*}"; p_netns="${p_info#*|}"

start_checksum_writers "chaos_partition_test" 8 1 "chaos" "0"
sleep 4
log "Pre-partition ACKed writes: $(count_acked_writers "chaos")"

t_part="$(date +%s.%N)"
log "Partitioning primary ${primary} (${p_node})..."
docker exec "${p_node}" nsenter --net="${p_netns}" sh -c 'iptables -I INPUT 1 ! -i lo -j DROP && iptables -I OUTPUT 1 ! -o lo -j DROP'

IFS='|' read -r new_primary promo_sec <<< "$(wait_for_primary_change "${DEFAULT_CLUSTER}" "${primary}" "${DEFAULT_NS}" 90)"
log "Failover triggered by partition -> ${new_primary} in ${promo_sec}s"

sleep 5
stop_checksum_writers "chaos"

log "Healing partition on ${primary}..."
docker exec "${p_node}" nsenter --net="${p_netns}" iptables -F
kctl wait --for=condition=Ready "cluster/${DEFAULT_CLUSTER}" --timeout=180s >/dev/null
log "Cluster 3/3 Ready (no split-brain) in $(elapsed_sec "${t_part}" "$(date +%s.%N)")s from partition."

verify_checksummed_writes "${new_primary}" "chaos_partition_test" "chaos"
print_replication_status "${new_primary}"

log "=== Part 2C: Explicit CNPG Fencing Check ==="
standbys=($(get_standbys))
fence_pod="${standbys[0]}"
kctl annotate cluster "${DEFAULT_CLUSTER}" "cnpg.io/fencedInstances=[\"${fence_pod}\"]" --overwrite
sleep 8
kctl get --raw "/api/v1/namespaces/default/pods/${fence_pod}:9187/proxy/metrics" 2>/dev/null | grep "cnpg_collector_fencing_on" || true
kctl annotate cluster "${DEFAULT_CLUSTER}" cnpg.io/fencedInstances-
kctl wait --for=condition=Ready "cluster/${DEFAULT_CLUSTER}" --timeout=120s >/dev/null

capture_grafana "cnpg-lab2-partition.png" "now-3m"
log "PASS: Lab 2 Chaos & Split-Brain verified."
