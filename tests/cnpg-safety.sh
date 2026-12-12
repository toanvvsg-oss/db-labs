#!/usr/bin/env bash
# Offline checks only. Every kind and kubectl call is mocked.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "${ROOT}/postgres-cnpg/lib/common.sh"

lab_tool() {
  case "$*" in
    'kubectl config current-context') printf '%s\n' "${MOCK_CONTEXT}" ;;
    'kind get kubeconfig --name cnpg-lab') printf 'canonical-kind-config\n' ;;
    'kubectl --context=kind-cnpg-lab config view '*)
      printf '%s\n' "${MOCK_IDENTITY}"
      ;;
    'kubectl --kubeconfig='*'config view '*)
      [ "$(cat "${2#*=}")" = canonical-kind-config ]
      printf '%s\n' 'https://127.0.0.1:49152|test-ca'
      ;;
    'kubectl --kubeconfig='*'get pods')
      [ "$3" = --context=kind-cnpg-lab ] && [ "$4" = --namespace=default ]
      [ "$(cat "${2#*=}")" = canonical-kind-config ]
      printf 'pinned context\n'
      ;;
    'kubectl --kubeconfig='*'create namespace existing '*)
      printf 'AlreadyExists\n' >&2
      return 1
      ;;
    'kubectl --kubeconfig='*'create namespace fresh '*)
      printf 'created-uid'
      ;;
    'kubectl --kubeconfig='*'delete --request-timeout=10s --raw=/api/v1/namespaces/fresh -f -')
      [ "$(cat)" = '{"apiVersion":"v1","kind":"DeleteOptions","preconditions":{"uid":"created-uid"}}' ]
      ;;
    *) printf 'Unexpected mocked command: %s\n' "$*" >&2; return 99 ;;
  esac
}

expect_failure() {
  if ( "$@" ) 2>/dev/null; then
    printf 'Expected failure: %s\n' "$*" >&2
    exit 1
  fi
}

MOCK_CONTEXT=remote-cluster
MOCK_IDENTITY='https://127.0.0.1:49152|test-ca'
expect_failure kctl get pods
expect_failure require_lab_context

MOCK_CONTEXT=kind-cnpg-lab
MOCK_IDENTITY='https://127.0.0.1:49152|wrong-ca'
expect_failure require_lab_context

MOCK_IDENTITY='https://127.0.0.1:49152|test-ca'
require_lab_context
MOCK_CONTEXT=remote-cluster
[ "$(kctl get pods)" = 'pinned context' ]
expect_failure kctl get pods --context=remote-cluster
expect_failure kctl get pods -shttps://other.test
expect_failure create_lab_namespace existing
[ "$(create_lab_namespace fresh)" = 'created-uid' ]
delete_lab_resource /api/v1/namespaces/fresh created-uid

expect_failure require_positive_count '  0' 'mock workload'
expect_failure require_positive_count '' 'mock workload'
require_positive_count '  4' 'mock workload'
expect_failure wait_for_primary_change pg-lab pg-lab-1 default 0

(
  get_primary() { printf 'pg-lab-2\n'; }
  lab_now() { printf '11.5\n'; }
  [ "$(wait_for_primary_change pg-lab pg-lab-1 default 1 10)" = 'pg-lab-2|1.50' ]
)

(
  kctl() {
    case "$*" in
      'exec write-sim '*'wc -l')
        printf '0\n'
        ;;
      'exec write-sim '*)
        :
        ;;
      'cp default/write-sim:'*)
        touch "$3"
        ;;
      'exec pg-lab-1 '*)
        printf '0\n'
        ;;
      *) return 99 ;;
    esac
  }
  expect_failure verify_checksummed_writes pg-lab-1 empty_test mock default
)

printf 'PASS: CNPG offline safety checks.\n'
