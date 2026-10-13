#!/usr/bin/env bash
# Chaos beside a running load test: kill one pod of each staging service at
# intervals, the way a node hiccup or a bad deploy would. Staging runs one
# replica of most services (production two), so each kill is a real outage
# there; what matters is how fast it comes back and what users saw meanwhile.
#
#   KUBECONFIG=... ./chaos.sh [namespace] [first-delay-seconds] [gap-seconds]
set -euo pipefail
NS=${1:-fontem-staging}
FIRST=${2:-300}
GAP=${3:-150}
sleep "$FIRST"
for target in fontem-community-api fontem-api fontem-web fontem-moderation-worker fontem-community-api; do
  pod=$(kubectl -n "$NS" get pods -l "app=$target" -o name 2>/dev/null | head -1)
  echo "$(date -u +%H:%M:%S) killing $pod"
  kubectl -n "$NS" delete "$pod" --wait=false 2>/dev/null || true
  start=$(date +%s)
  until kubectl -n "$NS" rollout status "deploy/$target" --timeout=5s >/dev/null 2>&1; do sleep 2; done
  echo "$(date -u +%H:%M:%S) $target back after $(( $(date +%s) - start ))s"
  sleep "$GAP"
done
