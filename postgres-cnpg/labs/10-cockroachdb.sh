#!/usr/bin/env bash
# Lab 4B: 3-Node CockroachDB v24.3.6 write throughput & node-kill failover benchmark.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
source "${SCRIPT_DIR}/../lib/common.sh"

cleanup() {
  set +e
  kctl delete ns crdb-lab --ignore-not-found --wait=true >/dev/null 2>&1 || true
}
trap cleanup EXIT

kctl apply -f "${MANIFESTS_DIR}/cockroachdb.yaml"

for _ in $(seq 1 120); do
  [ "$(kctl get pod cockroachdb-0 -n crdb-lab -o jsonpath='{.status.phase}' 2>/dev/null || true)" = "Running" ] && break
  sleep 2
done

for _ in $(seq 1 30); do
  out="$(kctl exec -n crdb-lab cockroachdb-0 -- /cockroach/cockroach init --insecure 2>&1 || true)"
  echo "${out}" | grep -qE "successfully initialized|already been initialized" && break
  sleep 2
done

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

sleep 4
t_kill="$(date +%s.%N)"
kctl delete pod cockroachdb-0 -n crdb-lab --force --grace-period=0
sleep 8
kctl exec write-sim -- touch /tmp/crdb_stop
sleep 2

kctl rollout status statefulset/cockroachdb -n crdb-lab --timeout=180s >/dev/null
log "CockroachDB 3/3 recovered in $(elapsed_sec "${t_kill}" "$(date +%s.%N)")s"

summary="$(kctl exec write-sim -- cat /tmp/crdb_summary.json)"
echo "Summary: ${summary}"

tmpdir="$(mktemp -d)"
kctl cp default/write-sim:/tmp/crdb_acked_1.txt "${tmpdir}/acked.txt" >/dev/null
kctl exec write-sim -- python3 /tmp/bench.py dump-keys \
  --target "${crdb_target}" --table crdb_orders --out /tmp/crdb_db.txt --sslmode disable
kctl cp default/write-sim:/tmp/crdb_db.txt "${tmpdir}/db.txt" >/dev/null

sort "${tmpdir}/acked.txt" > "${tmpdir}/acked_sorted.txt"
sort "${tmpdir}/db.txt" > "${tmpdir}/db_sorted.txt"
missing="$(comm -23 "${tmpdir}/acked_sorted.txt" "${tmpdir}/db_sorted.txt" | wc -l)"
rm -rf "${tmpdir}"

[ "${missing}" -eq 0 ] || die "CockroachDB lost ${missing} ACKed writes!"
log "PASS: CockroachDB verified (missing=0)."
