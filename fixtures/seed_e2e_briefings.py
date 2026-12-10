"""Prepare the Briefings feature for the e2e gate, then materialise it.

Runs as an init container of the e2e Job (and of the DAST scan), in the
community-api image, before Playwright starts. First it makes sure its own
admin exists and the suite's fixed accounts are verified (PERSONAS). Then it
does three things, in order, and any of them failing fails the gate:

1. SEEDS A SYNTHETIC BRIEFING whose query invents its own rows.

   The obvious alternative was to write fake Contract and Authority nodes into
   the shared Neo4j. That was rejected: the shared graph is read by STAGING as
   well as testing, so invented awards would show up in a human-facing UI; the
   fixture would need credentials, a teardown, and protection from the ETL;
   and worst of all the assertions would be tied to real data that changes
   daily, which is how a promotion gate becomes flaky.

   A Cypher UNWIND over a literal list needs no graph at all. It is
   deterministic, dated relative to today so it always falls inside the
   runner's window, and it spans regions and magnitudes so the region filter
   and the volume ranking are both genuinely exercised. Every row says
   SMOKE TEST FIXTURE in its title, so nobody mistakes one for a finding.

2. RE-VALIDATES EVERY PUBLISHED QUERY, including the real ones.

   This is the part a fixture alone would miss. A fixture proves the pipeline
   works; it says nothing about whether `public-contracts` still matches the
   graph after somebody renames a property. Validation runs each query against
   the live stores and reports subscribable/not, so a real query that has
   quietly stopped matching fails the gate here — early, and with the check
   name that broke — instead of silently serving an empty feed.

3. RUNS THE FEED REFRESH, so feed_items has something in it when the browser
   arrives. Otherwise every UI assertion would be racing a 6-hourly CronJob.
"""
import asyncio
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request
import uuid

import asyncpg
import jwt

BASE = os.environ.get("CAPI_URL", "http://fontem-community-api:8001")
SLUG = "e2e-smoke-fixture"
GROUP_SLUG = "e2e-smoke"

# The catalogue is admin-only to write, and the gate needs to write to it.
# Rather than add an admin id to the smoke credentials — a secret to provision
# in two environments and to keep in step — the fixture owns its own identity:
# a deterministic UUID5 derived from a fixed subject, promoted to admin
# directly in the database this script already has a connection string for.
# auth.py would auto-create the row on first request, but at new_user, which
# is not enough.
SEED_SUB = "e2e-briefings-fixture"
SEED_ID = str(uuid.uuid5(uuid.NAMESPACE_URL, SEED_SUB))
SEED_EMAIL = "e2e-briefings-fixture@fontem.internal"

# Dates are relative to today and the fixture's rows are DELETED before
# each materialise (see _clear_fixture_items), so they are regenerated
# fresh every run and genuinely never age out.
#
# Neither half is optional. feed_items upserts ON CONFLICT DO NOTHING to
# protect first_seen_at, so a row can never be corrected in place: without
# the delete, the dates froze at first collection and drifted out of the
# runner's FEED_WEEKS window, and every edit to the rows below — a region,
# a value — was silently ignored. Dating the item_id instead fixed the
# freezing but grew the fixture by five rows a day, which broke the
# count-based assertions just as quietly.
#
# Regions are deliberately nested — PT192 is inside PT19 is inside PT — so
# a prefix filter has something to actually discriminate.
#
# `facets` carries the parts a card lays out (fontem-community-api #272):
# headline, buyer → supplier, value, and an integrity count. The count is
# n mod 3 so the five rows cover all three badge states — 1, 2, 0, 1, 2 —
# and row 1 is the single bidder, so the badge's reason text is exercised
# too. Deterministic on purpose: the gate asserts the structured row and
# badge against these exact values.
QUERY = """UNWIND [
  {n: 1, region: 'PT192', value: 4200000.0},
  {n: 2, region: 'PT150', value: 1750000.0},
  {n: 3, region: 'ES300', value: 980000.0},
  {n: 4, region: 'DE300', value: 12500000.0},
  {n: 5, region: 'PT1A',  value: 640000.0}
] AS f
WITH f, toString(date() - duration({days: f.n})) AS day
WHERE day > left($since, 10)
  AND ('EU' IN $nuts OR any(p IN $nuts WHERE f.region STARTS WITH p))
RETURN
  'smoke-fixture:' + toString(f.n) AS item_id,
  day AS item_time,
  [f.region] AS nuts,
  f.value AS rank_value,
  'SMOKE TEST FIXTURE ' + toString(f.n) + ' — synthetic award of ' +
    toString(toInteger(f.value)) + ' EUR in ' + f.region AS title,
  'https://fontem.eu/briefings' AS link,
  'Synthetic item created by the e2e promotion gate. Not real data.' AS summary,
  {
    kind: 'contract',
    headline: 'SMOKE TEST FIXTURE ' + toString(f.n) + ' — synthetic works contract',
    from: 'Fixture Authority ' + toString(f.n),
    from_more: 0,
    to: ['Fixture Supplier ' + toString(f.n)],
    to_more: 0,
    value_eur: f.value,
    red_flags: f.n % 3,
    single_bidder: f.n = 1,
    tenders: CASE WHEN f.n = 1 THEN 1 ELSE 4 END
  } AS facets
ORDER BY item_time DESC, rank_value DESC"""

DESCRIPTION = (
    "Synthetic fixture for the end-to-end promotion gate. Every item is "
    "invented by the query itself — it reads nothing from the graph — so the "
    "gate asserts against fixed rows rather than against data that changes "
    "daily. Safe to delete; the gate recreates it."
)


def call(method, path, body=None, token=None):
    req = urllib.request.Request(
        BASE + path, method=method,
        headers={"Content-Type": "application/json",
                 "Authorization": f"Bearer {token}"},
        data=json.dumps(body).encode() if body is not None else None)
    try:
        with urllib.request.urlopen(req, timeout=180) as r:
            raw = r.read()
            return r.status, (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()[:500]


def die(message):
    print(f"::error::{message}", file=sys.stderr)
    sys.exit(1)


def upsert(kind, path, body, token):
    status, existing = call("GET", path, token=token)
    if status != 200:
        die(f"cannot list {kind}: {status} {existing}")
    found = next((x for x in existing if x["slug"] == body["slug"]), None)
    verb, target = ("PATCH", f"{path}/{found['id']}") if found else ("POST", path)
    status, out = call(verb, target, body, token=token)
    if status not in (200, 201):
        die(f"cannot save {kind} {body['slug']}: {status} {out}")
    print(f"  {'updated' if found else 'created'} {kind} {body['slug']}")
    return out


async def ensure_admin(dsn: str) -> None:
    """Make sure the fixture's own identity exists and is an admin.

    failed_login_attempts is NOT NULL with no default, so an INSERT that omits
    it fails — which is exactly the kind of thing that only shows up the first
    time this runs in a fresh environment.
    """
    conn = await asyncpg.connect(dsn)
    try:
        await conn.execute(
            """
            INSERT INTO users (id, email, name, trust_level,
                               failed_login_attempts, created_at, email_verified_at)
            VALUES ($1, $2, 'E2E briefings fixture', 'admin', 0, NOW(), NOW())
            ON CONFLICT (id) DO UPDATE SET trust_level = 'admin'
            """,
            SEED_ID, SEED_EMAIL)
    finally:
        await conn.close()


# The fixed accounts the suite signs in as (tests/*.spec.js): the smoke
# credentials' default and the permission personas. Registering is not the
# suite's job for these; it expects them to exist and to be able to write.
PERSONAS = [
    "researcher@fontem.eu",
    "permui-contrib@example.com",
    "permui-viewer@example.com",
    "permui-outsider@example.com",
]


async def ensure_personas_verified(dsn: str) -> None:
    """Mark the suite's own accounts' email as verified where they exist.

    Writing (a discussion post, a Studio query) needs a verified email. In
    testing these accounts were verified long ago; in dast they were made
    before verification existed and never were, so LIVE-01 and DISC-03 failed
    there with "email not verified" in every scan. Accounts that do not exist
    are left alone, and verified ones keep their date.
    """
    conn = await asyncpg.connect(dsn)
    try:
        done = await conn.execute(
            "UPDATE users SET email_verified_at = NOW() "
            "WHERE email = ANY($1::text[]) AND email_verified_at IS NULL",
            PERSONAS)
    finally:
        await conn.close()
    print(f"personas verified: {done.split()[-1]} of {len(PERSONAS)} needed it")


def hand_over_admin_token(token: str) -> None:
    """Leave the fixture's admin token where the suite can read it.

    Some of the gate's tests act as an administrator: structured answers
    (community-api src/ask/answers.py) can be removed, restored, revised and
    deleted by administrators only, and a visitor's answer by nobody else.
    This identity is already an admin, so the suite borrows it rather than
    adding an admin to the smoke credentials. ADMIN_TOKEN_FILE is a path in
    the pod's own emptyDir (deployment/e2e-job.yaml); the token never leaves
    the pod, and unset (a run outside the gate) nothing is written.
    """
    path = os.environ.get("ADMIN_TOKEN_FILE")
    if not path:
        return
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
    with os.fdopen(fd, "w") as fh:
        fh.write(token)
    print(f"admin token for the suite at {path}")


def main():
    secret = os.environ.get("JWT_SECRET")
    database_url = os.environ.get("DATABASE_URL")
    if not secret or not database_url:
        die("JWT_SECRET and DATABASE_URL are required to seed the briefings fixture")

    # asyncpg wants a bare postgresql:// DSN; the app's URL names its driver.
    dsn = database_url.replace("postgresql+asyncpg://", "postgresql://")
    asyncio.run(ensure_admin(dsn))
    asyncio.run(ensure_personas_verified(dsn))
    token = jwt.encode({"sub": SEED_ID, "email": SEED_EMAIL, "name": "e2e"},
                       secret, algorithm="HS256")
    hand_over_admin_token(token)

    print("seeding the fixture briefing")
    query = upsert("query", "/admin/named-queries", {
        "slug": SLUG, "name": "E2E smoke fixture", "lang": "cypher",
        "query": QUERY, "description": DESCRIPTION,
    }, token)
    group = upsert("group", "/admin/query-groups", {
        "slug": GROUP_SLUG, "name": "E2E smoke", "sort_order": 999,
        "description": "Synthetic briefing used by the promotion gate.",
        "visibility": "public",
    }, token)
    status, out = call("PUT", f"/admin/query-groups/{group['id']}/queries",
                       {"query_ids": [query["id"]]}, token=token)
    if status != 200:
        die(f"cannot attach the fixture query to its group: {status} {out}")

    print("\nvalidating every published query, the real ones included")
    status, catalogue = call("GET", "/admin/named-queries", token=token)
    if status != 200:
        die(f"cannot read the catalogue: {status} {catalogue}")

    broken = []
    for entry in catalogue:
        # Validate what is published plus the fixture we just wrote, which is
        # still a draft on a first run.
        if entry["status"] != "published" and entry["slug"] != SLUG:
            continue
        status, out = call("POST", f"/admin/named-queries/{entry['id']}/validate",
                           token=token)
        if status != 200:
            die(f"validating {entry['slug']} failed outright: {status} {out}")
        report = out["contract_report"]
        failed = [c["id"] for c in report["checks"] if not c["passed"] and not c["waived"]]
        mark = "ok " if report["subscribable"] else "BROKEN"
        print(f"  {mark} {entry['slug']}: {report['duration_ms']} ms, "
              f"{report['row_count']} rows"
              + (f" — failing: {', '.join(failed)}" if failed else ""))
        if not report["subscribable"]:
            broken.append(entry["slug"])
        else:
            call("PATCH", f"/admin/named-queries/{entry['id']}",
                 {"status": "published"}, token=token)

    if broken:
        # The point of doing this in the gate: a query that has quietly
        # stopped matching the graph serves an empty feed forever, and an
        # empty feed looks exactly like a quiet week.
        die("these published queries no longer satisfy the feed contract: "
            + ", ".join(broken))

    # Clear this fixture's own rows first, so materialising REPLACES them
    # rather than appending.
    #
    # feed_items upserts ON CONFLICT DO NOTHING to protect first_seen_at,
    # which means a row can never be corrected in place. Dating the
    # item_id got the fixture unstuck from the frozen timestamps it used
    # to have, but traded that for unbounded growth: five new rows every
    # day, all inside the four-week window, so "PT192 is one item"
    # stopped being true the day after. The fixture owns these rows and
    # nothing else reads them, so deleting is safe and makes the counts
    # deterministic again.
    _clear_fixture_items(database_url, query["id"])

    print("\nmaterialising, so the browser has something to read")
    result = subprocess.run([sys.executable, "-m", "src.jobs.run_feeds"],
                            check=False, capture_output=True, text=True)
    sys.stdout.write(result.stdout)
    sys.stderr.write(result.stderr)
    if result.returncode != 0:
        die(f"the feed refresh failed (exit {result.returncode})")


def _clear_fixture_items(database_url: str, query_id: str) -> None:
    """Delete the synthetic briefing's materialised rows.

    Scoped to this one query id: the real briefings' items are never
    touched.
    """
    import asyncio

    import asyncpg

    dsn = database_url.replace("postgresql+asyncpg", "postgresql")

    async def _go() -> None:
        conn = await asyncpg.connect(dsn)
        try:
            done = await conn.execute(
                "delete from feed_items where query_id = $1", query_id,
            )
            print(f"  cleared fixture rows: {done}")
        finally:
            await conn.close()

    asyncio.run(_go())


if __name__ == "__main__":
    main()
