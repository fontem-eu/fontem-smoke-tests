# DAST

The scan runs itself, daily at 01:30 UTC, from CronJob `dast-scan` in
`fontem-dast` (`gitops/infra/dast.yaml`). It drives the smoke suite through
ZAP as a proxy, runs an active scan against the API, applies
`dast-ignore.yaml`, and publishes a verdict to the `dast-latest-report`
ConfigMap, with the images it scanned (`dast/scanned-images`, for
reading; `mixed` if dast changed during the scan).

**Every release to prod needs the latest report to have passed and to be
under 3 days old** (owner, 2026-12-10): gitops `promote.yml` checks it
before committing to `fontem-prod-release`, and the PR check there does
the same for changes people make. Scans are periodic, not per release.
dast takes every testing deploy as it happens (gitops
`dast-follows-testing.yml`), so the daily scan sees what testing runs.

One scan at a time: there is one ZAP, and every scan restarts it, so a scan
that finds another running (pods labelled `dast/role=scan`) leaves.

## When releases stop

- **"verdict 'fail'"**: read the summary (below), then fix the finding or
  re-triage it in `dast-ignore.yaml` with evidence, and run a scan.
- **"over 72h"**: the daily scan is not finishing. `kubectl -n fontem-dast
  get jobs | grep dast-scan`, read the last one's log (`-c scan`). A scan
  that ends without a verdict says why in its last lines (ZAP restarted,
  starved suite, deadline).

## Run one now

```
kubectl -n fontem-dast create job dast-now --from=cronjob/dast-scan
kubectl -n fontem-dast logs -f job/dast-now
```

## Read the last verdict

```
kubectl -n fontem-dast get cm dast-latest-report \
  -o jsonpath='{.metadata.annotations.dast/verdict}{"  "}{.metadata.annotations.dast/completed-at}'
kubectl -n fontem-dast get cm dast-latest-report -o jsonpath='{.data.dast-summary\.md}'
```

## Suppressing a false positive

Add a rule to `dast-ignore.yaml`. Every rule **must** carry a `reason` —
the parser rejects the file otherwise, so nothing gets silenced silently.
Include the evidence that made you conclude it is a false positive, not
just an assertion that it is one.

## Why the workstation script is gone

`run-dast-scan.sh`, `zap-cronjob.yaml` and `upload-zap-report.py` were
removed on 2026-08-01. They drove a CronJob suspended on `0 0 31 2 *` —
February 31st, a date that never arrives — which existed only as a
template for a human to run by hand. The last human did so on 2026-06-15
and nothing ran it after that. Nothing noticed for six weeks, because a
suspended CronJob and a working one look the same in `kubectl get cronjob`
until you read the schedule.

A scan nobody runs is worse than no scan: it reads as coverage.
