#!/usr/bin/env bash
# Lab 3: High-throughput write scaling (Redpanda + micro-batch COPY vs single-row INSERT).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
source "${SCRIPT_DIR}/../lib/common.sh"
require_lab_context

run_label="db-labs-run=$(python3 -c 'import uuid; print(uuid.uuid4())')"
cleanup() {
  local resource path ownership uid
  for resource in deployment/redpanda service/redpanda pod/kafka-bench; do
    ownership="$(kctl get "${resource}" --ignore-not-found -o 'jsonpath={.metadata.labels.db-labs-run}{"|"}{.metadata.uid}')" || continue
    [ "${ownership%%|*}" = "${run_label#*=}" ] || continue
    uid="${ownership#*|}"
    case "${resource}" in
      deployment/*) path="/apis/apps/v1/namespaces/default/deployments/${resource#*/}" ;;
      service/*) path="/api/v1/namespaces/default/services/${resource#*/}" ;;
      pod/*) path="/api/v1/namespaces/default/pods/${resource#*/}" ;;
    esac
    delete_lab_resource "${path}" "${uid}" || true
  done
}

kctl wait --for=condition=Ready "cluster/${DEFAULT_CLUSTER}" --timeout=120s >/dev/null
ensure_write_sim
require_resource_absent -f "${MANIFESTS_DIR}/redpanda.yaml"
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

kctl label --local -f "${MANIFESTS_DIR}/redpanda.yaml" "${run_label}" -o yaml |
  kctl create -f -
kctl rollout status deployment/redpanda --timeout=240s >/dev/null
kctl wait --for=condition=Ready pod/kafka-bench --timeout=180s >/dev/null

topic_created=0
for _ in $(seq 1 15); do
  if kctl exec deploy/redpanda -- rpk topic create events -p 4 --brokers redpanda.default.svc.cluster.local:9092 >/dev/null 2>&1; then
    topic_created=1
    break
  fi
  sleep 2
done
[ "${topic_created}" -eq 1 ] || die "Redpanda topic events was not created."

kctl exec kafka-bench -- python3 -c 'import psycopg2, kafka' ||
  die "The kafka-bench image must include psycopg2 and kafka-python-ng."
kctl cp "${PG_LAB_ROOT}/lib/bench.py" default/kafka-bench:/tmp/bench.py

kctl exec write-sim -- psql -q -v ON_ERROR_STOP=1 -c "
  CREATE TABLE events_ingest (
    event_id BIGINT PRIMARY KEY,
    tenant_id INT NOT NULL,
    payload TEXT NOT NULL,
    ingested_at TIMESTAMPTZ DEFAULT clock_timestamp()
  );
"

log "Baseline: 8 threads x 500 single-row ACID INSERTs (4,000 rows)..."
baseline_json="$(kctl exec kafka-bench -- python3 /tmp/bench.py single-insert --rows 4000 --workers 8)"
echo "Baseline: ${baseline_json}"

kctl exec write-sim -- psql -q -v ON_ERROR_STOP=1 -c "TRUNCATE TABLE events_ingest;"
primary="$(get_primary)"
start_lsn="$(kctl exec "${primary}" -- psql -q -U postgres -Atc "SELECT pg_current_wal_lsn();")"

log "Producing 100,000 events into Redpanda..."
kctl exec kafka-bench -- python3 /tmp/bench.py redpanda-produce --events 100000

log "Consuming 100,000 events & loading via PostgreSQL COPY (2,000 rows/batch)..."
copy_json="$(kctl exec kafka-bench -- python3 /tmp/bench.py redpanda-copy --events 100000 --batch-size 2000)"
echo "Redpanda consumer + PostgreSQL COPY (producer time excluded): ${copy_json}"

end_lsn="$(kctl exec "${primary}" -- psql -q -U postgres -Atc "SELECT pg_current_wal_lsn();")"
wal_mb="$(kctl exec "${primary}" -- psql -q -U postgres -Atc "SELECT round(pg_wal_lsn_diff('${end_lsn}', '${start_lsn}') / 1048576.0, 2);")"
verify="$(kctl exec "${primary}" -- psql -q -U postgres -d app -Atc "SELECT count(*) || '|' || min(event_id) || '|' || max(event_id) FROM events_ingest;")"
log "Verified rows=${verify}, WAL generated=${wal_mb} MB"
print_replication_status "${primary}"

capture_grafana "cnpg-lab3-redpanda-copy.png" "now-3m"
kctl exec write-sim -- psql -q -v ON_ERROR_STOP=1 -c "DROP TABLE events_ingest;"

[ "${verify}" = "100000|1|100000" ] || die "Expected 100000|1|100000, got ${verify}"
log "PASS: Lab 3 Redpanda + micro-batch COPY verified."
