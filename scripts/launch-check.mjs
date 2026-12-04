#!/usr/bin/env node
/**
 * Launch-day checks, run right after the cutover deploy (see the
 * launch-cutover skill). Read-only.
 *
 *   node scripts/launch-check.mjs --domain forteplatform.com \
 *     [--old energysys.com] [--paths /solutions/,/about-us/] [--urls old-urls.txt] \
 *     [--preview client.netlify.app]
 *
 * Checks:
 * - https://<domain>/ is 200 with a valid certificate; www → apex (or the reverse)
 * - CDN caching: a cache header on the first request, a hit on the second
 * - robots.txt allows crawling and lists the sitemap; the sitemap uses the domain
 * - the home page's canonical and og:url use the domain, not the preview host
 * - each old domain (and www) 301s to the domain, and each --paths sample
 *   lands on a 200 on the new domain with a single redirect
 * - --urls: a file of old URLs or paths, one per line (e.g. every row of the
 *   redirect sheet). Each is requested on the old domain and its www, with
 *   and without a trailing slash, and must redirect once, straight to a 200
 *   on the domain. Forte's client found 62 that redirected twice.
 * - a path with capitals (/About) redirects once to its lowercase page
 * - no page in the sitemap links internally to an address ending in a slash
 *   (each would cost a redirect)
 * - /llms.txt is 200; /.well-known/security.txt exists with a future Expires
 * http:// is not checked: the host upgrades it to https:// before any site
 * code runs, so it always adds one redirect of its own.
 * - the preview host still blocks indexing (robots Disallow)
 * Exits 1 if anything fails.
 */
const args = process.argv.slice(2);
const opt = (f, d) => (args.includes(f) ? args[args.indexOf(f) + 1] : d);
const DOMAIN = opt('--domain')?.replace(/^https?:\/\//, '').replace(/\/$/, '');
if (!DOMAIN) { console.error('Usage: --domain example.com [--old old.com] [--paths /a/,/b/] [--preview x.netlify.app]'); process.exit(1); }
const OLD = (opt('--old', '') || '').split(',').map((s) => s.trim()).filter(Boolean);
const PATHS = (opt('--paths', '/') || '/').split(',').map((s) => s.trim()).filter(Boolean);
const PREVIEW = opt('--preview');
const URLS_FILE = opt('--urls');
const SITE = `https://${DOMAIN}`;

let failed = 0;
const ok = (cond, label, detail = '') => {
  console.log(`${cond ? '✅' : '❌'} ${label}${detail ? `  (${detail})` : ''}`);
  if (!cond) failed++;
};
const req = (url, redirect = 'follow') => fetch(url, { redirect, headers: { 'User-Agent': 'primer-launch-check' }, signal: AbortSignal.timeout(20000) });

async function chain(url) {
  const list = [];
  for (let i = 0; i < 6; i++) {
    const res = await req(url, 'manual');
    const loc = res.headers.get('location');
    list.push({ url, status: res.status });
    if (res.status >= 300 && res.status < 400 && loc) { url = new URL(loc, url).href; continue; }
    return { list, final: url, status: res.status };
  }
  return { list, final: url, status: 'too many redirects' };
}

// Home, certificate, caching
try {
  const a = await req(`${SITE}/`);
  ok(a.status === 200, `${SITE}/ is 200 over https`, String(a.status));
  const cdn = a.headers.get('netlify-cdn-cache-control') || a.headers.get('cdn-cache-control') || a.headers.get('cache-control');
  ok(/s-maxage|durable|public/.test(cdn ?? ''), 'CDN cache header set', cdn ?? 'none');
  const b = await req(`${SITE}/`);
  const status = b.headers.get('cache-status') || b.headers.get('x-nf-cache') || b.headers.get('age');
  ok(/hit/i.test(status ?? '') || Number(b.headers.get('age')) > 0, 'second request served from the CDN cache', status ?? 'no cache-status header');
  const html = await b.text();
  const canonical = html.match(/<link[^>]+rel=["']canonical["'][^>]*href=["']([^"']+)/i)?.[1] ?? html.match(/<link[^>]+href=["']([^"']+)["'][^>]*rel=["']canonical/i)?.[1];
  ok(canonical && new URL(canonical).host === DOMAIN, 'canonical uses the domain', canonical ?? 'none');
  const ogUrl = html.match(/<meta[^>]+property=["']og:url["'][^>]*content=["']([^"']+)/i)?.[1];
  if (ogUrl) ok(new URL(ogUrl).host === DOMAIN, 'og:url uses the domain', ogUrl);
  ok(!/netlify\.app/.test(html.replace(/<script[\s\S]*?<\/script>/gi, '')), 'no preview-host (netlify.app) URLs in the page');
} catch (e) { ok(false, `${SITE}/ reachable with a valid certificate`, e.cause?.code || e.message); }

// www / apex
const other = DOMAIN.startsWith('www.') ? DOMAIN.slice(4) : `www.${DOMAIN}`;
try {
  const h = await chain(`https://${other}/`);
  ok(new URL(h.final).host === DOMAIN && h.status === 200, `https://${other}/ redirects to ${DOMAIN}`, h.list.map((x) => x.status).join(' → '));
} catch (e) { ok(false, `https://${other}/ reachable`, e.cause?.code || e.message); }

// robots + sitemap
try {
  const robots = await (await req(`${SITE}/robots.txt`)).text();
  ok(!/^Disallow:\s*\/\s*$/m.test(robots), 'robots.txt allows crawling');
  const sm = robots.match(/^Sitemap:\s*(\S+)/mi)?.[1];
  ok(sm && new URL(sm).host === DOMAIN, 'robots.txt lists the sitemap on the domain', sm ?? 'no Sitemap line');
  if (sm) {
    const xml = await (await req(sm)).text();
    const locs = [...xml.matchAll(/<loc>\s*([^<]+)/g)].map((m) => m[1]);
    ok(locs.length && locs.every((l) => new URL(l).host === DOMAIN), `sitemap URLs use the domain (${locs.length})`);
  }
} catch (e) { ok(false, 'robots.txt / sitemap reachable', e.message); }

// Old domains
for (const old of OLD) {
  for (const host of [old, old.startsWith('www.') ? old.slice(4) : `www.${old}`]) {
    for (const path of PATHS) {
      try {
        const h = await chain(`https://${host}${path}`);
        const first = h.list[0]?.status;
        ok(first === 301 || first === 308, `https://${host}${path} → permanent redirect`, String(first));
        ok(new URL(h.final).host === DOMAIN && h.status === 200, `  …lands on a 200 on ${DOMAIN}`, `${h.final} (${h.status})`);
        ok(h.list.length === 2, '  …with a single redirect', h.list.map((x) => `${x.status} ${x.url}`).join(' → '));
      } catch (e) { ok(false, `https://${host}${path} reachable (DNS + certificate)`, e.cause?.code || e.message); }
    }
  }
}

// Every old URL in a file: one redirect, straight to a 200 on the domain
if (URLS_FILE && OLD.length) {
  const { readFileSync } = await import('node:fs');
  const paths = [...new Set(readFileSync(URLS_FILE, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean)
    .map((l) => { try { const u = new URL(l, 'https://x'); return u.pathname + u.search; } catch { return null; } })
    .filter(Boolean))];
  const variants = [];
  for (const old of OLD) {
    for (const host of [old, old.startsWith('www.') ? old.slice(4) : `www.${old}`]) {
      for (const p of paths) {
        const [path, query = ''] = p.split('?');
        const q = query ? `?${query}` : '';
        variants.push(`https://${host}${path}${q}`);
        if (path !== '/') variants.push(`https://${host}${path.endsWith('/') ? path.replace(/\/+$/, '') : `${path}/`}${q}`);
      }
    }
  }
  const bad = [];
  let next = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (next < variants.length) {
      const url = variants[next++];
      try {
        const h = await chain(url);
        if (h.status !== 200 || new URL(h.final).host !== DOMAIN || h.list.length !== 2) {
          bad.push(`${url}: ${h.list.map((x) => x.status).join(' → ')} ${h.final}`);
        }
      } catch (e) { bad.push(`${url}: ${e.cause?.code || e.message}`); }
    }
  }));
  ok(!bad.length, `${variants.length} old URLs (${paths.length} paths × hosts × with/without slash) redirect once to a 200`, bad.length ? `${bad.length} don't` : '');
  bad.slice(0, 40).forEach((b) => console.log(`     ${b}`));
}

// Sitemap pages: capitals redirect once; no internal links ending in a slash
try {
  const xml = await (await req(`${SITE}/sitemap.xml`)).text();
  const locs = [...xml.matchAll(/<loc>\s*([^<]+)/g)].map((m) => m[1].trim());
  const sample = locs.map((l) => new URL(l)).find((u) => u.pathname !== '/');
  if (sample) {
    const upper = `${SITE}${sample.pathname.replace(/\/[a-z]/, (m) => m.toUpperCase())}`;
    const h = await chain(upper);
    ok(h.status === 200 && h.list.length === 2 && h.final === sample.href, `${upper} redirects once to its lowercase page`, h.list.map((x) => x.status).join(' → '));
  }
  const site = new RegExp(`^(?:https?://(?:www\\.)?${DOMAIN.replace(/^www\./, '').replace(/\./g, '\\.')})?(/[^"'?#]*[^/"'?#.]+/)(?:[?#"']|$)`, 'i');
  const slashed = [];
  let n = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (n < locs.length) {
      const loc = locs[n++];
      try {
        const html = await (await req(loc)).text();
        for (const [, href] of html.matchAll(/<a\b[^>]*?\shref=["']([^"']+)["']/gi)) {
          if (site.test(href) && !href.startsWith('//')) slashed.push(`${new URL(loc).pathname} → ${href}`);
        }
      } catch { /* the sitemap check above covers unreachable pages */ }
    }
  }));
  ok(!slashed.length, `no internal links ending in a slash on ${locs.length} sitemap pages`, slashed.length ? `${slashed.length} found` : '');
  slashed.slice(0, 20).forEach((s) => console.log(`     ${s}`));
} catch (e) { ok(false, 'sitemap pages reachable', e.message); }

// llms.txt and security.txt
try {
  const l = await req(`${SITE}/llms.txt`);
  ok(l.status === 200 && (await l.text()).startsWith('# '), '/llms.txt is served', String(l.status));
  const s = await req(`${SITE}/.well-known/security.txt`);
  const body = s.status === 200 ? await s.text() : '';
  const expires = body.match(/^Expires:\s*(\S+)/mi)?.[1];
  ok(s.status === 200 && /^Contact:/mi.test(body) && expires && new Date(expires) > new Date(),
    '/.well-known/security.txt has a Contact and a future Expires', s.status === 200 ? `Expires ${expires ?? 'missing'}` : String(s.status));
} catch (e) { ok(false, 'llms.txt / security.txt reachable', e.message); }

// Preview host stays out of search
if (PREVIEW) {
  try {
    const robots = await (await req(`https://${PREVIEW}/robots.txt`)).text();
    ok(/^Disallow:\s*\/\s*$/m.test(robots), `${PREVIEW} robots.txt still blocks indexing`);
  } catch (e) { ok(false, `${PREVIEW} reachable`, e.message); }
}

console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
process.exitCode = failed ? 1 : 0;
