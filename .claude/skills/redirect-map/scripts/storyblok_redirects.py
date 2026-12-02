#!/usr/bin/env python3
"""
Back up, plan and apply changes to a Storyblok "Redirects" datasource from a
reconcile.py report.

Needs env STORYBLOK_MANAGEMENT_TOKEN and STORYBLOK_SPACE_ID (source the
client repo's .env with `set -a; . ./.env; set +a`; never print them).
Uses curl. Run with python3 -I.

  backup  --out DIR                      save every entry to DIR/redirects-<time>.json
  plan    --report report.json --out DIR [--skip skip.txt] [--keep keep.txt]
          writes DIR/ops.json (create/update) and DIR/skipped.json, prints both
  apply   --ops ops.json [--yes]         without --yes, only prints what it would do

Common: --datasource redirects (slug, looked up) or --datasource-id N,
        --mapi https://mapi.storyblok.com (EU, default; US: https://api-us.storyblok.com)

plan rules:
  - only rows reconcile.py did not mark ok
  - skips: no destination, destination not live, a real page at the old path,
    paths listed in --skip (Decisions-tab rows waiting on the client)
  - --keep: old paths whose current entry stays as it is (judgment calls)
  - ?p=ID / ?page_id=ID rows become entries named "/?p=ID" (the site code
    must support them; Forte's src/lib/redirects.ts does)
  - an existing entry with the same path is updated, otherwise created
  - values are paths on the new site (/posts/x), not full URLs
"""
import argparse, datetime, json, os, subprocess, sys, time
from urllib.parse import urlsplit, parse_qs, unquote


def norm(p):
    p = unquote(str(p).strip().lower())
    if '://' in p:
        p = urlsplit(p).path
    if not p.startswith('/'):
        p = '/' + p
    return p.rstrip('/') or '/'


class Api:
    def __init__(self, mapi, ds_slug, ds_id):
        self.tok = os.environ.get('STORYBLOK_MANAGEMENT_TOKEN')
        self.space = os.environ.get('STORYBLOK_SPACE_ID')
        if not self.tok or not self.space:
            sys.exit('Set STORYBLOK_MANAGEMENT_TOKEN and STORYBLOK_SPACE_ID (source the repo .env).')
        self.base = f'{mapi.rstrip("/")}/v1/spaces/{self.space}'
        self.ds = ds_id or self._find(ds_slug)

    def call(self, method, path, body=None):
        args = ['curl', '-s', '-X', method, self.base + path, '-H', f'Authorization: {self.tok}',
                '-H', 'Content-Type: application/json', '-w', '\n%{http_code}']
        for _ in range(5):
            r = subprocess.run(args + (['--data-binary', '@-'] if body else []),
                               input=json.dumps(body) if body else None, capture_output=True, text=True)
            text, _, code = r.stdout.rpartition('\n')
            if code != '429':
                return code, (json.loads(text) if text.strip().startswith(('{', '[')) else text)
            time.sleep(2)
        return code, text

    def _find(self, slug):
        code, data = self.call('GET', '/datasources?per_page=100')
        for d in data.get('datasources', []):
            if d['slug'] == slug:
                return d['id']
        sys.exit(f'No datasource with slug {slug!r}')

    def entries(self):
        out = []
        for page in range(1, 50):
            code, data = self.call('GET', f'/datasource_entries?datasource_id={self.ds}&per_page=1000&page={page}')
            batch = data.get('datasource_entries', [])
            out += batch
            if len(batch) < 1000:
                return out


def cmd_backup(api, a):
    e = api.entries()
    os.makedirs(a.out, exist_ok=True)
    p = os.path.join(a.out, f'redirects-{datetime.datetime.now():%Y%m%d-%H%M}.json')
    json.dump(e, open(p, 'w'), indent=1)
    print(len(e), 'entries backed up to', p)


def lines(path):
    return {norm(l) for l in open(path) if l.strip() and not l.startswith('#')} if path else set()


def cmd_plan(api, a):
    rows = json.load(open(a.report))
    skip, keep = lines(a.skip), lines(a.keep)
    existing = {}
    for e in api.entries():
        if not e['name'].strip().endswith('*'):
            existing[e['name'].strip().lower() if '?' in e['name'] else norm(e['name'])] = e
    plan, skipped, conflicts = {}, [], []
    for r in rows:
        if r['category'] == 'ok':
            continue
        sp = urlsplit(r['old'])
        q = parse_qs(sp.query)
        idk = next((k for k in ('p', 'page_id') if k in q), None) if norm(sp.path) == '/' else None
        name = f'/?{idk}={q[idk][0]}' if idk else norm(sp.path)
        target = (urlsplit(r['url']).path.rstrip('/') or '/') if r['url'] else ''
        why = ('Decisions / --skip list' if norm(sp.path) in skip or name in skip else
               'no destination in the sheet' if not target else
               'destination not live' if r['category'] == 'dest-not-live' else
               'a real page lives at the old address' if r.get('real_page_at_old_path') else
               'kept on purpose (--keep)' if name in keep else None)
        if why:
            skipped.append([name, why, target]); continue
        if name in plan and plan[name] != target:
            conflicts.append([name, plan[name], target]); continue
        plan[name] = target
    ops = []
    for name, target in plan.items():
        e = existing.get(name.lower() if '?' in name else name)
        if not e:
            ops.append(dict(op='create', name=name, value=target))
        elif norm(e['value']) != norm(target):
            ops.append(dict(op='update', id=e['id'], name=e['name'], old=e['value'], value=target))
    os.makedirs(a.out, exist_ok=True)
    json.dump(ops, open(os.path.join(a.out, 'ops.json'), 'w'), indent=1)
    json.dump(skipped, open(os.path.join(a.out, 'skipped.json'), 'w'), indent=1)
    n = lambda k: sum(o['op'] == k for o in ops)
    print(f'{n("create")} to create, {n("update")} to update, {len(skipped)} skipped, {len(conflicts)} conflicts')
    for o in ops:
        if o['op'] == 'update':
            print(f'  UPDATE {o["name"]}: {o["old"]} -> {o["value"]}')
    for s in skipped:
        print('  SKIP', *s)
    for c in conflicts:
        print('  CONFLICT (two targets in the sheet)', *c)


def cmd_apply(api, a):
    ops = json.load(open(a.ops))
    if not a.yes:
        print(f'Dry run: would apply {len(ops)} changes. Re-run with --yes.')
        return
    ok = 0
    for o in ops:
        body = {'datasource_entry': {'name': o['name'], 'value': o['value'], 'datasource_id': api.ds}}
        code, _ = (api.call('POST', '/datasource_entries', body) if o['op'] == 'create'
                   else api.call('PUT', f'/datasource_entries/{o["id"]}', body))
        if code in ('200', '201', '204'):
            ok += 1
        else:
            print('FAILED', code, o)
        time.sleep(0.4)
    print(f'{ok} of {len(ops)} applied')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('cmd', choices=['backup', 'plan', 'apply'])
    ap.add_argument('--out'); ap.add_argument('--report'); ap.add_argument('--ops')
    ap.add_argument('--skip'); ap.add_argument('--keep'); ap.add_argument('--yes', action='store_true')
    ap.add_argument('--datasource', default='redirects'); ap.add_argument('--datasource-id', type=int)
    ap.add_argument('--mapi', default='https://mapi.storyblok.com')
    a = ap.parse_args()
    api = Api(a.mapi, a.datasource, a.datasource_id)
    {'backup': cmd_backup, 'plan': cmd_plan, 'apply': cmd_apply}[a.cmd](api, a)


if __name__ == '__main__':
    main()
