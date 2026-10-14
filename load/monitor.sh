#!/usr/bin/env bash
# Sample what the load does to the cluster while a test runs: every 15 s,
# CPU and memory of every pod in the watched namespaces (by default staging,
# the shared stores staging reads and the model servers), plus node usage
# and restarts.
#
#   KUBECONFIG=... ./monitor.sh <out.tsv> [seconds]
#   NAMESPACES="fontem-prod" KUBECONFIG=... ./monitor.sh prod.tsv 2400
set -uo pipefail
OUT=${1:?out file}
SECS=${2:-1500}
end=$(( $(date +%s) + SECS ))
echo -e "time\tkind\tnamespace\tname\tcpu_m\tmem_mi\textra" > "$OUT"
while [ "$(date +%s)" -lt "$end" ]; do
  t=$(date -u +%H:%M:%S)
  for ns in ${NAMESPACES:-fontem-staging fontem-shared llm-service}; do
    kubectl top pod -n "$ns" --no-headers 2>/dev/null | while read -r name cpu mem; do
      echo -e "$t\tpod\t$ns\t$name\t${cpu%m}\t${mem%Mi}\t" >> "$OUT"
    done
    kubectl get pods -n "$ns" --no-headers 2>/dev/null | while read -r name ready status restarts rest; do
      echo -e "$t\tstatus\t$ns\t$name\t\t\t$status/$restarts" >> "$OUT"
    done
  done
  kubectl top node --no-headers 2>/dev/null | while read -r name cpu cpup mem memp; do
    echo -e "$t\tnode\t-\t$name\t${cpu%m}\t${mem%Mi}\t$cpup/$memp" >> "$OUT"
  done
  sleep 15
done
