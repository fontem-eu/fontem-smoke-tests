"""Collect real ids from a target environment for the load test's page views.

    python3 gather_ids.py                                  # staging -> ids-staging.json
    python3 gather_ids.py https://fontem.eu ids-prod.json  # production, read-only

Only searches and public lists: nothing is written and nobody signs in. Calls
are sequential and paced, so even production's per-address limit (10 a
second) is never reached.
"""
import json
import ssl
import sys
import time
import urllib.parse
import urllib.request

B = sys.argv[1] if len(sys.argv) > 1 else "https://fontem.staging.void42.internal"
OUT = sys.argv[2] if len(sys.argv) > 2 else "ids-staging.json"
CTX = ssl._create_unverified_context()


def get(path):
    time.sleep(0.2)
    req = urllib.request.Request(B + path, headers={"User-Agent": "dargle-loadtest/gather-ids"})
    with urllib.request.urlopen(req, context=CTX, timeout=60) as r:
        return json.load(r)


terms = ["road", "hospital", "school", "water", "energy", "bridge", "software", "cleaning", "railway", "port",
         "porto", "lisboa", "berlin", "madrid", "paris", "roma", "praha", "warszawa", "wien", "dublin",
         "construction", "consulting", "medical", "security", "transport", "waste", "solar", "university", "airport", "metro",
         "budapest", "athens", "bucharest", "sofia", "zagreb", "vilnius", "riga", "tallinn", "helsinki", "stockholm",
         "kobenhavn", "amsterdam", "bruxelles", "luxembourg", "milano", "barcelona", "lyon", "hamburg", "krakow", "bratislava",
         "food", "defence", "pharma", "insurance", "telecom", "electric", "gas", "forest", "fisheries", "tourism"]
ids = {"company": set(), "authority": set(), "contract": set(), "lobbyist": set(), "cohesion": set()}
for t in terms:
    for typ in ("company", "authority", "contract", "eu_lobbying", "eu_cohesion"):
        try:
            r = get(f"/api/search/results?q={urllib.parse.quote(t)}&types={typ}&limit=20")
        except Exception as e:  # pylint: disable=broad-except
            print("fail", t, typ, e)
            continue
        for x in r.get("results", []):
            key = {"eu_lobbying": "lobbyist", "eu_cohesion": "cohesion"}.get(x["type"], x["type"])
            if key in ids and x.get("id"):
                ids[key].add(x["id"])
out = {k: sorted(v) for k, v in ids.items()}
try:
    stories = get("/capi/data-stories?scope=public&limit=50")
    items = stories if isinstance(stories, list) else stories.get("items", stories.get("reports", []))
    out["story"] = [s["id"] for s in items if s.get("visibility") in ("public_open", None)]
except Exception as e:  # pylint: disable=broad-except
    print("stories", e)
    out["story"] = []
out["terms"] = terms
with open(OUT, "w", encoding="utf-8") as f:
    json.dump(out, f, indent=1)
print({k: len(v) for k, v in out.items()})
