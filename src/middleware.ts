import { sequence, defineMiddleware } from 'astro:middleware';
import { onRequest as storyblokLivePreview } from '@storyblok/astro/middleware.ts';
import { storyblokApiInstance } from 'virtual:storyblok-init';
import { findRedirect } from './lib/redirects';
import { tidyInternalLinks } from './lib/internal-links';
import { hasEditorParam, isEditorRequest } from './lib/content-version';

// @storyblok/astro sets up its API client in a script it adds to page
// renders only. After a cold start, a first request for an endpoint
// (robots.txt, sitemap.xml, llms.txt) found no client, so the redirect list
// and the sitemap failed to load. Every request runs this file, so the
// client is set up here too.
(globalThis as { storyblokApiInstance?: unknown }).storyblokApiInstance ??= storyblokApiInstance;

/**
 * An old domain, straight to the final page. When a client's old domain is
 * added to this site as a domain alias, list its hosts here (Forte:
 * 'energysys.com', 'www.energysys.com'). Every request to them then 301s
 * straight to its final page on the live domain (`site` in astro.config.mjs):
 * the mapped page when Datasources › Redirects has an entry, otherwise the
 * same path, lowercase and without a trailing slash.
 *
 * Don't do this with a host redirect rule (netlify.toml, vercel.json, a
 * Cloudflare page rule) to the same path: the new site then redirects again
 * to the mapped page, so every old URL redirects twice. Static files in
 * public/ never reach this code, so on the old domain they're served as they
 * are. Empty by default, which turns this step off.
 */
const OLD_HOSTS = new Set<string>([]);

/** Same path and query, whichever host the URL was resolved against. */
const samePlace = (a: URL, b: URL) => a.pathname + a.search === b.pathname + b.search;

const oldDomain = defineMiddleware(async (context, next) => {
  const { url, locals, site } = context;
  // A missing page renders /404 through this chain again; only the original
  // request gets redirected
  const state = locals as { oldDomainSeen?: boolean };
  if (!OLD_HOSTS.size || !site || !OLD_HOSTS.has(url.hostname) || state.oldDomainSeen) return next();
  state.oldDomainSeen = true;
  const newOrigin = site.origin;
  const samePath = () => `${newOrigin}${url.pathname.toLowerCase().replace(/\/+$/, '') || '/'}${url.search}`;
  const found = await findRedirect(url);
  let to: string;
  if (!found || found.to === null) {
    to = samePath(); // no entry, or an unknown WordPress ID (404s on the new site)
  } else if (!found.wildcard) {
    to = new URL(found.to, newOrigin).href;
  } else {
    // A wildcard only applies where the new site has no page at that path.
    // Rendering it here runs the redirects step below, which already answers
    // a missing page with a 301 to the wildcard's target.
    const target = new URL(found.to, newOrigin).href;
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
 * - a redirect there: that redirect (/Category/News → /resources)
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
  // would be redirected twice on the way to the wildcard's target. If the
  // page does exist, the slash comes off here instead.
  (context.locals as { wildcardProbe?: boolean }).wildcardProbe = true;
  const response = await next();
  if (response.status === 404) return context.redirect(found.to as string, 301);
  if (url.pathname !== '/' && url.pathname.endsWith('/')) {
    return context.redirect((url.pathname.replace(/\/+$/, '') || '/') + url.search, 301);
  }
  return response;
});

/**
 * One address per page: /about/ answers 301 to /about, so analytics don't log
 * the same page under two URLs (the canonical tag already drops the slash for
 * search engines, see BaseLayout). Runs after the redirects step, which
 * ignores a trailing slash when matching, so an old WordPress URL still
 * redirects only once. The query string goes along.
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

// See src/lib/internal-links.ts: internal links lose their trailing slash, so
// a click never costs the visitor the redirect above.
const internalLinks = defineMiddleware(async (context, next) => {
  const response = await next();
  if (!response.headers.get('content-type')?.includes('text/html')) return response;
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  const hosts = [context.url.hostname, context.site?.hostname ?? ''];
  return new Response(tidyInternalLinks(await response.text(), hosts), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
});

/**
 * Security headers most hosts don't add themselves. They're set here because
 * pages are server-rendered, so a host's static header rules may not reach
 * them.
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
 * Anything with ?_storyblok is an editor page (drafts, when signed) or a copy
 * of one: never cached by a browser or CDN, never indexed. A client on a host
 * with CDN caching adds its cache headers after this (Forte: `cacheHeaders`),
 * keeping the cache key to `page`, `_storyblok`, `p` and `page_id`.
 */
const EDITOR_HEADERS: [string, string][] = [
  ['Cache-Control', 'private, no-store'],
  ['X-Robots-Tag', 'noindex, nofollow'],
];

const editorHeaders = defineMiddleware(async (context, next) => {
  const response = await next();
  return hasEditorParam(context.url) ? withHeaders(response, EDITOR_HEADERS) : response;
});

// @storyblok/astro's live-preview middleware only checks that the editor's
// parameters are present, not their signature, so it runs for signed editor
// requests only (see isEditorRequest in src/lib/content-version.ts).
const livePreview = defineMiddleware((context, next) =>
  isEditorRequest(context.url) ? storyblokLivePreview(context, next) : next());

export const onRequest = sequence(
  securityHeaders, editorHeaders, oldDomain, lowercase, redirects, trailingSlash, livePreview, internalLinks,
);
