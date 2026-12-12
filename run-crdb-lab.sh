#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

echo "=== Lab 4B: 3-Node CockroachDB Throughput & Node-Kill Test ==="
mise exec -- kubectl apply -f cockroachdb.yaml

echo "Waiting for cockroachdb-0 container to be running..."
for _ in $(seq 1 120); do
  PHASE=$(mise exec -- kubectl get pod cockroachdb-0 -n crdb-lab -o jsonpath='{.status.phase}' 2>/dev/null || true)
  if [ "$PHASE" = "Running" ]; then
    break
  fi
  sleep 2
done

echo "Initializing CockroachDB cluster..."
for _ in $(seq 1 30); do
  OUT=$(mise exec -- kubectl exec -n crdb-lab cockroachdb-0 -- /cockroach/cockroach init --insecure 2>&1 || true)
  if echo "$OUT" | grep -qE "successfully initialized|already been initialized"; then
    echo "$OUT"
    break
  fi
  sleep 2
done

mise exec -- kubectl rollout status statefulset/cockroachdb -n crdb-lab --timeout=180s
mise exec -- kubectl wait --for=condition=Ready pod/write-sim --timeout=60s

echo "Initializing crdb_orders table..."
mise exec -- kubectl exec -i write-sim -- python3 - <<'PY'
import psycopg2

conn = psycopg2.connect(host="cockroachdb-public.crdb-lab.svc.cluster.local", port=26257, dbname="defaultdb", user="root", sslmode="disable", connect_timeout=5)
conn.autocommit = True
with conn.cursor() as cur:
    cur.execute("CREATE DATABASE IF NOT EXISTS app;")
conn.close()

conn = psycopg2.connect(host="cockroachdb-public.crdb-lab.svc.cluster.local", port=26257, dbname="app", user="root", sslmode="disable", connect_timeout=5)
conn.autocommit = True
with conn.cursor() as cur:
    cur.execute("""
        CREATE TABLE IF NOT EXISTS crdb_orders (
            order_id BIGINT PRIMARY KEY,
            tenant_id INT NOT NULL,
            payload TEXT NOT NULL,
            payload_md5 TEXT NOT NULL
        );
        TRUNCATE TABLE crdb_orders;
    """)
conn.close()
print("CockroachDB crdb_orders initialized.")
PY

echo "=== Part 4B.1: 16-Thread Write Throughput (15s, exact same workload as 2-Shard CNPG) ==="
mise exec -- kubectl exec -i write-sim -- python3 - <<'PY'
import time, hashlib, threading, psycopg2

DUR = 15.0
stop_ev = threading.Event()
stats = {"ok": 0, "err": 0, "lat": []}
lock = threading.Lock()

def worker(wid):
    conn = psycopg2.connect(host="cockroachdb-public.crdb-lab.svc.cluster.local", port=26257, dbname="app", user="root", sslmode="disable", connect_timeout=5)
    conn.autocommit = True
    cur = conn.cursor()
    seq = 0
    while not stop_ev.is_set():
        seq += 1
        oid = wid * 1_000_000 + seq
        payload = f"crdb-w{wid}-s{seq}"
        md5 = hashlib.md5(payload.encode()).hexdigest()
        t0 = time.perf_counter()
        try:
            cur.execute("INSERT INTO crdb_orders(order_id, tenant_id, payload, payload_md5) VALUES (%s, %s, %s, %s)", (oid, wid, payload, md5))
            dt = (time.perf_counter() - t0) * 1000.0
            with lock:
                stats["ok"] += 1
                stats["lat"].append(dt)
        except Exception:
            with lock:
                stats["err"] += 1
    cur.close()
    conn.close()

threads = [threading.Thread(target=worker, args=(i,)) for i in range(16)]
t_start = time.perf_counter()
for t in threads: t.start()
time.sleep(DUR)
stop_ev.set()
for t in threads: t.join()
elapsed = time.perf_counter() - t_start

avg_lat = sum(stats["lat"]) / len(stats["lat"]) if stats["lat"] else 0.0
print(f"CRDB_OK={stats['ok']} CRDB_TPS={stats['ok']/elapsed:.1f} AVG_LATENCY_MS={avg_lat:.2f} ERR={stats['err']}")
PY

echo ""
echo "=== Part 4B.2: 8-Thread Node-Kill Failover Test (Force-kill cockroachdb-0) ==="
mise exec -- kubectl exec -i write-sim -- python3 - <<'PY'
import psycopg2
conn = psycopg2.connect(host="cockroachdb-public.crdb-lab.svc.cluster.local", port=26257, dbname="app", user="root", sslmode="disable", connect_timeout=5)
conn.autocommit = True
with conn.cursor() as cur: cur.execute("TRUNCATE TABLE crdb_orders;")
conn.close()
PY

mise exec -- kubectl exec -i write-sim -- sh -s <<'SH_EOF'
rm -f /tmp/crdb_stop /tmp/crdb_summary.json /tmp/crdb_acked.txt
cat <<'PY' > /tmp/crdb_chaos.py
import os, time, json, hashlib, threading, psycopg2

acked = []
err_times = []
lock = threading.Lock()

def connect():
    return psycopg2.connect(host="cockroachdb-public.crdb-lab.svc.cluster.local", port=26257, dbname="app", user="root", sslmode="disable", connect_timeout=2)

def worker(wid):
    conn = None
    seq = 0
    while not os.path.exists("/tmp/crdb_stop"):
        seq += 1
        oid = wid * 1_000_000 + seq
        payload = f"crdb-chaos-w{wid}-s{seq}"
        md5 = hashlib.md5(payload.encode()).hexdigest()
        try:
            if conn is None or conn.closed:
                conn = connect()
                conn.autocommit = True
            with conn.cursor() as cur:
                cur.execute("INSERT INTO crdb_orders(order_id, tenant_id, payload, payload_md5) VALUES (%s, %s, %s, %s)", (oid, wid, payload, md5))
            with lock:
                acked.append((oid, md5))
        except Exception:
            with lock:
                err_times.append(time.time())
            try:
                if conn: conn.close()
            except Exception:
                pass
            conn = None
            time.sleep(0.1)
    if conn:
        try: conn.close()
        except Exception: pass

threads = [threading.Thread(target=worker, args=(i,)) for i in range(8)]
for t in threads: t.start()
for t in threads: t.join()

with open("/tmp/crdb_acked.txt", "w") as f:
    for oid, md5 in sorted(acked):
        f.write(f"{oid}|{md5}\n")

err_win = (max(err_times) - min(err_times)) if len(err_times) >= 2 else 0.0
with open("/tmp/crdb_summary.json", "w") as f:
    json.dump({"acked": len(acked), "err": len(err_times), "err_window_sec": round(err_win, 2)}, f)
PY
nohup python3 /tmp/crdb_chaos.py >/tmp/crdb_chaos.out 2>&1 &
echo $! > /tmp/crdb_chaos.pid
SH_EOF

sleep 4
echo "Force-killing cockroachdb-0 (--force --grace-period=0)..."
T_KILL=$(date +%s.%N)
mise exec -- kubectl delete pod cockroachdb-0 -n crdb-lab --force --grace-period=0

sleep 8
mise exec -- kubectl exec write-sim -- touch /tmp/crdb_stop
sleep 2

echo "Waiting for cockroachdb-0 to recover..."
mise exec -- kubectl rollout status statefulset/cockroachdb -n crdb-lab --timeout=180s
T_REC=$(date +%s.%N)
CRDB_REC_SEC=$(awk "BEGIN {printf \"%.2f\", $T_REC - $T_KILL}")

echo "=== Verifying CockroachDB Zero Data Loss ==="
mise exec -- kubectl exec write-sim -- cat /tmp/crdb_summary.json
echo ""
mise exec -- kubectl cp default/write-sim:/tmp/crdb_acked.txt /tmp/crdb_acked.txt
mise exec -- kubectl exec -i write-sim -- python3 - <<'PY' > /tmp/crdb_db.txt
import psycopg2
conn = psycopg2.connect(host="cockroachdb-public.crdb-lab.svc.cluster.local", port=26257, dbname="app", user="root", sslmode="disable", connect_timeout=5)
with conn.cursor() as cur:
    cur.execute("SELECT order_id || '|' || payload_md5 FROM crdb_orders ORDER BY order_id;")
    for (row,) in cur:
        print(row)
conn.close()
PY

BAD_MD5=$(mise exec -- kubectl exec -i write-sim -- python3 - <<'PY'
import psycopg2
conn = psycopg2.connect(host="cockroachdb-public.crdb-lab.svc.cluster.local", port=26257, dbname="app", user="root", sslmode="disable", connect_timeout=5)
with conn.cursor() as cur:
    cur.execute("SELECT count(*) FROM crdb_orders WHERE payload_md5 <> md5(payload);")
    print(cur.fetchone()[0])
conn.close()
PY
)

sort /tmp/crdb_acked.txt > /tmp/crdb_acked_sorted.txt
sort /tmp/crdb_db.txt > /tmp/crdb_db_sorted.txt
MISSING_CRDB=$(comm -23 /tmp/crdb_acked_sorted.txt /tmp/crdb_db_sorted.txt | wc -l)

echo "CockroachDB full 3/3 recovery: ${CRDB_REC_SEC}s"
echo "CockroachDB missing ACKed:     $MISSING_CRDB"
echo "CockroachDB corrupt MD5:       $BAD_MD5"

if [ "$MISSING_CRDB" -ne 0 ] || [ "$BAD_MD5" -ne 0 ]; then
  echo "FAIL: CockroachDB data loss or corruption detected!"
  exit 1
fi
echo "PASS: Lab 4B CockroachDB verified!"
