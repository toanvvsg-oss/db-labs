#!/usr/bin/env bash
# Lab 2: Standby latency, primary partition, and explicit fencing evidence.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
source "${SCRIPT_DIR}/../lib/common.sh"
require_lab_context

run_tag="db-labs-cnpg-$$"
qdisc_handle="$(printf '%x:' "$((1 + $$ % 65534))")"
qdisc1=0 qdisc2=0 input_rule=0 output_rule=0 writers_started=0
fence_value=""

clear_fence() {
  [ -n "${fence_value}" ] || return 0
  local state version value
  state="$(kctl get cluster "${DEFAULT_CLUSTER}" \
    -o 'jsonpath={.metadata.resourceVersion}{"|"}{.metadata.annotations.cnpg\.io/fencedInstances}')" || return 1
  version="${state%%|*}"
  value="${state#*|}"
  [ -n "${version}" ] && [ "${value}" = "${fence_value}" ] || return 1
  kctl annotate cluster "${DEFAULT_CLUSTER}" cnpg.io/fencedInstances- --resource-version="${version}" || return 1
  fence_value=""
}

remove_partition() {
  local status=0
  if [ "${input_rule}" -eq 1 ]; then
    if docker exec "${p_node}" nsenter --net="${p_netns}" \
      iptables -D INPUT ! -i lo -m comment --comment "${run_tag}" -j DROP; then
      input_rule=0
    else
      status=1
    fi
  fi
  if [ "${output_rule}" -eq 1 ]; then
    if docker exec "${p_node}" nsenter --net="${p_netns}" \
      iptables -D OUTPUT ! -o lo -m comment --comment "${run_tag}" -j DROP; then
      output_rule=0
    else
      status=1
    fi
  fi
  return "${status}"
}

remove_netem() {
  local status=0
  if [ "${qdisc1}" -eq 1 ]; then
    if docker exec "${s1_node}" nsenter --net="${s1_netns}" tc qdisc del dev eth0 root handle "${qdisc_handle}"; then
      qdisc1=0
    else
      status=1
    fi
  fi
  if [ "${qdisc2}" -eq 1 ]; then
    if docker exec "${s2_node}" nsenter --net="${s2_netns}" tc qdisc del dev eth0 root handle "${qdisc_handle}"; then
      qdisc2=0
    else
      status=1
    fi
  fi
  return "${status}"
}

cleanup() {
  if [ "${writers_started}" -eq 1 ]; then
    stop_checksum_writers "chaos" >/dev/null 2>&1 || true
  fi
  remove_netem >/dev/null 2>&1 || true
  remove_partition >/dev/null 2>&1 || true
  clear_fence >/dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

kctl wait --for=condition=Ready "cluster/${DEFAULT_CLUSTER}" --timeout=120s >/dev/null
ensure_write_sim

if ! kctl exec write-sim -- psql -q -Atc "SELECT 1 FROM pgbench_accounts LIMIT 1;" >/dev/null 2>&1; then
  kctl exec write-sim -- pgbench -i -s 10 -q
fi

standbys=($(get_standbys))
[ "${#standbys[@]}" -ge 2 ] || die "The latency sweep needs two standby pods."
s1_info="$(get_pod_netns "${standbys[0]}")"; s1_node="${s1_info%%|*}"; s1_netns="${s1_info#*|}"
s2_info="$(get_pod_netns "${standbys[1]}")"; s2_node="${s2_info%%|*}"; s2_netns="${s2_info#*|}"

log "=== Part 2A: Artificial Standby Latency Sweep (0ms / 50ms / 150ms) ==="
for delay_ms in 0 50 150; do
  if [ "${delay_ms}" -eq 50 ]; then
    docker exec "${s1_node}" nsenter --net="${s1_netns}" tc qdisc add dev eth0 root handle "${qdisc_handle}" netem delay 50ms
    qdisc1=1
    docker exec "${s2_node}" nsenter --net="${s2_netns}" tc qdisc add dev eth0 root handle "${qdisc_handle}" netem delay 50ms
    qdisc2=1
  elif [ "${delay_ms}" -eq 150 ]; then
    docker exec "${s1_node}" nsenter --net="${s1_netns}" tc qdisc change dev eth0 root handle "${qdisc_handle}" netem delay 150ms
    docker exec "${s2_node}" nsenter --net="${s2_netns}" tc qdisc change dev eth0 root handle "${qdisc_handle}" netem delay 150ms
  fi
  log "--- pgbench -c 16 -j 8 -T 15 (standby delay=${delay_ms}ms) ---"
  kctl exec write-sim -- pgbench -c 16 -j 8 -T 15 | grep -E "tps =|latency average|number of transactions actually processed"
done

remove_netem
capture_grafana "cnpg-lab2-latency.png" "now-3m"

log "=== Part 2B: Primary Network Partition (iptables DROP) ==="
init_checksum_table "chaos_partition_test"
primary="$(get_primary)"
p_info="$(get_pod_netns "${primary}")"; p_node="${p_info%%|*}"; p_netns="${p_info#*|}"

start_checksum_writers "chaos_partition_test" 8 1 "chaos" "0"
writers_started=1
sleep 4
pre_acked="$(count_acked_writers "chaos")"
require_positive_count "${pre_acked}" "chaos before partition"
log "Pre-partition ACKed writes: ${pre_acked}"

t_part="$(lab_now)"
log "Partitioning primary ${primary} (${p_node})..."
docker exec "${p_node}" nsenter --net="${p_netns}" \
  iptables -I INPUT 1 ! -i lo -m comment --comment "${run_tag}" -j DROP
input_rule=1
docker exec "${p_node}" nsenter --net="${p_netns}" \
  iptables -I OUTPUT 1 ! -o lo -m comment --comment "${run_tag}" -j DROP
output_rule=1

change="$(wait_for_primary_change "${DEFAULT_CLUSTER}" "${primary}" "${DEFAULT_NS}" 90 "${t_part}")" ||
  die "No primary change after partition."
IFS='|' read -r new_primary primary_change_sec <<< "${change}"
log "CNPG reported primary ${new_primary} after ${primary_change_sec}s."

client_sec="$(wait_for_writer_ack "chaos" "${new_primary}" "${t_part}")"
log "Observed a workload write ACK from ${new_primary} by ${client_sec}s."
stop_checksum_writers "chaos"
writers_started=0

log "Healing partition on ${primary}..."
remove_partition
kctl wait --for=condition=Ready "cluster/${DEFAULT_CLUSTER}" --timeout=180s >/dev/null
log "CNPG reported Ready in $(elapsed_sec "${t_part}" "$(lab_now)")s from partition."
log "This exercise observes service recovery and recorded ACKs. Detecting concurrent primaries requires independent probes of both instances."

verify_checksummed_writes "${new_primary}" "chaos_partition_test" "chaos"
print_replication_status "${new_primary}"

log "=== Part 2C: Explicit CNPG Fencing Check ==="
standbys=($(get_standbys))
fence_pod="${standbys[0]:-}"
[ -n "${fence_pod}" ] || die "Fencing test needs a standby pod."
requested_fence="$(printf '["%s"]' "${fence_pod}")"
kctl annotate cluster "${DEFAULT_CLUSTER}" "cnpg.io/fencedInstances=${requested_fence}"
fence_value="${requested_fence}"
metric=""
for _ in $(seq 1 30); do
  metric="$(kctl get --request-timeout=5s --raw "/api/v1/namespaces/${DEFAULT_NS}/pods/${fence_pod}:9187/proxy/metrics" 2>/dev/null |
    awk '$1 ~ /^cnpg_collector_fencing_on({.*})?$/ && $2 + 0 == 1 { print }' || true)"
  [ -n "${metric}" ] && break
  sleep 1
done
[ -n "${metric}" ] || die "No fencing-on sample was observed for ${fence_pod}."
log "Fencing evidence on ${fence_pod}: ${metric}"
clear_fence
kctl wait --for=condition=Ready "cluster/${DEFAULT_CLUSTER}" --timeout=120s >/dev/null

capture_grafana "cnpg-lab2-partition.png" "now-3m"
log "PASS: Partition recovery, ACK integrity, and explicit fencing verified."
