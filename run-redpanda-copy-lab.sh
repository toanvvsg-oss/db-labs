#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

echo "=== Lab 3: Redpanda + Micro-Batch COPY High-Throughput Write Scaling ==="
mise exec -- kubectl wait --for=condition=Ready cluster/pg-lab --timeout=120s
mise exec -- kubectl rollout status deployment/redpanda --timeout=120s
mise exec -- kubectl wait --for=condition=Ready pod/kafka-bench --timeout=60s

PRIMARY=$(mise exec -- kubectl get cluster pg-lab -o jsonpath='{.status.currentPrimary}')
echo "Current primary: $PRIMARY"

echo "=== 1. Initializing events_ingest table ==="
mise exec -- kubectl exec write-sim -- psql -q -v ON_ERROR_STOP=1 -c "
  CREATE TABLE IF NOT EXISTS events_ingest (
    event_id BIGINT PRIMARY KEY,
    tenant_id INT NOT NULL,
    payload TEXT NOT NULL,
    ingested_at TIMESTAMPTZ DEFAULT clock_timestamp()
  );
  TRUNCATE TABLE events_ingest;
"

echo "=== 2. Baseline: 8 threads x 500 single-row ACID INSERTs (4,000 rows) ==="
BASELINE_OUT=$(mise exec -- kubectl exec -i kafka-bench -- python3 - <<'PY'
import os, time, concurrent.futures, psycopg2

def worker(wid):
    conn = psycopg2.connect(
        host=os.environ["PGHOST"], port=os.environ["PGPORT"],
        dbname=os.environ["PGDATABASE"], user=os.environ["PGUSER"], password=os.environ["PGPASSWORD"]
    )
    conn.autocommit = True
    cur = conn.cursor()
    payload = "p" * 80
    base = wid * 500
    for i in range(1, 501):
        cur.execute("INSERT INTO events_ingest (event_id, tenant_id, payload) VALUES (%s, %s, %s)", (base + i, i % 64, payload))
    cur.close()
    conn.close()

t0 = time.perf_counter()
with concurrent.futures.ThreadPoolExecutor(max_workers=8) as ex:
    list(ex.map(worker, range(8)))
dt = time.perf_counter() - t0
rate = 4000.0 / dt
print(f"BASELINE_SEC={dt:.3f}")
print(f"BASELINE_RATE={rate:.1f}")
PY
)
echo "$BASELINE_OUT"
BASELINE_RATE=$(echo "$BASELINE_OUT" | awk -F= '/BASELINE_RATE/{print $2}')

mise exec -- kubectl exec write-sim -- psql -q -v ON_ERROR_STOP=1 -c "TRUNCATE TABLE events_ingest;"

START_LSN=$(mise exec -- kubectl exec "$PRIMARY" -- psql -q -U postgres -Atc "SELECT pg_current_wal_lsn();")

echo "=== 3. Producing 100,000 events into Redpanda (topic: events) ==="
mise exec -- kubectl exec -i kafka-bench -- python3 - <<'PY'
import time
from kafka import KafkaProducer

producer = KafkaProducer(
    bootstrap_servers="redpanda.default.svc.cluster.local:9092",
    linger_ms=10,
    batch_size=65536,
)
payload = "e" * 80
t0 = time.perf_counter()
for eid in range(1, 100001):
    tid = eid % 64
    msg = f"{eid}\t{tid}\t{payload}".encode("ascii")
    producer.send("events", key=str(tid).encode("ascii"), value=msg)
producer.flush()
dt = time.perf_counter() - t0
producer.close()
print(f"PRODUCE_EVENTS=100000 PRODUCE_SEC={dt:.3f} PRODUCE_RATE={100000.0/dt:.1f} events/s")
PY

echo "=== 4. Consuming 100,000 events & micro-batch COPY (2,000 rows/batch) into pg-lab-rw ==="
COPY_OUT=$(mise exec -- kubectl exec -i kafka-bench -- python3 - <<'PY'
import os, io, time, psycopg2
from kafka import KafkaConsumer

consumer = KafkaConsumer(
    "events",
    bootstrap_servers="redpanda.default.svc.cluster.local:9092",
    auto_offset_reset="earliest",
    enable_auto_commit=False,
    group_id=f"pg-copy-bench-{int(time.time())}",
    consumer_timeout_ms=5000,
)

conn = psycopg2.connect(
    host=os.environ["PGHOST"], port=os.environ["PGPORT"],
    dbname=os.environ["PGDATABASE"], user=os.environ["PGUSER"], password=os.environ["PGPASSWORD"]
)
cur = conn.cursor()

BATCH_SIZE = 2000
buf = io.StringIO()
batch_rows = 0
total_rows = 0
db_copy_sec = 0.0
batches = 0

t_total0 = time.perf_counter()
for msg in consumer:
    buf.write(msg.value.decode("ascii"))
    buf.write("\n")
    batch_rows += 1
    total_rows += 1
    if batch_rows >= BATCH_SIZE:
        buf.seek(0)
        tb0 = time.perf_counter()
        cur.copy_expert("COPY events_ingest (event_id, tenant_id, payload) FROM STDIN", buf)
        conn.commit()
        db_copy_sec += time.perf_counter() - tb0
        batches += 1
        buf = io.StringIO()
        batch_rows = 0
    if total_rows >= 100000:
        break

if batch_rows > 0:
    buf.seek(0)
    tb0 = time.perf_counter()
    cur.copy_expert("COPY events_ingest (event_id, tenant_id, payload) FROM STDIN", buf)
    conn.commit()
    db_copy_sec += time.perf_counter() - tb0
    batches += 1

t_total = time.perf_counter() - t_total0
cur.close()
conn.close()
consumer.close()

print(f"TOTAL_ROWS={total_rows}")
print(f"BATCHES={batches}")
print(f"E2E_SEC={t_total:.3f}")
print(f"E2E_RATE={total_rows/t_total:.1f}")
print(f"DB_COPY_SEC={db_copy_sec:.3f}")
print(f"DB_COPY_RATE={total_rows/db_copy_sec:.1f}")
PY
)
echo "$COPY_OUT"

E2E_RATE=$(echo "$COPY_OUT" | awk -F= '/E2E_RATE/{print $2}')
DB_COPY_RATE=$(echo "$COPY_OUT" | awk -F= '/DB_COPY_RATE/{print $2}')

END_LSN=$(mise exec -- kubectl exec "$PRIMARY" -- psql -q -U postgres -Atc "SELECT pg_current_wal_lsn();")
WAL_MB=$(mise exec -- kubectl exec "$PRIMARY" -- psql -q -U postgres -Atc "SELECT round(pg_wal_lsn_diff('$END_LSN', '$START_LSN') / 1048576.0, 2);")

echo "=== 5. Verifying 100,000 rows, replication lag, and speedup multiplier ==="
VERIFY=$(mise exec -- kubectl exec "$PRIMARY" -- psql -q -U postgres -d app -Atc "SELECT count(*) || '|' || min(event_id) || '|' || max(event_id) FROM events_ingest;")
echo "DB verification (count|min|max): $VERIFY"

mise exec -- kubectl exec "$PRIMARY" -- psql -U postgres -c "
  SELECT application_name, state, sync_state, pg_wal_lsn_diff(sent_lsn, replay_lsn) AS lag_bytes
  FROM pg_stat_replication;
"

SPEEDUP_E2E=$(awk "BEGIN {printf \"%.1f\", $E2E_RATE / $BASELINE_RATE}")
SPEEDUP_DB=$(awk "BEGIN {printf \"%.1f\", $DB_COPY_RATE / $BASELINE_RATE}")
echo "Baseline single-row INSERT: ${BASELINE_RATE} rows/s"
echo "Redpanda + COPY (E2E):      ${E2E_RATE} rows/s (${SPEEDUP_E2E}x speedup)"
echo "PostgreSQL COPY-only:       ${DB_COPY_RATE} rows/s (${SPEEDUP_DB}x speedup)"
echo "WAL generated:              ${WAL_MB} MB"

sleep 6
mise exec -- kubectl port-forward -n monitoring svc/grafana 13000:3000 >/tmp/grafana-pf.log 2>&1 &
PF_PID=$!
sleep 3
chromium --headless --disable-gpu --no-sandbox --window-size=1600,1000 --virtual-time-budget=10000 \
  --screenshot=/home/toan/Dropbox/home-omarchy-docs/cnpg-lab3-redpanda-copy.png \
  "http://127.0.0.1:13000/d/cnpg-lab?orgId=1&from=now-3m&to=now&kiosk" 2>/dev/null || true
kill "$PF_PID" 2>/dev/null || true
wait "$PF_PID" 2>/dev/null || true
ls -lh /home/toan/Dropbox/home-omarchy-docs/cnpg-lab3-redpanda-copy.png

if [ "$VERIFY" != "100000|1|100000" ]; then
  echo "FAIL: Expected 100000|1|100000, got $VERIFY"
  exit 1
fi
echo "PASS: Lab 3 Redpanda + micro-batch COPY verified!"
