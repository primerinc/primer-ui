/**
 * The launch switch: which Storyblok content the site shows.
 *
 * Until launch the site shows drafts, so the client's team sees their edits
 * without publishing. At launch, set CONTENT_VERSION=published in the host's
 * environment variables and redeploy. From then on visitors see only
 * published content.
 *
 * Caching published pages on a CDN, and a Storyblok webhook that clears it,
 * depend on the host and are added per client (Forte's Netlify version:
 * `cacheHeaders` in its src/middleware.ts and src/pages/api/storyblok-webhook.ts).
 *
 * Storyblok's Visual Editor always gets drafts, but only when the request
 * proves it came from the editor (see isEditorRequest). Adding ?_storyblok=1 to
 * a URL by hand gets the published page. Editor pages are never cached or
 * indexed (`editorHeaders` in src/middleware.ts).
 *
 * Search indexing needs no switch: robots.txt.ts blocks preview hosts and
 * allows the real domain.
 */
import { createHash, timingSafeEqual } from 'node:crypto';

export type ContentVersion = 'draft' | 'published';

/**
 * How long an editor link stays valid. The editor signs a fresh one every
 * time it opens a story; the bridge reloads the page with the same one after
 * each save, so this has to cover a long editing session.
 */
const EDITOR_LINK_MAX_AGE_S = 12 * 60 * 60;

function setting(name: string): string | undefined {
  return (typeof process !== 'undefined' ? process.env?.[name] : undefined) || import.meta.env[name];
}

/** True once CONTENT_VERSION=published is set: the site is launched. */
export function isPublishedMode(): boolean {
  return setting('CONTENT_VERSION')?.trim().toLowerCase() === 'published';
}

/** True when the URL carries the Visual Editor's parameter, signed or not. */
export function hasEditorParam(url: URL): boolean {
  return url.searchParams.has('_storyblok');
}

/**
 * True only for a genuine Visual Editor request. The editor adds
 * `_storyblok_tk[space_id]`, `[timestamp]` and `[token]`, where token is
 * sha1("space_id:preview_token:timestamp"). Only someone holding the preview
 * token (env STORYBLOK_TOKEN, server-side only) can produce it.
 */
export function isEditorRequest(url: URL): boolean {
  const q = url.searchParams;
  if (!q.has('_storyblok')) return false;
  const spaceId = q.get('_storyblok_tk[space_id]');
  const timestamp = q.get('_storyblok_tk[timestamp]');
  const token = q.get('_storyblok_tk[token]');
  const previewToken = setting('STORYBLOK_TOKEN');
  const expectedSpace = setting('STORYBLOK_SPACE_ID');
  if (!spaceId || !timestamp || !token || !previewToken) return false;
  if (expectedSpace && spaceId !== expectedSpace) return false;

  const age = Date.now() / 1000 - Number(timestamp);
  if (!Number.isFinite(age) || age > EDITOR_LINK_MAX_AGE_S || age < -300) return false;

  const expected = createHash('sha1').update(`${spaceId}:${previewToken}:${timestamp}`).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(token.toLowerCase());
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The Storyblok `version` to fetch for this request. */
export function contentVersion(url: URL): ContentVersion {
  return isPublishedMode() && !isEditorRequest(url) ? 'published' : 'draft';
}
