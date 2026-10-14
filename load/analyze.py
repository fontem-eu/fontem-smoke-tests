"""Summarise a k6 CSV run: per request, per page, and over time.

    python3 analyze.py run.csv        (or run.csv.gz)

The per-minute table carries the number of simulated users (vus), the page
p95 and the bytes received, so a capacity run reads as a curve: how many
users, how fast the pages, how much uplink.
"""
import csv, sys, collections, statistics, datetime, gzip, urllib.parse

def pct(xs, p):
    if not xs: return 0
    xs = sorted(xs); return xs[min(len(xs) - 1, int(len(xs) * p))]

opener = gzip.open if sys.argv[1].endswith('.gz') else open
rows = csv.DictReader(opener(sys.argv[1], 'rt'))
req = collections.defaultdict(list); status = collections.defaultdict(collections.Counter)
pages = collections.defaultdict(list); custom = collections.defaultdict(list)
per_min = collections.defaultdict(lambda: collections.Counter())
page_min = collections.defaultdict(list)
vus_min = collections.defaultdict(int)
for r in rows:
    m = r['metric_name']; ts = int(float(r['timestamp'])); minute = datetime.datetime.fromtimestamp(ts, datetime.UTC).strftime('%H:%M')
    extra = dict(urllib.parse.parse_qsl(r.get('extra_tags') or ''))
    if m == 'http_req_duration':
        name = r.get('name') or '?'
        if name == 'setup': continue
        req[name].append(float(r['metric_value']))
        st = r.get('status') or '0'
        status[name][st] += 1
        per_min[minute]['reqs'] += 1
        if st == '0' or st.startswith('5'): per_min[minute]['5xx'] += 1
        if st == '429': per_min[minute]['429'] += 1
        per_min[minute]['slow'] += float(r['metric_value']) > 3000
    elif m == 'page_time':
        pages[extra.get('page') or '?'].append(float(r['metric_value']))
        if extra.get('page') != 'app download':
            page_min[minute].append(float(r['metric_value']))
    elif m == 'vus':
        vus_min[minute] = max(vus_min[minute], int(float(r['metric_value'])))
    elif m == 'data_received':
        per_min[minute]['bytes'] += int(float(r['metric_value']))
    elif m == 'http_req_failed':
        per_min[minute]['failed'] += int(float(r['metric_value']))
    elif m in ('moderation_wait_time', 'assistant_turn_time'):
        custom[m + (':' + extra.get('scenario', '') if m == 'assistant_turn_time' else '')].append(float(r['metric_value']))

print(f"{'request':42} {'n':>6} {'p50':>7} {'p95':>7} {'p99':>7} {'max':>7}  statuses")
for name in sorted(req, key=lambda n: -pct(req[n], .95)):
    xs = req[name]; sts = ' '.join(f'{k}:{v}' for k, v in sorted(status[name].items()))
    print(f"{name[:42]:42} {len(xs):6} {pct(xs,.5):7.0f} {pct(xs,.95):7.0f} {pct(xs,.99):7.0f} {max(xs):7.0f}  {sts}")
print(f"\n{'page':28} {'n':>6} {'p50':>7} {'p95':>7} {'p99':>7}")
for name in sorted(pages, key=lambda n: -pct(pages[n], .95)):
    xs = pages[name]; print(f"{name[:28]:28} {len(xs):6} {pct(xs,.5):7.0f} {pct(xs,.95):7.0f} {pct(xs,.99):7.0f}")
for k, xs in custom.items():
    print(f"\n{k}: n={len(xs)} p50={pct(xs,.5):.0f} p95={pct(xs,.95):.0f} max={max(xs):.0f}")
print(f"\n{'minute':6} {'vus':>5} {'reqs':>6} {'req/s':>6} {'fail%':>6} {'5xx':>5} {'429':>5} {'>3s':>5} {'page p50':>8} {'page p95':>8} {'Mbit/s':>7}")
for minute in sorted(per_min):
    c = per_min[minute]; pm = page_min.get(minute, [])
    fail = 100 * c['failed'] / c['reqs'] if c['reqs'] else 0
    print(f"{minute:6} {vus_min.get(minute, 0):5} {c['reqs']:6} {c['reqs'] / 60:6.1f} {fail:6.1f} {c['5xx']:5} {c['429']:5} {c['slow']:5}"
          f" {pct(pm, .5):8.0f} {pct(pm, .95):8.0f} {c['bytes'] * 8 / 60 / 1e6:7.1f}")
