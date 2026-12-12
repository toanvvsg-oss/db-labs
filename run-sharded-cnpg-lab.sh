#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

echo "=== Lab 4A: 2-Shard CloudNativePG Throughput & Blast-Radius Test ==="
mise exec -- kubectl apply -f sharded-cnpg.yaml
mise exec -- kubectl wait --for=condition=Ready cluster/pg-shard-1 -n sharded-cnpg --timeout=240s
mise exec -- kubectl wait --for=condition=Ready cluster/pg-shard-2 -n sharded-cnpg --timeout=240s
mise exec -- kubectl wait --for=condition=Ready pod/write-sim --timeout=60s

S1_PASS=$(mise exec -- kubectl get secret pg-shard-1-app -n sharded-cnpg -o jsonpath='{.data.password}' | base64 -d)
S2_PASS=$(mise exec -- kubectl get secret pg-shard-2-app -n sharded-cnpg -o jsonpath='{.data.password}' | base64 -d)

echo "Initializing shard_orders table on pg-shard-1 and pg-shard-2..."
mise exec -- kubectl exec -i write-sim -- env S1_PASS="$S1_PASS" S2_PASS="$S2_PASS" python3 - <<'PY'
import os, psycopg2

for host, pw in [
    ("pg-shard-1-rw.sharded-cnpg.svc.cluster.local", os.environ["S1_PASS"]),
    ("pg-shard-2-rw.sharded-cnpg.svc.cluster.local", os.environ["S2_PASS"]),
]:
    conn = psycopg2.connect(host=host, port=5432, dbname="app", user="app", password=pw, connect_timeout=3)
    conn.autocommit = True
    with conn.cursor() as cur:
        cur.execute("""
            CREATE TABLE IF NOT EXISTS shard_orders (
                order_id BIGINT PRIMARY KEY,
                tenant_id INT NOT NULL,
                payload TEXT NOT NULL,
                payload_md5 TEXT NOT NULL
            );
            TRUNCATE TABLE shard_orders;
        """)
    conn.close()
print("Tables initialized on both shards.")
PY

echo "=== Part 4A.1: 16-Thread Sharded Write Throughput (15s, tenant_id % 2 routing) ==="
mise exec -- kubectl exec -i write-sim -- env S1_PASS="$S1_PASS" S2_PASS="$S2_PASS" python3 - <<'PY'
import os, time, hashlib, threading, psycopg2

DUR = 15.0
stop_ev = threading.Event()
stats = {1: {"ok": 0, "err": 0, "lat": []}, 2: {"ok": 0, "err": 0, "lat": []}}
locks = {1: threading.Lock(), 2: threading.Lock()}

def worker(wid):
    shard = 1 if (wid % 2 == 0) else 2
    host = f"pg-shard-{shard}-rw.sharded-cnpg.svc.cluster.local"
    pw = os.environ[f"S{shard}_PASS"]
    conn = psycopg2.connect(host=host, port=5432, dbname="app", user="app", password=pw, connect_timeout=3)
    conn.autocommit = True
    cur = conn.cursor()
    seq = 0
    while not stop_ev.is_set():
        seq += 1
        oid = wid * 1_000_000 + seq
        payload = f"sh{shard}-w{wid}-s{seq}"
        md5 = hashlib.md5(payload.encode()).hexdigest()
        t0 = time.perf_counter()
        try:
            cur.execute("INSERT INTO shard_orders(order_id, tenant_id, payload, payload_md5) VALUES (%s, %s, %s, %s)", (oid, wid, payload, md5))
            dt = (time.perf_counter() - t0) * 1000.0
            with locks[shard]:
                stats[shard]["ok"] += 1
                stats[shard]["lat"].append(dt)
        except Exception:
            with locks[shard]:
                stats[shard]["err"] += 1
    cur.close()
    conn.close()

threads = [threading.Thread(target=worker, args=(i,)) for i in range(16)]
t_start = time.perf_counter()
for t in threads: t.start()
time.sleep(DUR)
stop_ev.set()
for t in threads: t.join()
elapsed = time.perf_counter() - t_start

total_ok = stats[1]["ok"] + stats[2]["ok"]
all_lat = stats[1]["lat"] + stats[2]["lat"]
avg_lat = sum(all_lat) / len(all_lat) if all_lat else 0.0
print(f"SHARD1_OK={stats[1]['ok']} SHARD1_TPS={stats[1]['ok']/elapsed:.1f} ERR={stats[1]['err']}")
print(f"SHARD2_OK={stats[2]['ok']} SHARD2_TPS={stats[2]['ok']/elapsed:.1f} ERR={stats[2]['err']}")
print(f"COMBINED_OK={total_ok} COMBINED_TPS={total_ok/elapsed:.1f} AVG_LATENCY_MS={avg_lat:.2f}")
PY

echo ""
echo "=== Part 4A.2: Blast-Radius Isolation & Failover (Kill pg-shard-1 primary, keep pg-shard-2 running) ==="
mise exec -- kubectl exec -i write-sim -- env S1_PASS="$S1_PASS" S2_PASS="$S2_PASS" python3 - <<'PY'
import os, psycopg2
for shard in (1, 2):
    conn = psycopg2.connect(host=f"pg-shard-{shard}-rw.sharded-cnpg.svc.cluster.local", port=5432, dbname="app", user="app", password=os.environ[f"S{shard}_PASS"], connect_timeout=3)
    conn.autocommit = True
    with conn.cursor() as cur: cur.execute("TRUNCATE TABLE shard_orders;")
    conn.close()
PY

# Launch 8 background writers (4 on shard 1, 4 on shard 2) inside write-sim
mise exec -- kubectl exec -i write-sim -- env S1_PASS="$S1_PASS" S2_PASS="$S2_PASS" sh -s <<'SH_EOF'
rm -f /tmp/sh_stop /tmp/sh_summary.json /tmp/sh_acked_1.txt
cat <<'PY' > /tmp/sh_chaos.py
import os, time, json, hashlib, threading, psycopg2

s1_pw = os.environ["S1_PASS"]
s2_pw = os.environ["S2_PASS"]
results = {1: {"acked": [], "err": 0}, 2: {"acked": [], "err": 0}}
locks = {1: threading.Lock(), 2: threading.Lock()}

def connect(shard):
    pw = s1_pw if shard == 1 else s2_pw
    return psycopg2.connect(host=f"pg-shard-{shard}-rw.sharded-cnpg.svc.cluster.local", port=5432, dbname="app", user="app", password=pw, connect_timeout=2)

def worker(wid):
    shard = 1 if wid < 4 else 2
    conn = None
    seq = 0
    while not os.path.exists("/tmp/sh_stop"):
        seq += 1
        oid = wid * 1_000_000 + seq
        payload = f"chaos-sh{shard}-w{wid}-s{seq}"
        md5 = hashlib.md5(payload.encode()).hexdigest()
        try:
            if conn is None or conn.closed:
                conn = connect(shard)
                conn.autocommit = True
            with conn.cursor() as cur:
                cur.execute("INSERT INTO shard_orders(order_id, tenant_id, payload, payload_md5) VALUES (%s, %s, %s, %s)", (oid, wid, payload, md5))
            with locks[shard]:
                results[shard]["acked"].append((oid, md5))
        except Exception:
            with locks[shard]:
                results[shard]["err"] += 1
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

with open("/tmp/sh_acked_1.txt", "w") as f:
    for oid, md5 in sorted(results[1]["acked"]):
        f.write(f"{oid}|{md5}\n")

with open("/tmp/sh_summary.json", "w") as f:
    json.dump({
        "shard1_acked": len(results[1]["acked"]),
        "shard1_err": results[1]["err"],
        "shard2_acked": len(results[2]["acked"]),
        "shard2_err": results[2]["err"],
    }, f)
PY
nohup env S1_PASS="$S1_PASS" S2_PASS="$S2_PASS" python3 /tmp/sh_chaos.py >/tmp/sh_chaos.out 2>&1 &
echo $! > /tmp/sh_chaos.pid
SH_EOF

sleep 4
S1_PRI=$(mise exec -- kubectl get cluster pg-shard-1 -n sharded-cnpg -o jsonpath='{.status.currentPrimary}')
echo "Force-killing pg-shard-1 primary: $S1_PRI (leaving pg-shard-2 completely untouched)..."
T_KILL=$(date +%s.%N)
mise exec -- kubectl delete pod "$S1_PRI" -n sharded-cnpg --force --grace-period=0

NEW_S1_PRI="$S1_PRI"
for _ in $(seq 1 120); do
  CUR=$(mise exec -- kubectl get cluster pg-shard-1 -n sharded-cnpg -o jsonpath='{.status.currentPrimary}')
  if [ -n "$CUR" ] && [ "$CUR" != "$S1_PRI" ]; then
    NEW_S1_PRI="$CUR"
    break
  fi
  sleep 0.5
done
T_PROM=$(date +%s.%N)
SHARD1_RTO=$(awk "BEGIN {printf \"%.2f\", $T_PROM - $T_KILL}")
echo "pg-shard-1 new primary: $NEW_S1_PRI promoted in ${SHARD1_RTO}s"

sleep 6
mise exec -- kubectl exec write-sim -- touch /tmp/sh_stop
sleep 2

echo "=== Verifying Blast-Radius Isolation & Zero Data Loss ==="
mise exec -- kubectl exec write-sim -- cat /tmp/sh_summary.json
echo ""
mise exec -- kubectl cp default/write-sim:/tmp/sh_acked_1.txt /tmp/sh_acked_1.txt
mise exec -- kubectl exec -n sharded-cnpg "$NEW_S1_PRI" -- psql -q -U postgres -d app -Atc "SELECT order_id || '|' || payload_md5 FROM shard_orders ORDER BY order_id;" | sort > /tmp/sh_db_1.txt
sort /tmp/sh_acked_1.txt > /tmp/sh_acked_1_sorted.txt
MISSING_S1=$(comm -23 /tmp/sh_acked_1_sorted.txt /tmp/sh_db_1.txt | wc -l)
BAD_MD5_S1=$(mise exec -- kubectl exec -n sharded-cnpg "$NEW_S1_PRI" -- psql -q -U postgres -d app -Atc "SELECT count(*) FROM shard_orders WHERE payload_md5 <> md5(payload);")
S2_ERR=$(mise exec -- kubectl exec write-sim -- python3 -c 'import json; print(json.load(open("/tmp/sh_summary.json"))["shard2_err"])')

echo "Shard 1 failover RTO:    ${SHARD1_RTO}s"
echo "Shard 1 missing ACKed:   $MISSING_S1"
echo "Shard 1 corrupt MD5:     $BAD_MD5_S1"
echo "Shard 2 failed writes:   $S2_ERR (expected: 0 -> 100% isolated!)"

if [ "$MISSING_S1" -ne 0 ] || [ "$BAD_MD5_S1" -ne 0 ] || [ "$S2_ERR" -ne 0 ]; then
  echo "FAIL: Shard test failed!"
  exit 1
fi
echo "PASS: Lab 4A 2-Shard CNPG verified!"
