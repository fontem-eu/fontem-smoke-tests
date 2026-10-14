# Load tests (k6)

Can Dargle take 100 people at once? These tests answer that against
**staging**. They are never pointed at production.

## Who the users are

| Profile | Share | What they do |
|---|---|---|
| **Lurker** | 80% | Clicks around about once every 5 s, reading only. Each click replays the requests the browser sends when that page opens: a company profile is 6 calls, the home feed 7, a contract page 2. A visit starts with a cold load and lasts 6–15 clicks, then a new visitor takes the slot. Page weights favour what a newcomer from social media opens: feed, search, company and authority profiles, contracts. |
| **Social** | 15% | Reads the discussions on a few "hot" entities and writes: comments, replies, new discussions, voices, follows and the odd report. Every post goes through the moderation worker, and the user waits for the outcome the way the composer does. They post about 35 times an hour, above the platform's 20/hour cap, so some 429s are expected and counted apart. |
| **Data explorer** | 5% | Runs the queries an analyst (or the assistant on their behalf) would: searches, entity investigations, aggregates, and Data Studio Cypher and SQL. Some are country-wide aggregations. Now and then they ask the assistant, using the scripted test model (`mock-e2e`): the real assistant pipeline runs (tool calls against the live APIs, streaming, conversation storage) and only the words are faked, so no hosted-model tokens are spent. |

The request map behind the lurker comes from the SPA's code (`src/app.js`,
the views and the panels they mount). Re-derive it when pages change.

## Running

```bash
# once: accounts (registered and verified through the platform) and ids
cd load/data
python3 accounts.py          # 15 social + 5 explorer accounts on staging
python3 gather_ids.py        # real company/authority/contract/... ids -> ids-staging.json

# the test (k6 >= 1.0)
cd ../k6
PROFILE=smoke  k6 run main.js                       # 1 of each, 2 minutes
PROFILE=steady k6 run --out csv=steady.csv main.js  # 100 users, 15 minutes
PROFILE=spike  k6 run --out csv=spike.csv main.js   # 100 within 20 s, then 200

# beside a run
KUBECONFIG=... ../monitor.sh monitor.tsv 1200      # pod/node CPU, memory, restarts
KUBECONFIG=... ../chaos.sh fontem-staging 300 150  # kill one pod of each service in turn

# after
python3 ../analyze.py steady.csv                   # per request, per page, per minute
python3 ../data/cleanup.py                         # remove what the social users posted
```

`BASE_URL` selects another environment. The mixed profiles sign in and
write, so they run against non-production environments only.

### Readers only, against production (`PROFILE=capacity`)

The one run that may touch production: lurkers only, anonymous, read-only,
in steps of 50, 100, 200, 300, 400, 600, 800 and 1000 readers, 3 minutes
each (`CAP=` stops lower, `STEPS=`/`HOLD=` override). It stops itself once a
fifth of requests fail. Run it from a pod inside the cluster, aimed at the
web Service. Each simulated reader then sends its own `X-Forwarded-For`
(from 198.18.0.0/15), so the per-address limits apply per reader as they do
for real visitors, without changing any production limit. Through the public
URL that's impossible: Traefik replaces the header, and one load generator
is one visitor capped at 10 requests a second.

```bash
python3 load/data/gather_ids.py https://fontem.eu ids-prod.json   # public searches, paced
# in a pod on a dev node (k6 image), with load/k6 and load/data copied in:
PROFILE=capacity BASE_URL=http://fontem-web.fontem-prod.svc.cluster.local \
  HOST_HEADER=fontem.eu SPOOF_XFF=1 SHELL_ASSETS=1 IDS_FILE=ids-prod.json \
  EXCLUDE_PAGES="data quality" k6 run --out csv=/tmp/cap.csv.gz main.js
NAMESPACES=fontem-prod KUBECONFIG=... ./monitor.sh prod.tsv 2400
python3 load/analyze.py cap.csv.gz    # per-minute users, page p50/p95, fail %, Mbit/s
```

`SHELL_ASSETS=1` makes every new visitor download the app (index.html and
the scripts and styles it names), which is most of a first visit's bytes.
Traffic from inside the cluster never crosses the bastion and tunnel, so
measure that path separately (see the 2026-10-14 notes in the PR).
Staging's rate limits are raised for automation (`rateLimit` and
`rateLimitMultiplier` in gitops), so one load generator can stand in for 100
people. Production limits each IP to 10 req/s sustained (30 burst).

## Reading the results

The thresholds in `main.js` say what "holding" means:

| Users | Threshold |
|---|---|
| Lurkers | under 1% failed requests; 95% of page views complete in under 3 s |
| Social | under 2% failed; 95% of posts are checked within 15 s |
| Explorers | under 5% failed; 95% of assistant turns in under 60 s |

A run that crosses a threshold exits non-zero. `analyze.py` shows which
endpoint broke and when.
