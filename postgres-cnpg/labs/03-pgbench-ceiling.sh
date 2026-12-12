#!/usr/bin/env bash
# Lab 0.3: pgbench TPC-B write throughput & latency ceiling under synchronous quorum.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
source "${SCRIPT_DIR}/../lib/common.sh"
require_lab_context

PGHOST_TARGET="${1:-pg-lab-rw}"

kctl wait --for=condition=Ready "cluster/${DEFAULT_CLUSTER}" --timeout=120s >/dev/null
ensure_write_sim

if ! kctl exec write-sim -- psql -q -Atc "SELECT 1 FROM pgbench_accounts LIMIT 1;" >/dev/null 2>&1; then
  log "Initializing pgbench schema (scale=10)..."
  kctl exec write-sim -- pgbench -i -s 10 -q
fi

for clients in 8 16 32 64; do
  log "--- pgbench: host=${PGHOST_TARGET} clients=${clients} threads=8 duration=10s ---"
  kctl exec write-sim -- env PGHOST="${PGHOST_TARGET}" pgbench -c "${clients}" -j 8 -T 10 \
    | grep -E "tps =|latency average|number of transactions actually processed|number of failed transactions"
done

print_replication_status "$(get_primary)"
