#!/usr/bin/env bash
# Shared helper library for CloudNativePG HA, PITR, Chaos, and Scaling labs.

LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PG_LAB_ROOT="$(cd "${LIB_DIR}/.." && pwd)"
MANIFESTS_DIR="${PG_LAB_ROOT}/manifests"
DOCS_DIR="${DOCS_DIR:-${PG_LAB_ROOT}/docs}"

PG_IMAGE="${PG_IMAGE:-docker.io/library/pg17-barman:17-bookworm}"
DEFAULT_CLUSTER=pg-lab
DEFAULT_NS=default
CNPG_LAB_CONTEXT=kind-cnpg-lab
CNPG_LAB_KUBECONFIG=""

log() {
  printf '[%s] %s\n' "$(date -u +%H:%M:%S)" "$*"
}

die() {
  printf '[ERROR] %s\n' "$*" >&2
  exit 1
}

# Run pinned lab tools via mise when configured.
lab_tool() {
  if command -v mise >/dev/null 2>&1 && [ -f "${PG_LAB_ROOT}/mise.toml" ]; then
    (cd "${PG_LAB_ROOT}" && mise exec -- "$@")
  else
    "$@"
  fi
}

require_lab_context() {
  local current local_config selected_identity local_identity identity_format
  current="$(lab_tool kubectl config current-context)" ||
    die "Could not read the current Kubernetes context."
  [ "${current}" = "${CNPG_LAB_CONTEXT}" ] ||
    die "Select the dedicated ${CNPG_LAB_CONTEXT} context before running this lab."

  local_config="$(lab_tool kind get kubeconfig --name cnpg-lab)" ||
    die "Could not get the local kind cluster cnpg-lab."
  [ -n "${local_config}" ] || die "Local kind returned an empty kubeconfig."

  identity_format='{.clusters[0].cluster.server}{"|"}{.clusters[0].cluster.certificate-authority-data}'
  selected_identity="$(lab_tool kubectl --context="${CNPG_LAB_CONTEXT}" config view --raw --minify --flatten -o "jsonpath=${identity_format}")" ||
    die "Could not read the selected kubeconfig identity."
  local_identity="$(lab_tool kubectl --kubeconfig=<(printf '%s\n' "${local_config}") config view --raw --minify --flatten -o "jsonpath=${identity_format}")" ||
    die "Could not read the local kind kubeconfig identity."
  case "${local_identity%%|*}" in
    https://127.0.0.1:*|https://localhost:*|https://\[::1\]:*) ;;
    *) die "The local kind API must use a loopback address." ;;
  esac
  [ -n "${local_identity#*|}" ] && [ "${selected_identity}" = "${local_identity}" ] ||
    die "The selected context does not match the local kind API address and CA."

  CNPG_LAB_KUBECONFIG="${local_config}"
}

kctl() {
  [ -n "${CNPG_LAB_KUBECONFIG}" ] || die "Call require_lab_context before using kctl."
  local arg
  for arg in "$@"; do
    case "${arg}" in
      --) break ;;
      --context|--context=*|--cluster|--cluster=*|--kubeconfig|--kubeconfig=*|--server|--server=*|-s|-s?*)
        die "Lab Kubernetes connection overrides are disabled."
        ;;
    esac
  done
  lab_tool kubectl --kubeconfig=<(printf '%s\n' "${CNPG_LAB_KUBECONFIG}") \
    --context="${CNPG_LAB_CONTEXT}" --namespace="${DEFAULT_NS}" "$@"
}

require_resource_absent() {
  local existing
  existing="$(kctl get "$@" --ignore-not-found -o name)" ||
    die "Could not check whether $* already exists."
  [ -z "${existing}" ] || die "Resource already exists: ${existing}."
}

create_lab_namespace() {
  local ns="$1" uid
  uid="$(kctl create namespace "${ns}" -o jsonpath='{.metadata.uid}')" ||
    die "Could not create fresh lab namespace ${ns}."
  [ -n "${uid}" ] || die "Could not identify the created namespace ${ns}."
  printf '%s\n' "${uid}"
}

delete_lab_resource() {
  local path="$1" uid="$2"
  [ -n "${uid}" ] || return 0
  # The API checks the UID atomically, including if a name was reused.
  kctl delete --request-timeout=10s --raw="${path}" -f - >/dev/null <<EOF
{"apiVersion":"v1","kind":"DeleteOptions","preconditions":{"uid":"${uid}"}}
EOF
}

lab_now() {
  python3 -c 'import time; print(time.time())'
}

require_positive_count() {
  [[ "$1" =~ ^[[:space:]]*[1-9][0-9]*[[:space:]]*$ ]] ||
    die "No ACKs observed for $2."
}

elapsed_sec() {
  local t_start="$1"
  local t_end="$2"
  awk "BEGIN {printf \"%.2f\", ${t_end} - ${t_start}}"
}

get_primary() {
  local cluster="${1:-${DEFAULT_CLUSTER}}"
  local ns="${2:-${DEFAULT_NS}}"
  local primary
  primary="$(kctl get cluster "${cluster}" -n "${ns}" --request-timeout=5s -o jsonpath='{.status.currentPrimary}')" ||
    return 1
  [ -n "${primary}" ] || return 1
  printf '%s\n' "${primary}"
}

get_standbys() {
  local cluster="${1:-${DEFAULT_CLUSTER}}"
  local ns="${2:-${DEFAULT_NS}}"
  kctl get pods -n "${ns}" -l "cnpg.io/cluster=${cluster},role=replica" \
    -o jsonpath='{.items[*].metadata.name}'
}

# Poll cluster.status.currentPrimary until it differs from old_primary.
# Outputs "<new_primary>|<elapsed_sec>" on stdout.
wait_for_primary_change() {
  local cluster="$1"
  local old_primary="$2"
  local ns="${3:-${DEFAULT_NS}}"
  local timeout_sec="${4:-120}"
  local t_start="${5:-}" deadline=$((SECONDS + timeout_sec)) cur
  [ -n "${old_primary}" ] || die "Cannot wait for a change from an empty primary."
  [ -n "${t_start}" ] || t_start="$(lab_now)"
  while [ "${SECONDS}" -lt "${deadline}" ]; do
    cur="$(get_primary "${cluster}" "${ns}" 2>/dev/null || true)"
    if [ -n "${cur}" ] && [ "${cur}" != "${old_primary}" ]; then
      printf '%s|%s\n' "${cur}" "$(elapsed_sec "${t_start}" "$(lab_now)")"
      return 0
    fi
    sleep 0.5
  done

  die "Cluster ${cluster} in ${ns} did not report a new primary from ${old_primary} within ${timeout_sec}s."
}

# Observe workload recovery on the new primary using the host observation clock.
wait_for_writer_ack() {
  local prefix="$1" pod="$2" t_start="$3" ns="${4:-${DEFAULT_NS}}"
  local ip ack deadline=$((SECONDS + 60))
  [ -n "${pod}" ] || die "Cannot check client recovery without a primary pod."
  while [ "${SECONDS}" -lt "${deadline}" ]; do
    ip="$(kctl get pod "${pod}" -n "${ns}" --request-timeout=5s -o jsonpath='{.status.podIP}' 2>/dev/null || true)"
    if [ -n "${ip}" ]; then
      ack="$(kctl exec write-sim -n "${ns}" --request-timeout=5s -- sh -c '
        cat "/tmp/$1"_acked_*.log 2>/dev/null |
          awk -F "|" -v ip="$2" '\''$4 == ip { print "acked"; exit }'\''
      ' sh "${prefix}" "${ip}" 2>/dev/null || true)"
      if [ "${ack}" = "acked" ]; then
        elapsed_sec "${t_start}" "$(lab_now)"
        return 0
      fi
    fi
    sleep 0.5
  done
  die "No client write ACK from ${pod} within the 60s observation window."
}

# Ensure the persistent client pod `write-sim` is Running & Ready.
ensure_write_sim() {
  local ns="${1:-${DEFAULT_NS}}"
  local pghost="${2:-pg-lab-rw}"
  local phase
  phase="$(kctl get pod write-sim -n "${ns}" --ignore-not-found -o jsonpath='{.status.phase}')" ||
    die "Could not check the write-sim pod."

  if [ -z "${phase}" ]; then
    cat <<EOF | kctl create -n "${ns}" -f -
apiVersion: v1
kind: Pod
metadata:
  name: write-sim
spec:
  restartPolicy: Never
  containers:
    - name: writer
      image: ${PG_IMAGE}
      imagePullPolicy: Never
      command: ["sleep", "86400"]
      env:
        - name: PGHOST
          value: ${pghost}
        - name: PGPORT
          value: "5432"
        - name: PGDATABASE
          value: app
        - name: PGUSER
          valueFrom:
            secretKeyRef:
              name: pg-lab-app
              key: username
        - name: PGPASSWORD
          valueFrom:
            secretKeyRef:
              name: pg-lab-app
              key: password
        - name: PGCONNECT_TIMEOUT
          value: "2"
EOF
  fi

  kctl wait --for=condition=Ready pod/write-sim -n "${ns}" --timeout=60s >/dev/null
}

# Initialize a standard checksummed test table in the `app` database via write-sim.
init_checksum_table() {
  local table_name="$1"
  local ns="${2:-${DEFAULT_NS}}"
  kctl exec write-sim -n "${ns}" -- psql -q -v ON_ERROR_STOP=1 -c "
    DROP TABLE IF EXISTS ${table_name};
    CREATE TABLE ${table_name} (
      worker_id INT NOT NULL,
      seq INT NOT NULL,
      payload TEXT NOT NULL,
      payload_md5 TEXT NOT NULL,
      server_addr INET DEFAULT inet_server_addr(),
      committed_at TIMESTAMPTZ DEFAULT clock_timestamp(),
      PRIMARY KEY (worker_id, seq)
    );
  "
}

# Launch N concurrent writers inside write-sim inserting MD5-checksummed rows.
# Args: <table_name> <workers> [payload_repeat=1] [log_prefix=sim] [sleep_sec=0] [ns=default]
start_checksum_writers() {
  local table_name="$1"
  local workers="$2"
  local payload_repeat="${3:-1}"
  local prefix="${4:-sim}"
  local sleep_sec="${5:-0}"
  local ns="${6:-${DEFAULT_NS}}"

  kctl exec -i write-sim -n "${ns}" -- sh -s "${table_name}" "${workers}" "${payload_repeat}" "${prefix}" "${sleep_sec}" <<'EOF'
set -eu
tbl="$1"
workers="$2"
rep="$3"
pfx="$4"
delay="$5"

rm -f "/tmp/${pfx}_acked_"*.log "/tmp/${pfx}_err_"*.log "/tmp/${pfx}_stop" "/tmp/${pfx}_pids"

cat <<'WORKER' > "/tmp/${pfx}_worker.sh"
#!/bin/sh
tbl="$1"; w="$2"; rep="$3"; pfx="$4"; delay="$5"
seq=1
while [ ! -f "/tmp/${pfx}_stop" ]; do
  seed="${pfx}-w${w}-s${seq}-$(date +%s%N)"
  sql="WITH d AS (SELECT repeat(md5('${seed}'), ${rep}) AS p) INSERT INTO ${tbl}(worker_id, seq, payload, payload_md5) SELECT ${w}, ${seq}, p, md5(p) FROM d RETURNING worker_id, seq, payload_md5, host(server_addr);"
  if out="$(PGOPTIONS="-c statement_timeout=4000" psql -q -v ON_ERROR_STOP=1 -Atc "${sql}" 2>/dev/null)"; then
    if [ -n "${out}" ]; then
      printf '%s|%s\n' "${out}" "$(date +%s.%N)" >> "/tmp/${pfx}_acked_${w}.log"
    fi
  else
    printf '%s|%s|%s\n' "${w}" "${seq}" "$(date +%s.%N)" >> "/tmp/${pfx}_err_${w}.log"
  fi
  seq=$((seq + 1))
  [ "${delay}" != "0" ] && sleep "${delay}"
done
WORKER
chmod +x "/tmp/${pfx}_worker.sh"

for w in $(seq 1 "${workers}"); do
  nohup "/tmp/${pfx}_worker.sh" "${tbl}" "${w}" "${rep}" "${pfx}" "${delay}" >"/tmp/${pfx}_worker_${w}.out" 2>&1 &
  echo "$!" >> "/tmp/${pfx}_pids"
done
EOF
}

count_acked_writers() {
  local prefix="${1:-sim}"
  local ns="${2:-${DEFAULT_NS}}"
  kctl exec write-sim -n "${ns}" -- sh -c "cat /tmp/${prefix}_acked_*.log 2>/dev/null | wc -l"
}

stop_checksum_writers() {
  local prefix="${1:-sim}"
  local ns="${2:-${DEFAULT_NS}}"
  kctl exec -i write-sim -n "${ns}" -- sh -s "${prefix}" <<'EOF'
pfx="$1"
touch "/tmp/${pfx}_stop"
if [ -f "/tmp/${pfx}_pids" ]; then
  for _ in $(seq 1 50); do
    alive=0
    while read -r pid; do
      [ -n "${pid}" ] && kill -0 "${pid}" 2>/dev/null && alive=1
    done < "/tmp/${pfx}_pids"
    [ "${alive}" -eq 0 ] && break
    sleep 0.1
  done
  while read -r pid; do
    [ -n "${pid}" ] && kill "${pid}" 2>/dev/null || true
  done < "/tmp/${pfx}_pids"
fi
EOF
}

# Compare client-ACKed rows against rows persisted on primary_pod and verify MD5 checksums.
verify_checksummed_writes() (
  local primary_pod="$1"
  local table_name="$2"
  local prefix="${3:-sim}"
  local ns="${4:-${DEFAULT_NS}}"

  local tmpdir
  tmpdir="$(mktemp -d)"
  trap 'rm -rf "${tmpdir}"' EXIT

  kctl exec write-sim -n "${ns}" -- sh -c "cat /tmp/${prefix}_acked_*.log 2>/dev/null | cut -d'|' -f1-3 > /tmp/${prefix}_acked_keys.txt"
  kctl exec write-sim -n "${ns}" -- sh -c "cat /tmp/${prefix}_err_*.log 2>/dev/null | wc -l" > "${tmpdir}/err_count.txt"
  kctl cp "${ns}/write-sim:/tmp/${prefix}_acked_keys.txt" "${tmpdir}/acked_keys.txt" >/dev/null
  LC_ALL=C sort -o "${tmpdir}/acked_keys.txt" "${tmpdir}/acked_keys.txt"

  kctl exec "${primary_pod}" -n "${ns}" -- psql -q -U postgres -d app -Atc \
    "SELECT worker_id || '|' || seq || '|' || payload_md5 FROM ${table_name};" | LC_ALL=C sort > "${tmpdir}/db_keys.txt"

  local bad_md5 acked_total db_total missing in_flight err_count
  bad_md5="$(kctl exec "${primary_pod}" -n "${ns}" -- psql -q -U postgres -d app -Atc \
    "SELECT count(*) FROM ${table_name} WHERE payload_md5 <> md5(payload);")"

  acked_total="$(wc -l < "${tmpdir}/acked_keys.txt")"
  db_total="$(wc -l < "${tmpdir}/db_keys.txt")"
  require_positive_count "${acked_total}" "${table_name}"
  missing="$(LC_ALL=C comm -23 "${tmpdir}/acked_keys.txt" "${tmpdir}/db_keys.txt" | wc -l)"
  in_flight="$(LC_ALL=C comm -13 "${tmpdir}/acked_keys.txt" "${tmpdir}/db_keys.txt" | wc -l)"
  err_count="$(tr -d '[:space:]' < "${tmpdir}/err_count.txt")"

  log "--- Integrity Report (${table_name} on ${primary_pod}) ---"
  printf '  ACKed writes (client):   %s\n' "${acked_total}"
  printf '  Rows on primary:         %s\n' "${db_total}"
  printf '  Missing ACKed writes:    %s\n' "${missing}"
  printf '  In-flight committed:     %s\n' "${in_flight}"
  printf '  Corrupted MD5 checksums: %s\n' "${bad_md5}"
  printf '  Outage-window errors:    %s\n' "${err_count}"

  kctl exec "${primary_pod}" -n "${ns}" -- psql -U postgres -d app -c "
    SELECT host(server_addr) AS server_ip, count(*) AS rows,
           pg_size_pretty(sum(octet_length(payload))) AS payload_bytes,
           min(committed_at) AS first_ts, max(committed_at) AS last_ts
    FROM ${table_name}
    GROUP BY server_addr
    ORDER BY first_ts;
  "

  if [ "${missing}" -ne 0 ] || [ "${bad_md5}" -ne 0 ]; then
    die "Integrity failure: missing=${missing}, corrupt=${bad_md5}"
  fi
)

# Resolve "<kind_node>|<cni_netns_path>" for a Running pod.
get_pod_netns() {
  local pod="$1"
  local ns="${2:-${DEFAULT_NS}}"
  local node netns
  node="$(kctl get pod "${pod}" -n "${ns}" -o jsonpath='{.spec.nodeName}' 2>/dev/null || true)"
  [ -n "${node}" ] || return 1
  lab_tool kind get nodes --name cnpg-lab | grep -Fxq -- "${node}" || return 1
  netns="$(docker exec "${node}" sh -c "POD_ID=\$(crictl pods --name '^${pod}\$' --state Ready -q | head -n 1); [ -n \"\${POD_ID}\" ] && crictl inspectp \"\${POD_ID}\" | grep -o '/var/run/netns/cni-[^\"]*' | head -n 1" 2>/dev/null || true)"
  [ -n "${netns}" ] || return 1
  printf '%s|%s\n' "${node}" "${netns}"
}

# Capture headless Chromium screenshot of Grafana dashboard into DOCS_DIR.
capture_grafana() {
  local filename="$1"
  local from_window="${2:-now-3m}"
  local out_path="${DOCS_DIR}/${filename}"
  local pf_port="${GRAFANA_PF_PORT:-13000}"

  if ! command -v chromium >/dev/null 2>&1; then
    log "Skipping screenshot (${filename}): chromium not installed."
    return 0
  fi

  mkdir -p "${DOCS_DIR}"
  sleep 6
  kctl port-forward -n monitoring svc/grafana "${pf_port}:3000" >/tmp/grafana-pf.log 2>&1 &
  local pf_pid=$!
  sleep 3

  chromium --headless --disable-gpu --no-sandbox \
    --window-size=1600,1000 --virtual-time-budget=10000 \
    --screenshot="${out_path}" \
    "http://127.0.0.1:${pf_port}/d/cnpg-lab?orgId=1&from=${from_window}&to=now&kiosk" \
    >/dev/null 2>&1 || true

  kill "${pf_pid}" 2>/dev/null || true
  wait "${pf_pid}" 2>/dev/null || true
  if [ -f "${out_path}" ]; then
    log "Saved Grafana screenshot: ${out_path}"
  else
    log "Warning: failed to capture ${out_path}"
  fi
}

print_replication_status() {
  local primary_pod="$1"
  local ns="${2:-${DEFAULT_NS}}"
  kctl exec "${primary_pod}" -n "${ns}" -- psql -U postgres -c "
    SELECT application_name, client_addr, state, sync_state,
           pg_wal_lsn_diff(sent_lsn, replay_lsn) AS replay_lag_bytes
    FROM pg_stat_replication;
  "
}
