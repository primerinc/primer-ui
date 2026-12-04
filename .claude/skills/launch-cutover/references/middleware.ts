import { sequence, defineMiddleware } from 'astro:middleware';
import { onRequest as storyblokLivePreview } from '@storyblok/astro/middleware.ts';
import { preventOrphans } from './lib/no-orphans';
import { tidyInternalLinks } from './lib/internal-links';
import { findRedirect } from './lib/redirects';
import { hasEditorParam, isEditorRequest, isPublishedMode } from './lib/content-version';

/**
 * The old domain, straight to the final page. energysys.com and www.energysys.com are domain
 * aliases of this site, and every request to them 301s straight to its final
 * page on forteplatform.com: the mapped page when Datasources › Redirects has
 * an entry, otherwise the same path, without a trailing slash. This used to
 * be a netlify.toml rule to the same path, which then redirected again.
 * Static files in public/ never reach this code, so on the old domain
 * they're served as they are; nothing links to them there.
 */
const OLD_HOSTS = new Set(['energysys.com', 'www.energysys.com']);
const NEW_ORIGIN = 'https://forteplatform.com';

/** Same path and query, whichever host the URL was resolved against. */
const samePlace = (a: URL, b: URL) => a.pathname + a.search === b.pathname + b.search;

const oldDomain = defineMiddleware(async (context, next) => {
  const { url, locals } = context;
  // A missing page renders /404 through this chain again; only the original
  // request gets redirected
  const state = locals as { oldDomainSeen?: boolean };
  if (!OLD_HOSTS.has(url.hostname) || state.oldDomainSeen) return next();
  state.oldDomainSeen = true;
  const samePath = () => `${NEW_ORIGIN}${url.pathname.toLowerCase().replace(/\/+$/, '') || '/'}${url.search}`;
  const found = await findRedirect(url);
  let to: string;
  if (!found || found.to === null) {
    to = samePath(); // no entry, or an unknown WordPress ID (404s on the new site)
  } else if (!found.wildcard) {
    to = new URL(found.to, NEW_ORIGIN).href;
  } else {
    // A wildcard only applies where the new site has no page at that path.
    // Rendering it here runs the redirects step below, which already answers
    // a missing page with a 301 to the wildcard's target.
    const target = new URL(found.to, NEW_ORIGIN).href;
    const response = await next();
    const location = response.headers.get('Location');
    const noPage = response.status === 404
      || (location !== null && samePlace(new URL(location, url), new URL(found.to, url)));
    to = noPage ? target : samePath();
  }
  return new Response(null, { status: 301, headers: { Location: to } });
});

/**
 * Lowercase paths. Every page's address is lowercase, but page routes match
 * case-sensitively, so /Platform used to 404. A path with a capital letter
 * now answers like its lowercase twin, with a single redirect at most:
 * - a page there: 301 to it (/Platform/ → /platform)
 * - a redirect there: that redirect (/Category/News → /learning-hub)
 * - nothing there: the 404, with no redirect to a second 404.
 * It works this out by rendering the lowercase path through the whole chain.
 * Datasources › Redirects already matches without case, so old-site links
 * like /About-Us were never affected. Query strings keep their case.
 */
const lowercase = defineMiddleware(async (context, next) => {
  const { request, url } = context;
  if (request.method !== 'GET' && request.method !== 'HEAD') return next();
  if (url.pathname === url.pathname.toLowerCase()) return next();
  if (/^\/_(astro|image|server-islands)\//.test(url.pathname)) return next();
  if (isEditorRequest(url)) return next(); // the Visual Editor
  const path = url.pathname.toLowerCase().replace(/\/+$/, '') || '/';
  const response = await context.rewrite(path + url.search);
  if (response.status >= 300 && response.status < 400) return response;
  if (response.status === 404) return response;
  return context.redirect(path + url.search, 301);
});

// See src/lib/redirects.ts: 301s editors add under Datasources › Redirects.
const redirects = defineMiddleware(async (context, next) => {
  const { request, url } = context;
  if (request.method !== 'GET' && request.method !== 'HEAD') return next();
  if (/^\/_(astro|image|server-islands)\//.test(url.pathname)) return next();
  if (isEditorRequest(url)) return next(); // the Visual Editor
  const found = await findRedirect(url);
  if (!found) return next();
  if (found.to === null) return context.rewrite('/404'); // an old WordPress ID with no page
  if (!found.wildcard) return context.redirect(found.to, 301);
  // A wildcard never hides a real page: render first, redirect only on a 404.
  // The trailing-slash step stands aside while we look, or /category/news/
  // would answer "301 to /category/news" instead of 404, and the visitor
  // would be redirected twice on the way to /learning-hub. If the page does exist, the slash
  // comes off here instead.
  (context.locals as { wildcardProbe?: boolean }).wildcardProbe = true;
  const response = await next();
  if (response.status === 404) return context.redirect(found.to as string, 301);
  if (url.pathname !== '/' && url.pathname.endsWith('/')) {
    return context.redirect((url.pathname.replace(/\/+$/, '') || '/') + url.search, 301);
  }
  return response;
});

/**
 * One address per page: /partners/accord/ answers 301 to /partners/accord, so
 * GA and HubSpot don't log the same page under two URLs (the canonical tag
 * already drops the slash for search engines, see #133). Runs after the
 * redirects step, which ignores a trailing slash when matching, so an old
 * WordPress URL still redirects only once. The query string goes along.
 */
const trailingSlash = defineMiddleware((context, next) => {
  const { request, url } = context;
  if (request.method !== 'GET' && request.method !== 'HEAD') return next();
  if (url.pathname === '/' || !url.pathname.endsWith('/')) return next();
  if (isEditorRequest(url)) return next(); // the Visual Editor
  // The redirects step is checking a wildcard and strips the slash itself
  if ((context.locals as { wildcardProbe?: boolean }).wildcardProbe) return next();
  const path = url.pathname.replace(/\/+$/, '') || '/';
  return context.redirect(path + url.search, 301);
});

// See src/lib/no-orphans.ts: no paragraph ends with one word on its own line.
// See src/lib/internal-links.ts: internal links lose their trailing slash.
const noOrphans = defineMiddleware(async (_context, next) => {
  const response = await next();
  if (!response.headers.get('content-type')?.includes('text/html')) return response;

  const headers = new Headers(response.headers);
  headers.delete('content-length');
  return new Response(preventOrphans(tidyInternalLinks(await response.text())), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
});

/**
 * Security headers Netlify doesn't add itself (it already sends HSTS and
 * nosniff). They're set here rather than in netlify.toml because pages are
 * rendered by a Netlify Function, which header rules there don't reach.
 *
 * frame-ancestors lets only this site and Storyblok's Visual Editor show the
 * pages in a frame: the editor previews the site inside an iframe, so a
 * blanket X-Frame-Options: DENY would break it.
 */
const SECURITY_HEADERS: Record<string, string> = {
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'Content-Security-Policy': "frame-ancestors 'self' https://app.storyblok.com",
};

/** Sets headers on a response, copying it first if its headers are read-only (redirects). */
function withHeaders(response: Response, entries: [string, string][]): Response {
  if (!entries.length) return response;
  try {
    for (const [k, v] of entries) response.headers.set(k, v);
    return response;
  } catch {
    const headers = new Headers(response.headers);
    for (const [k, v] of entries) headers.set(k, v);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }
}

const securityHeaders = defineMiddleware(async (_context, next) => {
  const response = await next();
  return withHeaders(response, Object.entries(SECURITY_HEADERS).filter(([k]) => !response.headers.has(k)));
});

/**
 * CDN caching, on only after launch (CONTENT_VERSION=published, see
 * src/lib/content-version.ts). Before launch pages show drafts, so caching
 * them would hide the team's edits.
 *
 * Netlify's CDN keeps a page for up to an hour and serves a stale copy for a
 * day while it fetches a fresh one in the background. Every Storyblok publish
 * clears the whole cache straight away (src/pages/api/storyblok-webhook.ts),
 * so the hour only matters if that webhook ever fails. A deploy clears it too.
 * Browsers always check back (max-age=0), so they never hold an old page.
 *
 * The cache key keeps only `page` (archive paging), `_storyblok`, and `p` and
 * `page_id` (old WordPress ID links, which redirect) from the query string:
 * tracking parameters (utm_*, gclid) share one cached copy, a Visual Editor
 * request never matches a cached page, and /?p=863 never gets the cached
 * homepage. Editor requests,
 * /guide, /api and anything that isn't a 200 are never cached.
 */
const CDN_CACHE: [string, string][] = [
  ['Cache-Control', 'public, max-age=0, must-revalidate'],
  ['Netlify-CDN-Cache-Control', 'public, durable, s-maxage=3600, stale-while-revalidate=86400'],
  ['Netlify-Vary', 'query=page|_storyblok|p|page_id'],
];

const EDITOR_HEADERS: [string, string][] = [
  ['Cache-Control', 'private, no-store'],
  ['X-Robots-Tag', 'noindex, nofollow'],
];

const cacheHeaders = defineMiddleware(async (context, next) => {
  const response = await next();
  const { request, url } = context;
  // Anything with ?_storyblok is an editor page (drafts, when signed) or a
  // copy of one: never cache it, never let it be indexed.
  if (hasEditorParam(url)) return withHeaders(response, EDITOR_HEADERS);
  if (!isPublishedMode()) return response;
  if (request.method !== 'GET' && request.method !== 'HEAD') return response;
  if (response.status !== 200 || response.headers.has('Cache-Control')) return response;
  if (/^\/(api|guide)(\/|$)/.test(url.pathname)) return response;
  return withHeaders(response, CDN_CACHE);
});

// @storyblok/astro's live-preview middleware only checks that the editor's
// parameters are present, not their signature, so it runs for signed editor
// requests only.
const livePreview = defineMiddleware((context, next) =>
  isEditorRequest(context.url) ? storyblokLivePreview(context, next) : next());

export const onRequest = sequence(securityHeaders, cacheHeaders, oldDomain, lowercase, redirects, trailingSlash, livePreview, noOrphans);
