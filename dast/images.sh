# shellcheck shell=bash
# Sourced by scheduled-scan.sh and scan-trigger.sh.
#
# What a DAST report vouches for: the images dast ran while it was scanned.
# gitops promote.yml releases to prod only with a passing report for exactly
# the images it is releasing (gitops .gitea/scripts/release-images.sh builds
# the same set from testing), so this format is a contract between the two:
#
#   one "fontem/<repo>@sha256:<64 hex>" per running container of the four
#   Deployments a prod release ships, sorted bytewise (LC_ALL=C), unique,
#   joined with ","
#
# A Deployment with no running pod contributes "MISSING:<name>", which can
# never match a release, so a broken dast vouches for nothing.

DAST_NS="${DAST_NAMESPACE:-fontem-dast}"
# Deployment name = image repository name for each of them.
DAST_RELEASE_DEPLOYS="fontem-api fontem-community-api fontem-web fontem-web-ssr"

# The pod selector of Deployment $1, as a label selector string.
dast_selector() {
    # shellcheck disable=SC2016  # a Go template, not shell
    kubectl -n "$DAST_NS" get deploy "$1" \
        -o go-template='{{range $k, $v := .spec.selector.matchLabels}}{{$k}}={{$v}},{{end}}' \
        2>/dev/null | sed 's/,$//'
}

# The image set described above.
dast_images() {
    local d sel found
    for d in $DAST_RELEASE_DEPLOYS; do
        sel="$(dast_selector "$d")"
        found=""
        if [ -n "$sel" ]; then
            found="$(kubectl -n "$DAST_NS" get pods -l "$sel" --field-selector=status.phase=Running \
                -o jsonpath='{range .items[*]}{range .status.containerStatuses[*]}{.imageID}{"\n"}{end}{end}' \
                | grep -oE "fontem/$d@sha256:[0-9a-f]{64}$" || true)"
        fi
        if [ -n "$found" ]; then echo "$found"; else echo "MISSING:$d"; fi
    done | LC_ALL=C sort -u | paste -sd, -
}

# The smoke-tests image this pod runs, as "fontem/fontem-smoke-tests@sha256:…":
# the scanner a report was made with. A new scanner (dast-ignore.yaml, the
# suite, this script) makes the old report stale.
scanner_image() {
    kubectl -n "$DAST_NS" get pod "${HOSTNAME:?}" \
        -o jsonpath='{range .status.containerStatuses[*]}{.imageID}{"\n"}{end}' \
        | grep -oE 'fontem/fontem-smoke-tests@sha256:[0-9a-f]{64}$' | head -1
}
