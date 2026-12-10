# DAST

The scan runs itself, from CronJob `dast-scan` in `fontem-dast`
(`gitops/infra/dast.yaml`). It drives the smoke suite through ZAP as a
proxy, runs an active scan against the API, applies `dast-ignore.yaml`,
and publishes a verdict to the `dast-latest-report` ConfigMap, together
with the exact images it scanned.

**Nothing reaches prod without a passing report for it** (owner,
2026-12-10). dast takes every testing deploy as it happens (gitops
`dast-follows-testing.yml`); `dast-scan-trigger` (every 5 minutes,
`scan-trigger.sh`) starts a scan whenever dast runs images, or a scanner,
that no report covers; gitops `promote.yml` waits for a passing report
whose `dast/scanned-images` names exactly the images it is releasing.
A release takes about an hour longer than the e2e gate for it.

What a report vouches for (`images.sh`): one `fontem/<repo>@sha256:<digest>`
per running container of fontem-api, fontem-community-api, fontem-web and
fontem-web-ssr, sorted, joined with `,`. If dast changed during the scan,
`dast/scanned-images` is `mixed` and the report vouches for nothing. The
same format is built from testing in gitops `.gitea/scripts/release-images.sh`;
change both together.

The scheduled run (every 3 days) still keeps the report fresh for the
PR check in `fontem-prod-release`, which gates changes people make there.

## Why a release waits

`kubectl -n fontem-dast logs -l dast/role=trigger --tail=20` says what the
trigger decided last. A scan of the same images that ends twice without a
report (starved, ZAP restarted, deadline) is not retried; promote fails on
the same count. Read the job's log, fix the cause, then run one by hand.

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
