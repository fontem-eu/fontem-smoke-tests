"""Collect real ids from staging for the load test's page views."""
import json, ssl, urllib.request, urllib.parse, random
B = "https://fontem.staging.void42.internal"
CTX = ssl._create_unverified_context()
def get(path):
    with urllib.request.urlopen(B + path, context=CTX, timeout=60) as r:
        return json.load(r)
terms = ["road", "hospital", "school", "water", "energy", "bridge", "software", "cleaning", "railway", "port",
         "porto", "lisboa", "berlin", "madrid", "paris", "roma", "praha", "warszawa", "wien", "dublin",
         "construction", "consulting", "medical", "security", "transport", "waste", "solar", "university", "airport", "metro"]
ids = {"company": set(), "authority": set(), "contract": set(), "lobbyist": set(), "cohesion": set()}
for t in terms:
    for typ in ("company", "authority", "contract", "eu_lobbying", "eu_cohesion"):
        try:
            r = get(f"/api/search/results?q={urllib.parse.quote(t)}&types={typ}&limit=10")
        except Exception as e:
            print("fail", t, typ, e); continue
        for x in r.get("results", []):
            key = {"eu_lobbying": "lobbyist", "eu_cohesion": "cohesion"}.get(x["type"], x["type"])
            if key in ids and x.get("id"):
                ids[key].add(x["id"])
out = {k: sorted(v) for k, v in ids.items()}
try:
    stories = get("/capi/data-stories?limit=50")
    items = stories if isinstance(stories, list) else stories.get("items", stories.get("reports", []))
    out["story"] = [s["id"] for s in items if s.get("visibility") in ("public_open", None)]
except Exception as e:
    print("stories", e); out["story"] = []
out["terms"] = terms
json.dump(out, open("ids-staging.json", "w"), indent=1)
print({k: len(v) for k, v in out.items()})
