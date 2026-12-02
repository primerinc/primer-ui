import { sequence, defineMiddleware } from 'astro:middleware';
import { onRequest as storyblokLivePreview } from '@storyblok/astro/middleware.ts';
import { findRedirect } from './lib/redirects';
import { hasEditorParam, isEditorRequest } from './lib/content-version';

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
  // A wildcard never hides a real page: render first, redirect only on a 404
  const response = await next();
  return response.status === 404 ? context.redirect(found.to as string, 301) : response;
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

export const onRequest = sequence(securityHeaders, editorHeaders, redirects, livePreview);
