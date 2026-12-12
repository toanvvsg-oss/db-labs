#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

get_pod_netns() {
  local pod="$1"
  local node
  node=$(mise exec -- kubectl get pod "$pod" -o jsonpath='{.spec.nodeName}' 2>/dev/null || true)
  if [ -z "$node" ]; then
    return 1
  fi
  local netns
  netns=$(docker exec "$node" sh -c "POD_ID=\$(crictl pods --name '^${pod}\$' --state Ready -q | head -n 1); [ -n \"\$POD_ID\" ] && crictl inspectp \"\$POD_ID\" | grep -o '/var/run/netns/cni-[^\"]*' | head -n 1" 2>/dev/null || true)
  if [ -z "$netns" ]; then
    return 1
  fi
  echo "$node|$netns"
}

cleanup() {
  set +e
  for p in pg-lab-1 pg-lab-2 pg-lab-3; do
    info=$(get_pod_netns "$p" 2>/dev/null || true)
    if [ -n "$info" ]; then
      node="${info%%|*}"
      netns="${info#*|}"
      docker exec "$node" nsenter --net="$netns" tc qdisc del dev eth0 root 2>/dev/null || true
      docker exec "$node" nsenter --net="$netns" iptables -F 2>/dev/null || true
    fi
  done
  mise exec -- kubectl annotate cluster pg-lab cnpg.io/fencedInstances- >/dev/null 2>&1 || true
  pkill -f "kubectl port-forward -n monitoring svc/grafana 13000:3000" 2>/dev/null || true
}
trap cleanup EXIT

capture_grafana() {
  local out_file="$1"
  local from_window="${2:-now-3m}"
  sleep 6
  mise exec -- kubectl port-forward -n monitoring svc/grafana 13000:3000 >/tmp/grafana-pf.log 2>&1 &
  local pf_pid=$!
  sleep 3
  chromium --headless --disable-gpu --no-sandbox --window-size=1600,1000 --virtual-time-budget=10000 \
    --screenshot="$out_file" "http://127.0.0.1:13000/d/cnpg-lab?orgId=1&from=${from_window}&to=now&kiosk" 2>/dev/null || true
  kill "$pf_pid" 2>/dev/null || true
  wait "$pf_pid" 2>/dev/null || true
  ls -lh "$out_file"
}

echo "=== Part 2A: Cross-AZ Artificial Latency (tc netem) on Synchronous Standbys ==="
mise exec -- kubectl wait --for=condition=Ready cluster/pg-lab --timeout=120s
mise exec -- kubectl wait --for=condition=Ready pod/write-sim --timeout=60s

# Ensure pgbench tables exist
if ! mise exec -- kubectl exec write-sim -- psql -q -Atc "SELECT 1 FROM pgbench_accounts LIMIT 1;" >/dev/null 2>&1; then
  mise exec -- kubectl exec write-sim -- pgbench -i -s 10 -q
fi

PRIMARY=$(mise exec -- kubectl get cluster pg-lab -o jsonpath='{.status.currentPrimary}')
STANDBYS=($(mise exec -- kubectl get pods -l cnpg.io/cluster=pg-lab,role=replica -o jsonpath='{.items[*].metadata.name}'))
S1="${STANDBYS[0]}"
S2="${STANDBYS[1]}"
echo "Primary: $PRIMARY | Standbys: $S1, $S2"

echo "--- 2A.1 Baseline (0ms added delay): pgbench -c 16 -j 8 -T 15 ---"
mise exec -- kubectl exec write-sim -- pgbench -c 16 -j 8 -T 15 | grep -E "tps =|latency average|number of transactions actually processed|number of failed transactions"

S1_INFO=$(get_pod_netns "$S1")
S2_INFO=$(get_pod_netns "$S2")
S1_NODE="${S1_INFO%%|*}"; S1_NETNS="${S1_INFO#*|}"
S2_NODE="${S2_INFO%%|*}"; S2_NETNS="${S2_INFO#*|}"

echo "--- 2A.2 Injecting 50ms egress delay on standbys ($S1, $S2) ---"
docker exec "$S1_NODE" nsenter --net="$S1_NETNS" tc qdisc replace dev eth0 root netem delay 50ms
docker exec "$S2_NODE" nsenter --net="$S2_NETNS" tc qdisc replace dev eth0 root netem delay 50ms
mise exec -- kubectl exec write-sim -- pgbench -c 16 -j 8 -T 15 | grep -E "tps =|latency average|number of transactions actually processed|number of failed transactions"

echo "--- 2A.3 Injecting 150ms egress delay on standbys ($S1, $S2) ---"
docker exec "$S1_NODE" nsenter --net="$S1_NETNS" tc qdisc replace dev eth0 root netem delay 150ms
docker exec "$S2_NODE" nsenter --net="$S2_NETNS" tc qdisc replace dev eth0 root netem delay 150ms
mise exec -- kubectl exec write-sim -- pgbench -c 16 -j 8 -T 15 | grep -E "tps =|latency average|number of transactions actually processed|number of failed transactions"

echo "Removing tc netem delay from standbys..."
docker exec "$S1_NODE" nsenter --net="$S1_NETNS" tc qdisc del dev eth0 root
docker exec "$S2_NODE" nsenter --net="$S2_NETNS" tc qdisc del dev eth0 root

capture_grafana "/home/toan/Dropbox/home-omarchy-docs/cnpg-lab2-latency.png" "now-3m"

echo ""
echo "=== Part 2B: Primary Network Partition (iptables) & CNPG Fencing ==="
PRIMARY=$(mise exec -- kubectl get cluster pg-lab -o jsonpath='{.status.currentPrimary}')
PRIMARY_IP=$(mise exec -- kubectl get pod "$PRIMARY" -o jsonpath='{.status.podIP}')
P_INFO=$(get_pod_netns "$PRIMARY")
P_NODE="${P_INFO%%|*}"; P_NETNS="${P_INFO#*|}"
echo "Target primary to partition: $PRIMARY ($PRIMARY_IP on $P_NODE)"

mise exec -- kubectl exec write-sim -- psql -q -v ON_ERROR_STOP=1 -c "
  CREATE TABLE IF NOT EXISTS chaos_partition_test (
    worker_id INT NOT NULL,
    seq INT NOT NULL,
    payload TEXT NOT NULL,
    payload_md5 TEXT NOT NULL,
    server_addr INET DEFAULT inet_server_addr(),
    committed_at TIMESTAMPTZ DEFAULT clock_timestamp(),
    PRIMARY KEY (worker_id, seq)
  );
  TRUNCATE TABLE chaos_partition_test;
"

echo "Starting 8 concurrent checksummed writers..."
mise exec -- kubectl exec -i write-sim -- sh <<'WORKER_EOF'
rm -f /tmp/chaos_acked_*.log /tmp/chaos_err_*.log /tmp/chaos_stop /tmp/chaos_pids
cat <<'INNER' > /tmp/run_chaos_worker.sh
#!/bin/sh
w="$1"
seq=1
while [ ! -f /tmp/chaos_stop ]; do
  payload="cw${w}-s${seq}-$(date +%s%N)"
  ts="$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)"
  if out="$(psql -q -v ON_ERROR_STOP=1 -Atc "INSERT INTO chaos_partition_test(worker_id, seq, payload, payload_md5) VALUES ($w, $seq, '$payload', md5('$payload')) RETURNING worker_id, seq, payload_md5, host(server_addr);" 2>/dev/null)"; then
    if [ -n "$out" ]; then
      echo "$out|$ts" >> "/tmp/chaos_acked_${w}.log"
    fi
  else
    echo "${w}|${seq}|$ts" >> "/tmp/chaos_err_${w}.log"
  fi
  seq=$((seq + 1))
done
INNER
chmod +x /tmp/run_chaos_worker.sh
for w in $(seq 1 8); do
  nohup /tmp/run_chaos_worker.sh "$w" >/tmp/chaos_worker_${w}.out 2>&1 &
  echo $! >> /tmp/chaos_pids
done
WORKER_EOF

sleep 4
PRE_ACKED=$(mise exec -- kubectl exec write-sim -- sh -c 'cat /tmp/chaos_acked_*.log 2>/dev/null | wc -l')
echo "Pre-partition ACKed writes: $PRE_ACKED"

echo "NETWORK-PARTITIONING primary $PRIMARY (dropping all non-loopback INPUT/OUTPUT packets)..."
T_PART=$(date +%s.%N)
docker exec "$P_NODE" nsenter --net="$P_NETNS" sh -c 'iptables -I INPUT 1 ! -i lo -j DROP && iptables -I OUTPUT 1 ! -o lo -j DROP'

NEW_PRIMARY="$PRIMARY"
for _ in $(seq 1 180); do
  CUR=$(mise exec -- kubectl get cluster pg-lab -o jsonpath='{.status.currentPrimary}')
  if [ -n "$CUR" ] && [ "$CUR" != "$PRIMARY" ]; then
    NEW_PRIMARY="$CUR"
    break
  fi
  sleep 0.5
done
T_PROM=$(date +%s.%N)
PART_FAILOVER_SEC=$(awk "BEGIN {printf \"%.2f\", $T_PROM - $T_PART}")
if [ "$NEW_PRIMARY" = "$PRIMARY" ]; then
  echo "ERROR: Primary did not fail over within 90s under partition!"
  exit 1
fi
NEW_PRIMARY_IP=$(mise exec -- kubectl get pod "$NEW_PRIMARY" -o jsonpath='{.status.podIP}')
echo "Failover triggered by partition! New primary: $NEW_PRIMARY ($NEW_PRIMARY_IP) in ${PART_FAILOVER_SEC}s"

sleep 5
echo "Stopping 8 writers..."
mise exec -- kubectl exec write-sim -- sh -c '
  touch /tmp/chaos_stop
  sleep 1
  if [ -f /tmp/chaos_pids ]; then
    while read -r pid; do kill "$pid" 2>/dev/null || true; done < /tmp/chaos_pids
  fi
'

echo "Healing network partition on old primary $PRIMARY..."
docker exec "$P_NODE" nsenter --net="$P_NETNS" iptables -F
mise exec -- kubectl wait --for=condition=Ready cluster/pg-lab --timeout=180s
T_HEAL=$(date +%s.%N)
TOTAL_HEAL_SEC=$(awk "BEGIN {printf \"%.2f\", $T_HEAL - $T_PART}")
echo "Cluster 3/3 Ready (no split-brain) in ${TOTAL_HEAL_SEC}s from partition!"

echo "Verifying data integrity on new primary ($NEW_PRIMARY)..."
mise exec -- kubectl exec write-sim -- sh -c 'cat /tmp/chaos_acked_*.log 2>/dev/null | cut -d"|" -f1-3 | sort > /tmp/chaos_acked_keys.txt'
mise exec -- kubectl exec write-sim -- sh -c 'cat /tmp/chaos_err_*.log 2>/dev/null | wc -l' > /tmp/chaos_err_count.txt
mise exec -- kubectl cp default/write-sim:/tmp/chaos_acked_keys.txt /tmp/chaos_acked_keys.txt

mise exec -- kubectl exec "$NEW_PRIMARY" -- psql -q -U postgres -d app -Atc "
  SELECT worker_id || '|' || seq || '|' || payload_md5 FROM chaos_partition_test;
" | sort > /tmp/chaos_db_keys.txt

BAD_CHECKSUMS=$(mise exec -- kubectl exec "$NEW_PRIMARY" -- psql -q -U postgres -d app -Atc "
  SELECT count(*) FROM chaos_partition_test WHERE payload_md5 <> md5(payload);
")
ACKED_TOTAL=$(wc -l < /tmp/chaos_acked_keys.txt)
DB_TOTAL=$(wc -l < /tmp/chaos_db_keys.txt)
MISSING_COUNT=$(comm -23 /tmp/chaos_acked_keys.txt /tmp/chaos_db_keys.txt | wc -l)
IN_FLIGHT=$(comm -13 /tmp/chaos_acked_keys.txt /tmp/chaos_db_keys.txt | wc -l)
ERR_COUNT=$(cat /tmp/chaos_err_count.txt)

echo "--- PARTITION TEST RESULTS ---"
echo "Partitioned primary:     $PRIMARY ($PRIMARY_IP)"
echo "Promoted primary:        $NEW_PRIMARY ($NEW_PRIMARY_IP)"
echo "Partition failover time: ${PART_FAILOVER_SEC}s"
echo "ACKed writes (client):   $ACKED_TOTAL"
echo "Rows on new primary:     $DB_TOTAL"
echo "Missing ACKed writes:    $MISSING_COUNT"
echo "In-flight committed:     $IN_FLIGHT"
echo "Corrupted checksums:     $BAD_CHECKSUMS"
echo "Failed write attempts:   $ERR_COUNT"

mise exec -- kubectl exec "$NEW_PRIMARY" -- psql -U postgres -d app -c "
  SELECT host(server_addr) AS server_ip, count(*) AS rows, min(committed_at) AS first_ts, max(committed_at) AS last_ts
  FROM chaos_partition_test
  GROUP BY server_addr
  ORDER BY first_ts;
"

mise exec -- kubectl exec "$NEW_PRIMARY" -- psql -U postgres -c "
  SELECT application_name, client_addr, state, sync_state, pg_wal_lsn_diff(sent_lsn, replay_lsn) AS lag_bytes
  FROM pg_stat_replication;
"

echo ""
echo "=== Part 2C: Explicit CNPG Fencing Verification ==="
FENCE_TARGET=$(mise exec -- kubectl get pods -l cnpg.io/cluster=pg-lab,role=replica -o jsonpath='{.items[0].metadata.name}')
echo "Fencing standby $FENCE_TARGET..."
mise exec -- kubectl annotate cluster pg-lab "cnpg.io/fencedInstances=[\"${FENCE_TARGET}\"]" --overwrite
sleep 8
echo "Fenced pod status & metric:"
mise exec -- kubectl get pod "$FENCE_TARGET"
mise exec -- kubectl get --raw "/api/v1/namespaces/default/pods/${FENCE_TARGET}:9187/proxy/metrics" 2>/dev/null | grep "cnpg_collector_fencing_on" || true
echo "Unfencing $FENCE_TARGET..."
mise exec -- kubectl annotate cluster pg-lab cnpg.io/fencedInstances-
mise exec -- kubectl wait --for=condition=Ready cluster/pg-lab --timeout=120s

capture_grafana "/home/toan/Dropbox/home-omarchy-docs/cnpg-lab2-partition.png" "now-3m"

if [ "$MISSING_COUNT" -ne 0 ] || [ "$BAD_CHECKSUMS" -ne 0 ]; then
  echo "FAIL: Data loss or corruption detected under network partition!"
  exit 1
fi
echo "PASS: Lab 2 Chaos & Split-Brain completed with zero data loss!"
