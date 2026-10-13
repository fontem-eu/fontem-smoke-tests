"""Register and verify the load-test accounts on staging (idempotent)."""
import json, re, ssl, subprocess, sys, urllib.request, urllib.error

BASE = "https://fontem.staging.void42.internal/capi"
PW = "LoadTest-2026!"
CTX = ssl._create_unverified_context()
names = [f"loadtest-social-{i:02d}@example.com" for i in range(1, 31)] + \
        [f"loadtest-explorer-{i:02d}@example.com" for i in range(1, 11)]

def call(method, path, body=None, token=None):
    req = urllib.request.Request(BASE + path, method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"Content-Type": "application/json", **({"Authorization": f"Bearer {token}"} if token else {})})
    try:
        with urllib.request.urlopen(req, context=CTX, timeout=30) as r:
            return r.status, json.loads(r.read() or b"null")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()[:200]

for email in names:
    st, _ = call("POST", "/auth/register", {"email": email, "password": PW, "name": email.split("@")[0]})
    print("register", email, st)

logs = subprocess.run(["kubectl", "-n", "fontem-staging", "logs", "-l", "app=fontem-community-api", "-c", "api", "--since=30m", "--max-log-requests", "10", "--tail", "-1"],
                      capture_output=True, text=True, env={"KUBECONFIG": "/tmp/kc", "PATH": "/usr/local/bin:/usr/bin:/bin"}).stdout
ok = 0
for email in names:
    st, me = call("POST", "/auth/login", {"email": email, "password": PW})
    token = me.get("access_token") if isinstance(me, dict) else None
    st2, prof = call("GET", "/users/me", token=token)
    if isinstance(prof, dict) and prof.get("email_verified"):
        ok += 1; continue
    blocks = re.findall(r"to=" + re.escape(email) + r".*?--- end ---", logs, re.S)
    tok = re.findall(r"token=([A-Za-z0-9_\-]+)", blocks[-1]) if blocks else []
    if not tok:
        print("no verification mail found for", email); continue
    st3, _ = call("POST", "/auth/verify-email", {"token": tok[-1]})
    print("verify", email, st3); ok += st3 == 200
print("verified", ok, "of", len(names))
