#!/usr/bin/env python3
"""
Check an SEO redirect map (xlsx) against the live site.

For every row whose Action says it should redirect, request the old URL on the
live internet, follow the redirects, and compare where it lands with the
destination in the sheet. Writes report.json and report.csv to --out, and
prints a summary.

Run with python3 -I from a venv that has openpyxl. Uses curl for requests
(Python's SSL store on this Mac has failed before).

  python3 -I .claude/skills/redirect-map/scripts/reconcile.py --sheet MAP.xlsx --out DIR \
      [--tab "Redirect map"] [--fills fills.json] [--jobs 12]

Columns are found by header name (case-insensitive): old URL ("old url"),
destination URL (a header ending "url" that isn't the old or "final" one,
e.g. "Forte URL"), destination name ("destination"), action ("action"),
priority ("priority"), backlinks ("backlinks"). Override with --col-old,
--col-url, --col-dest, --col-action, --col-priority (exact header text).

--fills: JSON {destination name: [url, note]} for rows whose URL cell is
empty (pages the sheet's author couldn't fill in).

Categories:
  ok             lands on the sheet's page with a 200
  no-redirect    404 at the same path on the new site (nothing set up)
  hub            lands on a section page when the sheet names a specific one
  wrong-page     lands on some other specific page
  dest-not-live  the sheet's destination itself isn't a 200
  id-link        an old ?p= / ?page_id= link that doesn't land right
  no-destination the sheet gives no destination
"""
import argparse, collections, csv, json, os, subprocess, sys
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import urlsplit, parse_qs

HUBS = {'/', '/learning-hub', '/success-stories', '/platform', '/partners', '/white-papers',
        '/use-cases', '/contact', '/about', '/resources', '/posts', '/blog', '/news'}
DEFAULT_ACTIONS = ('301 required', 'Optional exact 301')


def norm_path(u):
    p = urlsplit(u).path if '://' in u else u
    return (p.rstrip('/') or '/').lower()


def curl(url):
    r = subprocess.run(['curl', '-s', '-o', '/dev/null', '-L', '--max-redirs', '8', '--max-time', '30',
                        '-w', '%{http_code}\t%{url_effective}\t%{num_redirects}', url],
                       capture_output=True, text=True)
    try:
        code, eff, n = r.stdout.split('\t')
        return code, eff, int(n)
    except ValueError:
        return 'ERR', url, 0


def find_col(headers, want, explicit):
    low = [str(h or '').strip().lower() for h in headers]
    if explicit:
        return low.index(explicit.strip().lower())
    for i, h in enumerate(low):
        if want(h):
            return i
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--sheet', required=True)
    ap.add_argument('--tab', default='Redirect map')
    ap.add_argument('--out', required=True)
    ap.add_argument('--fills')
    ap.add_argument('--actions', default=','.join(DEFAULT_ACTIONS))
    ap.add_argument('--jobs', type=int, default=12)
    for c in ('old', 'url', 'dest', 'action', 'priority'):
        ap.add_argument(f'--col-{c}')
    a = ap.parse_args()

    import openpyxl
    wb = openpyxl.load_workbook(a.sheet, data_only=True, read_only=True)
    ws = wb[a.tab]
    it = ws.iter_rows(values_only=True)
    headers = next(it)
    ci = {
        'old': find_col(headers, lambda h: h.startswith('old url') or h == 'old url', a.col_old),
        'url': find_col(headers, lambda h: h.endswith('url') and not h.startswith('old') and 'final' not in h, a.col_url),
        'dest': find_col(headers, lambda h: 'destination' in h, a.col_dest),
        'action': find_col(headers, lambda h: h == 'action', a.col_action),
        'priority': find_col(headers, lambda h: h == 'priority', a.col_priority),
        'bl': find_col(headers, lambda h: 'backlink' in h, None),
    }
    missing = [k for k in ('old', 'url', 'action') if ci[k] is None]
    if missing:
        sys.exit(f'Could not find columns {missing} in headers {headers}. Pass --col-<name>.')
    print('columns:', {k: headers[v] if v is not None else None for k, v in ci.items()})

    fills = json.load(open(a.fills)) if a.fills else {}
    actions = {s.strip().lower() for s in a.actions.split(',')}
    rows = []
    for r in it:
        get = lambda k: (r[ci[k]] if ci[k] is not None and ci[k] < len(r) else None)
        old, act = get('old'), str(get('action') or '').strip()
        if not old or act.lower() not in actions:
            continue
        url = (get('url') or '').strip() if isinstance(get('url'), str) else ''
        dest = get('dest') or ''
        if not url and dest in fills:
            url = fills[dest][0]
        rows.append(dict(old=str(old).strip(), url=url, dest=dest, action=act,
                         priority=get('priority') or '', backlinks=get('bl') or 0))
    print(len(rows), 'rows to check')

    with ThreadPoolExecutor(a.jobs) as ex:
        results = list(ex.map(curl, [r['old'] for r in rows]))
        dests = sorted({r['url'] for r in rows if r['url']})
        dest_codes = dict(zip(dests, ex.map(lambda u: curl(u)[0], dests)))

    for r, (code, eff, redirects) in zip(rows, results):
        q = parse_qs(urlsplit(r['old']).query)
        is_id = norm_path(r['old']) == '/' and ('p' in q or 'page_id' in q)
        r.update(code=code, landed=eff, redirects=redirects, id_link=is_id)
        want, got = norm_path(r['url']) if r['url'] else '', norm_path(eff)
        if not r['url']:
            k = 'no-destination'
        elif code == '200' and got == want:
            k = 'ok'
        elif dest_codes.get(r['url']) != '200':
            k = 'dest-not-live'
        elif is_id:
            k = 'id-link'
        elif code == '404' and got == norm_path(r['old']):
            k = 'no-redirect'
        elif got in HUBS:
            k = 'hub'
        else:
            k = 'wrong-page'
        r['category'] = k
        # A real page on the new site at the old address: an exact redirect would hide it
        r['real_page_at_old_path'] = code == '200' and got == norm_path(r['old']) and k != 'ok'

    os.makedirs(a.out, exist_ok=True)
    json.dump(rows, open(os.path.join(a.out, 'report.json'), 'w'), indent=1)
    with open(os.path.join(a.out, 'report.csv'), 'w', newline='') as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0].keys()))
        w.writeheader(); w.writerows(rows)

    by = collections.defaultdict(collections.Counter)
    for r in rows:
        by[r['category']][r['priority']] += 1
    ok = sum(by['ok'].values())
    print(f'\n{ok} of {len(rows)} land where the sheet says. Max redirects: {max(r["redirects"] for r in rows)}')
    for k, c in sorted(by.items()):
        print(f'  {k:15} {sum(c.values()):4}  {dict(sorted(c.items()))}')
    # An old URL should reach its final page with one redirect. http:// URLs
    # get one more from the host's HTTPS upgrade, which no site code can avoid.
    chains = [r for r in rows if r['code'] == '200'
              and r['redirects'] > (2 if r['old'].lower().startswith('http://') else 1)]
    if chains:
        print(f'\n{len(chains)} redirect more than once (check redirects.ts follows chains, and the trailing-slash/lowercase steps):')
        for r in chains[:40]:
            print(f"  {r['old']}  ({r['redirects']} redirects) → {r['landed']}")
    dead = [u for u, c in dest_codes.items() if c != '200']
    if dead:
        print('\nDestinations that are not live:', dead)
    print('\nWrote', os.path.join(a.out, 'report.json'))


if __name__ == '__main__':
    main()
