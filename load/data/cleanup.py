"""Remove what the social users posted during a load test (idempotent).

Every load-test account signs in, walks the discussions on the entities the
social profile writes to, and removes its own posts — the opening post of a
thread removes the thread. Run it after a test:  python3 cleanup.py
"""
import json, ssl, urllib.request, urllib.error, urllib.parse

BASE = "https://fontem.staging.void42.internal/capi"
PW = "LoadTest-2026!"
CTX = ssl._create_unverified_context()
ids = json.load(open("ids-staging.json"))
HOT = ([("company", i) for i in ids["company"][:6]] + [("authority", i) for i in ids["authority"][:6]]
       + [("contract", i) for i in ids["contract"][:4]] + [("grant", i) for i in ids["cohesion"][:4]]
       + [("lobbyist", i) for i in ids["lobbyist"][:4]])

def call(method, path, token=None, body=None):
    req = urllib.request.Request(BASE + path, method=method, data=json.dumps(body).encode() if body else None,
                                 headers={"Content-Type": "application/json",
                                          **({"Authorization": f"Bearer {token}"} if token else {})})
    try:
        with urllib.request.urlopen(req, context=CTX, timeout=60) as r:
            return r.status, json.loads(r.read() or b"null")
    except urllib.error.HTTPError as e:
        return e.code, None

removed = 0
for email in [f"loadtest-social-{i:02d}@example.com" for i in range(1, 31)]:
    _, me = call("POST", "/auth/login", body={"email": email, "password": PW})
    token = me["access_token"]
    for kind, eid in HOT:
        offset = 0
        while True:
            st, page = call("GET", f"/discussions?entity_type={kind}&entity_id={urllib.parse.quote(eid)}"
                                   f"&sort=recent&limit=50&offset={offset}", token)
            if st != 200 or not page["items"]:
                break
            for d in page["items"]:
                st, thread = call("GET", f"/discussions/{d['id']}", token)
                if st != 200:
                    continue
                for post in sorted(thread["posts"], key=lambda p: p["is_opening"]):
                    if post["mine"] and post["status"] != "removed":
                        removed += call("DELETE", f"/discussions/posts/{post['id']}", token)[0] == 200
            if not page["has_more"]:
                break
            offset += 50
print("removed", removed, "posts")
