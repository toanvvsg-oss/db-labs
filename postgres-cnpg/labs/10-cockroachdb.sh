#!/usr/bin/env bash
# Lab 4B: 3-Node CockroachDB v24.3.6 write throughput & node-kill failover benchmark.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
source "${SCRIPT_DIR}/../lib/common.sh"
require_lab_context

namespace_uid="$(create_lab_namespace crdb-lab)"
writers_started=0
tmpdir=""
cleanup() {
  if [ "${writers_started}" -eq 1 ]; then
    kctl exec write-sim -- touch /tmp/crdb_stop >/dev/null 2>&1 || true
  fi
  if [ -n "${tmpdir}" ]; then
    rm -rf "${tmpdir}"
  fi
  delete_lab_resource /api/v1/namespaces/crdb-lab "${namespace_uid}" || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# The first manifest document is the namespace already created for this run.
sed '1,/^---$/d' "${MANIFESTS_DIR}/cockroachdb.yaml" | kctl create -n crdb-lab -f -

kctl wait --for=jsonpath='{.status.phase}'=Running pod/cockroachdb-0 -n crdb-lab --timeout=240s >/dev/null

initialized=0
for _ in $(seq 1 30); do
  out="$(kctl exec -n crdb-lab cockroachdb-0 --request-timeout=5s -- /cockroach/cockroach init --insecure 2>&1 || true)"
  if printf '%s\n' "${out}" | grep -qE "successfully initialized|already been initialized"; then
    initialized=1
    break
  fi
  sleep 2
done
[ "${initialized}" -eq 1 ] || die "CockroachDB initialization timed out."

kctl rollout status statefulset/cockroachdb -n crdb-lab --timeout=180s >/dev/null
ensure_write_sim
kctl cp "${PG_LAB_ROOT}/lib/bench.py" default/write-sim:/tmp/bench.py

kctl exec write-sim -- python3 -c '
import psycopg2
conn = psycopg2.connect(host="cockroachdb-public.crdb-lab.svc.cluster.local", port=26257, dbname="defaultdb", user="root", sslmode="disable")
conn.autocommit = True
with conn.cursor() as cur: cur.execute("CREATE DATABASE IF NOT EXISTS app;")
conn.close()
'

crdb_target="cockroachdb-public.crdb-lab.svc.cluster.local:26257:app:root:"

log "=== Part 4B.1: 16-Thread Write Throughput (15s) ==="
kctl exec write-sim -- python3 /tmp/bench.py throughput \
  --targets "${crdb_target}" --table crdb_orders --workers 16 --duration 15 --sslmode disable

log "=== Part 4B.2: 8-Thread Node-Kill Failover (Force-kill cockroachdb-0) ==="
kctl exec write-sim -- sh -c 'rm -f /tmp/crdb_stop /tmp/crdb_summary.json /tmp/crdb_acked_*.txt'
kctl exec write-sim -- sh -c \
  "nohup python3 /tmp/bench.py chaos-writers --targets '${crdb_target}' --table crdb_orders --workers 8 --stop-file /tmp/crdb_stop --acked-prefix /tmp/crdb_acked --summary-file /tmp/crdb_summary.json --sslmode disable >/tmp/crdb_chaos.out 2>&1 &"

writers_started=1
sleep 4
t_kill="$(lab_now)"
kctl delete pod cockroachdb-0 -n crdb-lab --force --grace-period=0
sleep 8
kctl exec write-sim -- touch /tmp/crdb_stop
sleep 2

kctl rollout status statefulset/cockroachdb -n crdb-lab --timeout=180s >/dev/null
log "CockroachDB StatefulSet rollout ready in $(elapsed_sec "${t_kill}" "$(lab_now)")s"

summary="$(kctl exec write-sim -- cat /tmp/crdb_summary.json)"
echo "Summary: ${summary}"

tmpdir="$(mktemp -d)"
kctl cp default/write-sim:/tmp/crdb_acked_1.txt "${tmpdir}/acked.txt" >/dev/null
kctl exec write-sim -- python3 /tmp/bench.py dump-keys \
  --target "${crdb_target}" --table crdb_orders --out /tmp/crdb_db.txt --sslmode disable
kctl cp default/write-sim:/tmp/crdb_db.txt "${tmpdir}/db.txt" >/dev/null

require_positive_count "$(wc -l < "${tmpdir}/acked.txt")" "CockroachDB"
LC_ALL=C sort "${tmpdir}/acked.txt" > "${tmpdir}/acked_sorted.txt"
LC_ALL=C sort "${tmpdir}/db.txt" > "${tmpdir}/db_sorted.txt"
missing="$(LC_ALL=C comm -23 "${tmpdir}/acked_sorted.txt" "${tmpdir}/db_sorted.txt" | wc -l)"

[ "${missing}" -eq 0 ] || die "CockroachDB lost ${missing} ACKed writes!"
log "PASS: CockroachDB verified (missing=0)."
