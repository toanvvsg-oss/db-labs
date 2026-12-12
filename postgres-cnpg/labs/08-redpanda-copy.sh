#!/usr/bin/env bash
# Lab 3: High-throughput write scaling (Redpanda + micro-batch COPY vs single-row INSERT).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
source "${SCRIPT_DIR}/../lib/common.sh"

cleanup() {
  set +e
  kctl delete -f "${MANIFESTS_DIR}/redpanda.yaml" --ignore-not-found --wait=true >/dev/null 2>&1 || true
}
trap cleanup EXIT

kctl wait --for=condition=Ready "cluster/${DEFAULT_CLUSTER}" --timeout=120s >/dev/null
ensure_write_sim

kctl apply -f "${MANIFESTS_DIR}/redpanda.yaml"
kctl rollout status deployment/redpanda --timeout=240s >/dev/null
kctl wait --for=condition=Ready pod/kafka-bench --timeout=180s >/dev/null

for _ in $(seq 1 15); do
  kctl exec deploy/redpanda -- rpk topic create events -p 4 --brokers redpanda.default.svc.cluster.local:9092 >/dev/null 2>&1 && break
  sleep 2
done

kctl exec kafka-bench -- pip install -q --no-cache-dir psycopg2-binary kafka-python-ng
kctl cp "${PG_LAB_ROOT}/lib/bench.py" default/kafka-bench:/tmp/bench.py

kctl exec write-sim -- psql -q -v ON_ERROR_STOP=1 -c "
  CREATE TABLE IF NOT EXISTS events_ingest (
    event_id BIGINT PRIMARY KEY,
    tenant_id INT NOT NULL,
    payload TEXT NOT NULL,
    ingested_at TIMESTAMPTZ DEFAULT clock_timestamp()
  );
  TRUNCATE TABLE events_ingest;
"

log "Baseline: 8 threads x 500 single-row ACID INSERTs (4,000 rows)..."
baseline_json="$(kctl exec kafka-bench -- python3 /tmp/bench.py single-insert --rows 4000 --workers 8)"
echo "Baseline: ${baseline_json}"

kctl exec write-sim -- psql -q -c "TRUNCATE TABLE events_ingest;"
primary="$(get_primary)"
start_lsn="$(kctl exec "${primary}" -- psql -q -U postgres -Atc "SELECT pg_current_wal_lsn();")"

log "Producing 100,000 events into Redpanda..."
kctl exec kafka-bench -- python3 /tmp/bench.py redpanda-produce --events 100000

log "Consuming 100,000 events & loading via PostgreSQL COPY (2,000 rows/batch)..."
copy_json="$(kctl exec kafka-bench -- python3 /tmp/bench.py redpanda-copy --events 100000 --batch-size 2000)"
echo "Redpanda + COPY: ${copy_json}"

end_lsn="$(kctl exec "${primary}" -- psql -q -U postgres -Atc "SELECT pg_current_wal_lsn();")"
wal_mb="$(kctl exec "${primary}" -- psql -q -U postgres -Atc "SELECT round(pg_wal_lsn_diff('${end_lsn}', '${start_lsn}') / 1048576.0, 2);")"
verify="$(kctl exec "${primary}" -- psql -q -U postgres -d app -Atc "SELECT count(*) || '|' || min(event_id) || '|' || max(event_id) FROM events_ingest;")"
log "Verified rows=${verify}, WAL generated=${wal_mb} MB"
print_replication_status "${primary}"

capture_grafana "cnpg-lab3-redpanda-copy.png" "now-3m"
kctl exec write-sim -- psql -q -c "DROP TABLE IF EXISTS events_ingest;"

[ "${verify}" = "100000|1|100000" ] || die "Expected 100000|1|100000, got ${verify}"
log "PASS: Lab 3 Redpanda + micro-batch COPY verified."
