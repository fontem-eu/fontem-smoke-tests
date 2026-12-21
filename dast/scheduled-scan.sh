#!/bin/bash
# ─────────────────────────────────────────────────────────────
# Scheduled DAST scan — runs IN-CLUSTER, daily.
#
# Distinct from run-dast-scan.sh, which is the workstation entrypoint:
# that one drives both the fontem-web e2e suite and this repo's smoke
# suite, and needs both git checkouts on local disk. This one runs from
# the smoke-tests image, so it drives the suite it ships with. Less
# traffic, but it runs unattended and on a schedule — which is the whole
# point, since the last unattended run before this was 2026-06-15.
#
# ZAP is a long-lived Deployment here rather than a Job. That means no
# RBAC to create Jobs and no waiting for a pod to schedule; the session
# is reset with core/action/newSession at the start of every run, which
# is what a fresh Job would have given us anyway.
#
# Ends by writing the verdict into a ConfigMap, with the images it scanned.
# Every release to prod needs that verdict to be pass and under 3 days old
# (gitops promote.yml, the prod-release PR check). If this script dies, the
# report goes stale and releases stop — a broken scanner blocks releases
# instead of silently passing them.
# ─────────────────────────────────────────────────────────────
set -euo pipefail

ZAP="${ZAP_URL:-http://zap.fontem-dast.svc.cluster.local:8080}"
TARGET="${TARGET_URL:-https://fontem.dast.void42.internal}"
TARGET_CAPI="${TARGET_CAPI:-${TARGET}/capi}"
NS="${DAST_NAMESPACE:-fontem-dast}"
CM="${STATUS_CONFIGMAP:-dast-latest-report}"
WORK="${WORK_DIR:-/work}"
ASCAN_TIMEOUT="${ASCAN_TIMEOUT:-3600}"
STREAM_TIMEOUT="${STREAM_TIMEOUT:-900}"
ASCAN_STALL="${ASCAN_STALL:-300}"
PSCAN_TIMEOUT="${PSCAN_TIMEOUT:-600}"
# Traffic floor. The 2026-07-31 authenticated run produced 8,500+
# messages; the unauthenticated June run produced 151 and looked clean.
# 1500 sits well above "the suite barely started" and well below a
# healthy run, so it catches starvation without being brittle.
MIN_MESSAGES="${MIN_MESSAGES:-1500}"

log() { echo "[$(date -u +%H:%M:%S)] $*"; }

# shellcheck source=images.sh
. "$(dirname "$0")/images.sh"

mkdir -p "$WORK"

# ── One scan at a time ──────────────────────────────────────
# There is one ZAP, and the first thing a scan does is restart it, which
# kills any scan already using it. A scan started by hand can meet the
# scheduled one: the oldest running one carries on, any other leaves
# without touching ZAP.
OLDEST=$(kubectl -n "$NS" get pods -l dast/role=scan --field-selector=status.phase=Running \
    -o jsonpath='{range .items[*]}{.metadata.creationTimestamp} {.metadata.name}{"\n"}{end}' 2>/dev/null \
    | sort | head -1 | cut -d' ' -f2 || true)
if [ -n "$OLDEST" ] && [ "$OLDEST" != "${HOSTNAME:-}" ]; then
    log "Another scan is running ($OLDEST); leaving ZAP to it"
    exit 0
fi

# ── A fresh ZAP ──────────────────────────
# Every scan starts one. This Deployment is long-lived and its HTTP client leaks
# pooled connections: on 2026-11-04 its proxy threads had waited two hours for a
# connection while its API answered normally, so the next scan looked up but
# fetched nothing. Exits on shutdown, and the Deployment brings it back.
log "Restarting ZAP"
curl -sf --max-time 10 "$ZAP/JSON/core/action/shutdown/" >/dev/null 2>&1 || true
for _ in $(seq 1 24); do
    curl -sf --max-time 3 "$ZAP/JSON/core/view/version/" >/dev/null 2>&1 || break
    sleep 5
done

# ── Wait for ZAP ────────────────────────────────────────────
log "Waiting for ZAP at $ZAP"
for _ in $(seq 1 60); do
    V=$(curl -sf --max-time 5 "$ZAP/JSON/core/view/version/" 2>/dev/null \
        | python3 -c "import json,sys;print(json.load(sys.stdin)['version'])" 2>/dev/null || true)
    [ -n "${V:-}" ] && { log "ZAP $V ready"; break; }
    sleep 5
done
[ -n "${V:-}" ] || { log "FATAL: ZAP never became ready"; exit 1; }

# Fresh session — this Deployment is long-lived, so without it every run
# would inherit the previous run's alerts and the diff would be empty.
log "Starting a new ZAP session"
curl -sf --max-time 30 "$ZAP/JSON/core/action/newSession/?name=scan-$(date -u +%Y%m%d-%H%M)&overwrite=true" >/dev/null

# ── Scope: our host, and only our host ──────────────────────
#
# The suite drives a real browser, and the login page embeds
# Sign-in-with-Google. So accounts.google.com and ssl.gstatic.com flow
# through the proxy, and ZAP passively scanned them: the 2026-09-01
# report carried 25 instances across six alert types — "CSP: Wildcard
# Directive", "script-src unsafe-eval", "Strict-Transport-Security
# Header Not Set" and friends — every one of them a finding about
# GOOGLE's headers, not ours. They are not ours to fix, they are not
# ours to track, and actively probing a third party's sign-in endpoint
# is not something this scan should be doing at all.
#
# Restrict the context to the target and tell the passive scanner to
# stay in it. The active scan was already aimed at $TARGET_CAPI; this
# closes the passive side.
SCOPE_RE=$(python3 -c "import re,sys,urllib.parse;print(urllib.parse.quote(re.escape(sys.argv[1])+'.*'))" "$TARGET")
curl -sf --max-time 30 "$ZAP/JSON/context/action/includeInContext/?contextName=Default%20Context&regex=$SCOPE_RE" >/dev/null \
    || { log "FATAL: could not scope the ZAP context to $TARGET"; exit 1; }
curl -sf --max-time 30 "$ZAP/JSON/pscan/action/setScanOnlyInScope/?onlyInScope=true" >/dev/null \
    || { log "FATAL: could not restrict passive scanning to scope"; exit 1; }
log "Scope limited to $TARGET (passive scanning in-scope only)"

# Its API answering doesn't mean it can fetch anything. Say so in a minute, rather
# than spend the job's whole deadline on pages that time out.
curl -sk -o /dev/null --max-time 60 -x "$ZAP" "$TARGET/" \
    || { log "FATAL: ZAP cannot fetch $TARGET through its proxy"; exit 1; }

# ── What this scan is a scan of ─────────────────────────────
# Recorded in the report (images.sh). Read again before publishing: if
# dast changed in between, the scan saw a mix and the report says so.
IMAGES_START=$(dast_images)
SCANNER=$(scanner_image || true)
log "Scanning images: ${IMAGES_START//,/ }"
log "Scanner: ${SCANNER:-<unknown>}"

# ── Traffic: drive the smoke suite through the proxy ────────
log "Ensuring test users exist"
for U in '{"email":"researcher@fontem.eu","password":"TestPass123!","name":"Test User"}' \
         '{"email":"fuzz@example.com","password":"FuzzPass123!","name":"Fuzz"}'; do
    curl -sf -k -X POST "$TARGET_CAPI/auth/register" -H 'Content-Type: application/json' \
         -d "$U" >/dev/null 2>&1 || true
done

log "Running smoke suite through the ZAP proxy (passive scan)"
# `|| true` on purpose: a failing assertion still generated the traffic
# we are here to scan. Test health is the e2e gate's job, not this one's.
#
# The whole output is kept, not tail -5. When the suite dies early the
# scan is starved of traffic, and the reason is in the lines tail -5
# throws away — the first run in-cluster reported "72 did not run" and
# there was nothing left in the log to say why.
BASE_URL="$TARGET" PLAYWRIGHT_PROXY="$ZAP" \
    npx playwright test --project=chromium --grep-invert "ASSIST" \
    > "$WORK/playwright.log" 2>&1 || true
tail -40 "$WORK/playwright.log" || true

# The installed browser extension, against this environment. Not through ZAP:
# all four tests failed there (dast-release-11021858) and passed run directly, and
# an extension only opens the /ask page the suite above already sends through it.
# A check like the suite, so it says what happened and decides nothing here.
log "Running the browser extension tests (not through ZAP)"
BASE_URL="$TARGET" npx playwright test --project=extensions --reporter=list \
    > "$WORK/extensions.log" 2>&1 || true
tail -14 "$WORK/extensions.log" || true

# A scan is only as good as the traffic it saw. ZAP finding nothing
# because the suite never exercised the app is not a clean bill of
# health, and it must not be allowed to read as one.
MSGS=$(curl -s --max-time 10 "$ZAP/JSON/core/view/numberOfMessages/" \
       | python3 -c "import json,sys;print(json.load(sys.stdin).get('numberOfMessages','0'))" 2>/dev/null || echo 0)
log "ZAP saw $MSGS messages (floor: $MIN_MESSAGES)"
if [ "$MSGS" -lt "$MIN_MESSAGES" ]; then
    log "::error:: only $MSGS messages — the suite did not exercise the app"
    log "Last 40 lines of the suite output are above. Not publishing a verdict:"
    log "a PASS from a starved scan is worse than no scan at all."
    exit 1
fi

# ── Passive drain (bounded + stall-aware, same as run-dast-scan.sh) ──
log "Draining the passive scan queue"
START=$(date +%s); LAST=""; STALL=0
while true; do
    [ $(( $(date +%s) - START )) -gt "$PSCAN_TIMEOUT" ] && { log "passive timeout — proceeding"; break; }
    RAW=$(curl -s --max-time 10 "$ZAP/JSON/pscan/view/recordsToScan/" || echo '{}')
    R=$(echo "$RAW" | python3 -c "import json,sys;print(json.load(sys.stdin).get('recordsToScan','?'))" 2>/dev/null || echo "?")
    [ "$R" = "0" ] && break
    if [ "$R" = "$LAST" ]; then
        STALL=$((STALL+1)); [ "$STALL" -ge 12 ] && { log "passive stalled at $R — proceeding"; break; }
    else STALL=0; fi
    LAST="$R"; sleep 5
done

# ── Active scan ─────────────────────────────────────────────
# In two parts, because of the answers that are streamed (text/event-stream).
# ZAP does not read such a body, and never gives its connection back: once
# they are all taken, every attack waits for a free one for good. That is what
# kept every scan at 45-54% "until the time limit": on 2026-12-21 the last
# request went out 37 minutes into the scan, and none in the 30 after it. So
# everything else is attacked first, to the end, and the streams last, until
# ZAP runs out of connections.
# The trial of 2026-12-21: everything else, 158,933 requests in 35 minutes
# (ASCAN_TIMEOUT 3600); the streams, 55% before ZAP stopped sending 8 minutes
# in (ASCAN_STALL 300, STREAM_TIMEOUT 900). The whole scan took 71 minutes.
STREAMS="${TARGET_CAPI}/(ask/stream|assist/chat/stream|assist/turns/[^/?]+/events|answers/[^/?]+/revise|live)([?].*)?"

# only_attack <regex of what to leave out>
only_attack() {
    curl -sf --max-time 30 "$ZAP/JSON/ascan/action/clearExcludedFromScan/" >/dev/null
    curl -sf --max-time 30 -G "$ZAP/JSON/ascan/action/excludeFromScan/" --data-urlencode "regex=$1" >/dev/null
}

# attack <limit in seconds>: a scan of TARGET_CAPI to its end, or until the
# limit, or until ZAP has sent nothing for ASCAN_STALL. RESULT says which.
attack() {
    local limit=$1 raw sid start now state progress=0 requests=0 last=-1 moved
    # curl -sf yields an EMPTY body on an HTTP error, so an unguarded
    # json.load here dies with a decoder traceback that says nothing about
    # what ZAP actually objected to. It failed exactly this way on the first
    # in-cluster run — "url_not_found: URL Not Found in the Scan Tree",
    # invisible behind a JSONDecodeError.
    raw=$(curl -s --max-time 30 "$ZAP/JSON/ascan/action/scan/?url=${TARGET_CAPI}&recurse=true&inScopeOnly=false" || echo '')
    sid=$(echo "$raw" | python3 -c "import json,sys;print(json.load(sys.stdin)['scan'])" 2>/dev/null || echo '')
    if [ -z "$sid" ]; then
        log "::error:: ZAP refused to start the active scan against $TARGET_CAPI"
        log "ZAP said: ${raw:-<empty response>}"
        exit 1
    fi
    start=$(date +%s); moved=$start
    while true; do
        raw=$(curl -s --max-time 10 "$ZAP/JSON/ascan/view/scans/" || echo '{}')
        state=$(echo "$raw" | SID="$sid" python3 -c '
import json, os, sys
scans = json.load(sys.stdin).get("scans")
mine = [s for s in scans or [] if s["id"] == os.environ["SID"]]
print("%(state)s %(progress)s %(reqCount)s" % mine[0] if mine else "gone" if scans == [] else "unknown")' 2>/dev/null || echo unknown)
        # A scan that VANISHES is not a scan at 0%. If ZAP restarts, the scan
        # is gone. Read as "0%", that was once 5 minutes of "active scan 0%"
        # after an OOM, on course to publish a verdict from a scan that had
        # died. Fail instead.
        if [ "$state" = gone ]; then
            log "::error:: active scan $sid disappeared — ZAP restarted mid-scan"
            log "Check: kubectl -n $NS describe pod -l app=zap | grep -i oom"
            log "Not publishing a verdict from a scan that did not finish."
            exit 1
        fi
        now=$(date +%s)
        [ "$state" = unknown ] || read -r state progress requests <<< "$state"
        if [ "$state" = FINISHED ]; then
            RESULT="complete, $requests requests in $(( (now - start) / 60 )) minutes"
            break
        fi
        [ "$requests" = "$last" ] || { last=$requests; moved=$now; }
        if [ $((now - moved)) -ge "$ASCAN_STALL" ]; then
            RESULT="partial, stuck at ${progress}% after $requests requests"
        elif [ $((now - start)) -ge "$limit" ]; then
            RESULT="partial, ${progress}% in $((limit / 60)) minutes"
        else
            log "active scan ${progress}%, $requests requests"
            sleep 15
            continue
        fi
        # Grade what there is, and say how much that is.
        curl -s --max-time 30 "$ZAP/JSON/ascan/action/stop/?scanId=${sid}" >/dev/null || true
        break
    done
}

log "Active scan against $TARGET_CAPI"
only_attack "$STREAMS"
attack "$ASCAN_TIMEOUT"
ACTIVE=$RESULT
log "Active scan: $ACTIVE"
only_attack "(?!${STREAMS}\$).*"
attack "$STREAM_TIMEOUT"
STREAMED=$RESULT
log "Active scan of the streamed answers: $STREAMED"

# ── Parse, diff, verdict ────────────────────────────────────
log "Fetching alerts"
curl -sf --max-time 120 "$ZAP/JSON/alert/view/alerts/?baseurl=${TARGET}&start=0&count=10000" \
     -o "$WORK/alerts.json"

# The previous run's summary is the diff baseline. Pulled from the
# ConfigMap so history survives this pod.
kubectl -n "$NS" get configmap "$CM" -o jsonpath='{.data.dast-summary\.json}' \
    > "$WORK/previous.json" 2>/dev/null || true
[ -s "$WORK/previous.json" ] || rm -f "$WORK/previous.json"

log "Parsing"
set +e
python3 "$(dirname "$0")/parse-report.py" \
    --alerts "$WORK/alerts.json" \
    --ignore "$(dirname "$0")/dast-ignore.yaml" \
    ${PREV:+} $( [ -f "$WORK/previous.json" ] && echo "--previous $WORK/previous.json" ) \
    --out-dir "$WORK"
VERDICT=$?
set -e
log "Parser verdict exit=$VERDICT"

# ── Which images the verdict covers ─────────────────────────
IMAGES_END=$(dast_images)
if [ "$IMAGES_END" = "$IMAGES_START" ]; then
    SCANNED="$IMAGES_START"
else
    SCANNED="mixed"
    log "dast changed during the scan; the report records it as mixed"
    log "  at the start: ${IMAGES_START//,/ }"
    log "  at the end:   ${IMAGES_END//,/ }"
fi
{
    echo
    echo "**Scanned images:** ${SCANNED//,/, }"
    echo
    echo "**Scanner:** ${SCANNER:-unknown}"
    echo
    echo "**Active scan:** $ACTIVE"
    echo
    echo "**Active scan of the streamed answers:** $STREAMED"
} >> "$WORK/dast-summary.md"

# ── Publish ─────────────────────────────────────────────────
# Written whether the verdict passed or failed — the gate needs to see a
# FAIL, and a missing ConfigMap is indistinguishable from a scan that
# never ran. Data and annotations in one write, so a reader never pairs
# this verdict with the previous scan's images.
log "Publishing to configmap $NS/$CM"
kubectl -n "$NS" create configmap "$CM" \
    --from-file=dast-summary.json="$WORK/dast-summary.json" \
    --from-file=dast-summary.md="$WORK/dast-summary.md" \
    --dry-run=client -o yaml \
  | kubectl annotate --local -f - -o yaml \
    "dast/completed-at=$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    "dast/verdict=$( [ "$VERDICT" -eq 0 ] && echo pass || echo fail )" \
    "dast/scanned-images=$SCANNED" \
    "dast/scanner-image=${SCANNER:-unknown}" \
    "dast/active-scan=$ACTIVE" \
    "dast/active-scan-streams=$STREAMED" \
  | kubectl apply -f - >/dev/null

log "Done — verdict=$( [ "$VERDICT" -eq 0 ] && echo pass || echo fail )"
# Exit non-zero on a failing verdict so the Job shows as Failed and the
# scan itself is visible in `kubectl get jobs`, not just in the ConfigMap.
exit "$VERDICT"
