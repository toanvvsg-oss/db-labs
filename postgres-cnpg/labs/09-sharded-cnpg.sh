#!/usr/bin/env bash
# Lab 4A: 2-Shard CloudNativePG throughput & blast-radius isolation test.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
source "${SCRIPT_DIR}/../lib/common.sh"
require_lab_context

namespace_uid="$(create_lab_namespace sharded-cnpg)"
writers_started=0
tmpdir=""
cleanup() {
  if [ "${writers_started}" -eq 1 ]; then
    kctl exec write-sim -- touch /tmp/sh_stop >/dev/null 2>&1 || true
  fi
  if [ -n "${tmpdir}" ]; then
    rm -rf "${tmpdir}"
  fi
  delete_lab_resource /api/v1/namespaces/sharded-cnpg "${namespace_uid}" || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# The first manifest document is the namespace already created for this run.
sed '1,/^---$/d' "${MANIFESTS_DIR}/sharded-cnpg.yaml" | kctl create -n sharded-cnpg -f -
kctl wait --for=condition=Ready cluster/pg-shard-1 -n sharded-cnpg --timeout=240s >/dev/null
kctl wait --for=condition=Ready cluster/pg-shard-2 -n sharded-cnpg --timeout=240s >/dev/null
ensure_write_sim

s1_pass="$(kctl get secret pg-shard-1-app -n sharded-cnpg -o jsonpath='{.data.password}' | base64 -d)"
s2_pass="$(kctl get secret pg-shard-2-app -n sharded-cnpg -o jsonpath='{.data.password}' | base64 -d)"
kctl cp "${PG_LAB_ROOT}/lib/bench.py" default/write-sim:/tmp/bench.py

t1="pg-shard-1-rw.sharded-cnpg.svc.cluster.local:5432:app:app:S1_PASS"
t2="pg-shard-2-rw.sharded-cnpg.svc.cluster.local:5432:app:app:S2_PASS"

log "=== Part 4A.1: 16-Thread Sharded Write Throughput (15s) ==="
kctl exec write-sim -- env S1_PASS="${s1_pass}" S2_PASS="${s2_pass}" \
  python3 /tmp/bench.py throughput --targets "${t1}" "${t2}" --table shard_orders --workers 16 --duration 15

log "=== Part 4A.2: Blast-Radius Isolation (Force-kill pg-shard-1 primary) ==="
kctl exec write-sim -- sh -c 'rm -f /tmp/sh_stop /tmp/sh_summary.json /tmp/sh_acked_*.txt'
kctl exec write-sim -- env S1_PASS="${s1_pass}" S2_PASS="${s2_pass}" sh -c \
  "nohup python3 /tmp/bench.py chaos-writers --targets '${t1}' '${t2}' --table shard_orders --workers 8 --stop-file /tmp/sh_stop --acked-prefix /tmp/sh_acked --summary-file /tmp/sh_summary.json >/tmp/sh_chaos.out 2>&1 &"

writers_started=1
sleep 4
s1_pri="$(get_primary pg-shard-1 sharded-cnpg)"
log "Force-killing pg-shard-1 primary ${s1_pri} (pg-shard-2 untouched)..."
t_kill="$(lab_now)"
kctl delete pod "${s1_pri}" -n sharded-cnpg --force --grace-period=0

change="$(wait_for_primary_change pg-shard-1 "${s1_pri}" sharded-cnpg 120 "${t_kill}")" ||
  die "Shard 1 did not report a primary change."
IFS='|' read -r new_s1_pri primary_change_sec <<< "${change}"
log "CNPG reported shard 1 primary ${new_s1_pri} after ${primary_change_sec}s."

sleep 6
kctl exec write-sim -- touch /tmp/sh_stop
sleep 2

summary="$(kctl exec write-sim -- cat /tmp/sh_summary.json)"
echo "Summary: ${summary}"

tmpdir="$(mktemp -d)"
kctl cp default/write-sim:/tmp/sh_acked_1.txt "${tmpdir}/acked_1.txt" >/dev/null
kctl exec write-sim -- env S1_PASS="${s1_pass}" python3 /tmp/bench.py dump-keys \
  --target "${t1}" --table shard_orders --out /tmp/sh_db_1.txt
kctl cp default/write-sim:/tmp/sh_db_1.txt "${tmpdir}/db_1.txt" >/dev/null

require_positive_count "$(wc -l < "${tmpdir}/acked_1.txt")" "shard 1"
kctl cp default/write-sim:/tmp/sh_acked_2.txt "${tmpdir}/acked_2.txt" >/dev/null
require_positive_count "$(wc -l < "${tmpdir}/acked_2.txt")" "shard 2"
LC_ALL=C sort "${tmpdir}/acked_1.txt" > "${tmpdir}/acked_1_sorted.txt"
LC_ALL=C sort "${tmpdir}/db_1.txt" > "${tmpdir}/db_1_sorted.txt"
missing_s1="$(LC_ALL=C comm -23 "${tmpdir}/acked_1_sorted.txt" "${tmpdir}/db_1_sorted.txt" | wc -l)"
s2_err="$(python3 -c 'import json, sys; print(json.load(sys.stdin)["shards"][1]["err"])' <<< "${summary}")"

[ "${missing_s1}" -eq 0 ] && [ "${s2_err}" -eq 0 ] \
  || die "Shard verification failed: missing_s1=${missing_s1}, s2_err=${s2_err}"
log "PASS: 2-Shard CNPG verified (missing_s1=0, shard2_err=0)."
