#!/bin/bash
# ─────────────────────────────────────────────────────────────
# Starts a DAST scan whenever dast runs images no report vouches for.
#
# Runs every few minutes as CronJob dast-scan-trigger in fontem-dast
# (gitops infra/dast.yaml). The owner's rule (2026-12-10): nothing reaches
# prod without a valid DAST report for it. gitops promote.yml waits for a
# passing report naming exactly the images it releases, and dast takes
# every testing deploy as it happens (gitops dast-follows-testing.yml), so
# each release needs a scan of its own. Promote only reads; starting scans
# is this namespace's own job.
#
# Each run decides one thing and exits:
#   - dast still rolling out          -> wait for the next run
#   - a scan running                  -> stop it if dast changed under it
#                                        (it would vouch for nothing), else wait
#   - the report covers what dast runs, with this scanner -> nothing to do
#   - MAX_ATTEMPTS scans of these images ended without a report -> give up
#     (promote fails on the same count, so nobody waits for a scan that
#     will not come)
#   - otherwise                       -> start a scan from cronjob/dast-scan
#
# DRY_RUN=1 says what it would do and changes nothing.
# ─────────────────────────────────────────────────────────────
set -euo pipefail

# shellcheck source=images.sh
. "$(dirname "$0")/images.sh"

NS="$DAST_NS"
CM="${STATUS_CONFIGMAP:-dast-latest-report}"
CRON="${SCAN_CRONJOB:-dast-scan}"
# How long the newest dast pod must have been up before a scan starts. The
# apps of one dast commit sync separately; a scan started between them
# would be stopped as soon as the second one rolls.
GRACE_SECONDS="${GRACE_SECONDS:-120}"
MAX_ATTEMPTS="${MAX_ATTEMPTS:-2}"
DRY_RUN="${DRY_RUN:-}"

log() { echo "[$(date -u +%H:%M:%S)] $*"; }
epoch() { date -u -d "$1" +%s; }

# ── Is dast settled? ────────────────────────────────────────
NEWEST=0
for d in $DAST_RELEASE_DEPLOYS; do
    read -r gen obs want upd ready avail <<<"$(kubectl -n "$NS" get deploy "$d" \
        -o jsonpath='{.metadata.generation} {.status.observedGeneration} {.spec.replicas} {.status.updatedReplicas} {.status.readyReplicas} {.status.availableReplicas}' 2>/dev/null || true)"
    if [ -z "${gen:-}" ]; then
        log "Deployment $d is missing; dast cannot be scanned for a release"
        exit 0
    fi
    if [ "$gen" != "${obs:-}" ] || [ "${want:-0}" != "${upd:-0}" ] \
       || [ "${want:-0}" != "${ready:-0}" ] || [ "${want:-0}" != "${avail:-0}" ]; then
        log "$d is rolling out; next run"
        exit 0
    fi
    PODS=$(kubectl -n "$NS" get pods -l "$(dast_selector "$d")" \
        -o jsonpath='{range .items[*]}{.metadata.creationTimestamp}{"\n"}{end}')
    if [ "$(printf '%s\n' "$PODS" | grep -c .)" -ne "${want:-0}" ]; then
        log "$d has old pods still terminating; next run"
        exit 0
    fi
    for t in $PODS; do
        e=$(epoch "$t"); [ "$e" -gt "$NEWEST" ] && NEWEST=$e
    done
done
AGE=$(( $(date -u +%s) - NEWEST ))
if [ "$AGE" -lt "$GRACE_SECONDS" ]; then
    log "dast changed ${AGE}s ago; waiting ${GRACE_SECONDS}s before scanning it"
    exit 0
fi

# ── A scan already running? ─────────────────────────────────
# Jobs of cronjob/dast-scan, scheduled or started here, still active.
RUNNING=$(kubectl -n "$NS" get jobs -o json | python3 -c '
import json, sys
cron = sys.argv[1]
for j in json.load(sys.stdin)["items"]:
    owners = j["metadata"].get("ownerReferences") or []
    if any(o.get("kind") == "CronJob" and o.get("name") == cron for o in owners) \
            and (j.get("status") or {}).get("active"):
        print(j["metadata"]["name"], j["status"].get("startTime", ""))
' "$CRON")
if [ -n "$RUNNING" ]; then
    while read -r job started; do
        if [ -n "$started" ] && [ "$NEWEST" -gt "$(epoch "$started")" ]; then
            log "Scan $job started before dast last changed: it would vouch for nothing. Stopping it."
            [ -n "$DRY_RUN" ] || kubectl -n "$NS" delete job "$job" --wait=false >/dev/null
        else
            log "Scan $job is running (since $started); next run"
        fi
    done <<<"$RUNNING"
    exit 0
fi

# ── Does the report already cover what dast runs? ───────────
CUR=$(dast_images)
# SCANNER_IMAGE: for a dry run from outside the cluster, where there is no
# pod of our own to read it from.
SCANNER="${SCANNER_IMAGE:-$(scanner_image || true)}"
case "$CUR" in
    *MISSING*) log "dast is missing a release workload ($CUR); not scanning"; exit 0 ;;
esac
if [ -z "$SCANNER" ]; then
    log "Cannot read this pod's own image, so cannot tell which scanner a report used"
    exit 1
fi
REPORT=$(kubectl -n "$NS" get configmap "$CM" -o json 2>/dev/null \
    | python3 -c 'import json,sys;a=json.load(sys.stdin)["metadata"].get("annotations") or {};print(a.get("dast/scanned-images",""));print(a.get("dast/scanner-image",""))' \
    || printf '\n\n')
REP_IMAGES=$(sed -n 1p <<<"$REPORT")
REP_SCANNER=$(sed -n 2p <<<"$REPORT")
if [ "$REP_IMAGES" = "$CUR" ] && [ "$REP_SCANNER" = "$SCANNER" ]; then
    log "The report covers what dast runs; nothing to do"
    exit 0
fi

# ── Scans of these images that ended without a report ───────
ENDED=$(kubectl -n "$NS" get jobs -o json | python3 -c '
import json, sys
images, scanner = sys.argv[1], sys.argv[2]
n = 0
for j in json.load(sys.stdin)["items"]:
    a = j["metadata"].get("annotations") or {}
    s = j.get("status") or {}
    if a.get("dast/images") == images and a.get("dast/scanner") == scanner \
            and (s.get("succeeded") or s.get("failed")):
        n += 1
print(n)
' "$CUR" "$SCANNER")
if [ "$ENDED" -ge "$MAX_ATTEMPTS" ]; then
    log "$ENDED scans of these images ended without a report; not starting another."
    log "Read them: kubectl -n $NS get jobs; kubectl -n $NS logs job/<name> -c scan"
    exit 0
fi

# ── Start one ───────────────────────────────────────────────
JOB="dast-on-change-$(date -u +%Y%m%d%H%M%S)"
log "dast runs ${CUR//,/ }"
log "Report covers ${REP_IMAGES:-nothing} (scanner ${REP_SCANNER:-unknown})"
if [ -n "$DRY_RUN" ]; then
    log "DRY_RUN: would start $JOB"
    exit 0
fi
kubectl -n "$NS" create job "$JOB" --from="cronjob/$CRON" >/dev/null
kubectl -n "$NS" annotate job "$JOB" "dast/images=$CUR" "dast/scanner=$SCANNER" >/dev/null
log "Started $JOB (attempt $((ENDED + 1)) of $MAX_ATTEMPTS for these images)"
