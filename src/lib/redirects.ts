/**
 * 301 redirects that editors manage in Storyblok, under Datasources › Redirects.
 *
 * Each entry's Name is the old path and its Value is where it goes now:
 *   /blog/our-new-platform  →  /posts/our-new-platform
 *   /about-us               →  /about
 *   /old-news/*             →  /resources       (every page under /old-news)
 *   /blog/*                 →  /posts/*         (keeps the rest of the path)
 * The value can also be a full URL on another site.
 *
 * Paths match without case or a trailing slash. The query string is kept.
 * Chains of exact entries are followed (old URL → renamed page → its new
 * address), so a visitor is only ever redirected once.
 * An exact entry always wins. A wildcard entry only applies when the site has
 * no page of its own at that address (see middleware.ts), so /partners/* →
 * /partners catches the old site's leftover partner URLs without hiding the
 * real partner pages at /partners/<name>.
 * The list is cached for a minute, so a new entry works within a minute of
 * saving it, with no deploy.
 *
 * Old WordPress ID links: an entry named /?p=863 (or /?page_id=863) sends
 * energysys.com/?p=863 to its page. The ID parameter is dropped and any other
 * (utm_*, gclid) kept. A homepage link with an ID that has no entry gets a
 * 404 rather than the homepage, so search engines drop it instead of treating
 * the homepage as a soft 404. Only the homepage path is matched, as on the
 * old site, and only once the datasource holds at least one ID entry.
 *
 * Old paginated archives (/news/page/2, /category/x/page/3) go to the
 * resource archive (PAGED_ARCHIVE_TO) when nothing else matches and the site
 * has no page there. Change it if a client's archive lives elsewhere.
 */
import { useStoryblokApi } from '@storyblok/astro';

interface Rule {
  from: string;
  to: string;
}

interface Rules {
  at: number;
  exact: Map<string, string>;
  prefixes: Rule[];
  /** WordPress post ID → where it goes now */
  ids: Map<string, string>;
}

const ID_PARAMS = ['p', 'page_id'];
const ID_ENTRY = /[?&](?:p|page_id)=(\d+)/i;
const PAGED_ARCHIVE = /^\/.+\/page\/\d+$/;
const PAGED_ARCHIVE_TO = '/resources';

const TTL_MS = 60_000;
let cache: Rules | null = null;
let pending: Promise<Rules> | null = null;

const normalise = (path: string) => {
  let p = path.trim().toLowerCase();
  try {
    if (/^https?:\/\//.test(p)) p = new URL(p).pathname; // a full old URL pasted in
    p = decodeURI(p);
  } catch {
    // keep it as typed
  }
  if (!p.startsWith('/')) p = `/${p}`;
  return p.length > 1 ? p.replace(/\/+$/, '') : p;
};

async function load(): Promise<Rules> {
  const exact = new Map<string, string>();
  const prefixes: Rule[] = [];
  const ids = new Map<string, string>();
  const api = useStoryblokApi();
  for (let page = 1; page < 50; page++) {
    const { data } = await api.get('cdn/datasource_entries', {
      datasource: 'redirects',
      per_page: 1000,
      page,
    });
    const entries: { name?: string; value?: string }[] = data?.datasource_entries ?? [];
    for (const { name, value } of entries) {
      if (!name?.trim() || !value?.trim()) continue;
      const to = value.trim();
      const id = name.match(ID_ENTRY)?.[1];
      if (id) {
        ids.set(id, to); // never an exact entry: it would normalise to the homepage
      } else if (name.trim().endsWith('*')) {
        prefixes.push({ from: normalise(name.trim().slice(0, -1)), to });
      } else {
        exact.set(normalise(name), to);
      }
    }
    if (entries.length < 1000) break;
  }
  // Longest prefix first, so /blog/2019/* wins over /blog/*
  prefixes.sort((a, b) => b.from.length - a.from.length);
  return { at: Date.now(), exact, prefixes, ids };
}

async function rules(): Promise<Rules> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache;
  pending ??= load()
    .catch((e) => {
      // A Storyblok hiccup must never take the site down: keep the last list.
      console.warn('[redirects] could not load the Redirects datasource:', e?.message ?? e);
      // Try again in 5 seconds, not a minute: the very first request after a
      // cold start can arrive before the Storyblok client is set up, and
      // caching that empty list meant a minute with no redirects.
      const retry = Date.now() - TTL_MS + 5_000;
      return cache
        ? { ...cache, at: retry }
        : { at: retry, exact: new Map<string, string>(), prefixes: [], ids: new Map<string, string>() };
    })
    .finally(() => { pending = null; });
  cache = await pending;
  return cache;
}

/**
 * Where a target ends up after any exact entries for it. When a page is
 * renamed, editors add an entry for its old address, but entries that already
 * pointed there (often old-site URLs) keep pointing at it. Following the chain
 * here sends those straight to the page's new address. Stops after 5 steps or
 * on a loop. Off-site targets are left alone.
 */
function follow(target: string, origin: string, exact: Map<string, string>): string {
  let current = target;
  const seen = new Set<string>();
  for (let step = 0; step < 5; step++) {
    const dest = new URL(current, origin);
    if (dest.origin !== origin) break;
    const key = normalise(dest.pathname);
    if (seen.has(key)) break;
    seen.add(key);
    const next = exact.get(key);
    if (!next) break;
    const nextUrl = new URL(next, origin);
    if (!nextUrl.search) nextUrl.search = dest.search;
    current = nextUrl.origin === origin ? `${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}` : nextUrl.href;
  }
  return current;
}

export interface Redirect {
  /** Where to send it; null means answer with a 404 (an unknown WordPress ID) */
  to: string | null;
  /** From a wildcard entry: only use it when there's no page here */
  wildcard: boolean;
}

/** Where this URL should redirect to, or null. */
export async function findRedirect(url: URL): Promise<Redirect | null> {
  const { exact, prefixes, ids } = await rules();
  const path = normalise(url.pathname);

  if (path === '/') {
    const key = ID_PARAMS.find((k) => /^\d+$/.test(url.searchParams.get(k) ?? ''));
    // No ID entries at all (a site that never ran WordPress): leave ?p= alone
    if (!key || !ids.size) return null;
    const to = ids.get(url.searchParams.get(key)!);
    if (!to) return { to: null, wildcard: false };
    const dest = new URL(follow(to, url.origin, exact), url.origin);
    const keep = new URLSearchParams(url.search);
    ID_PARAMS.forEach((k) => keep.delete(k));
    if (!dest.search && keep.size) dest.search = keep.toString();
    return { to: dest.origin === url.origin ? `${dest.pathname}${dest.search}${dest.hash}` : dest.href, wildcard: false };
  }

  let target = exact.get(path) ?? null;
  const wildcard = !target;

  if (!target) {
    for (const { from, to } of prefixes) {
      const base = from.replace(/\/+$/, '');
      if (path !== base && !path.startsWith(`${base}/`)) continue;
      const rest = path.slice(base.length).replace(/^\//, '');
      target = to.endsWith('*') ? to.slice(0, -1).replace(/\/?$/, '/') + rest : to;
      break;
    }
  }
  if (!target && PAGED_ARCHIVE.test(path)) target = PAGED_ARCHIVE_TO;
  if (!target) return null;

  const dest = new URL(follow(target, url.origin, exact), url.origin);
  if (!dest.search) dest.search = url.search;
  // Never redirect a page to itself
  if (dest.origin === url.origin && normalise(dest.pathname) === path) return null;
  const to = dest.origin === url.origin ? `${dest.pathname}${dest.search}${dest.hash}` : dest.href;
  return { to, wildcard };
}
