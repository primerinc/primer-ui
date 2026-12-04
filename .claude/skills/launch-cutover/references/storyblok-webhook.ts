/**
 * POST /api/storyblok-webhook — clears Netlify's CDN cache when content changes.
 *
 * After launch, pages are cached on the CDN (see `cacheHeaders` in
 * src/middleware.ts). Storyblok calls this endpoint on publish, unpublish,
 * delete and move, and when a datasource changes, so visitors see the change
 * within seconds instead of after the cache runs out. It clears the whole
 * site: Forte's pages share the header, footer and post lists, so one publish
 * can change many pages.
 *
 * Setup (launch day, see docs/launch-runbook.md):
 * - Netlify env STORYBLOK_WEBHOOK_SECRET: any long random string.
 * - Storyblok › Settings › Webhooks: URL https://<domain>/api/storyblok-webhook,
 *   the same secret, the triggers above.
 *
 * Storyblok signs each call: the `webhook-signature` header is the HMAC-SHA1
 * of the raw body with the secret, in hex. Unsigned or wrongly signed calls
 * get a 401, and with no secret set the endpoint refuses everything, so no one
 * else can empty the cache.
 *
 * After clearing the cache, a story event also pings IndexNow with that
 * page's address (src/lib/indexnow.ts), so Bing recrawls it straight away.
 * Only the live domain pings, never previews or local dev.
 */
import type { APIRoute } from 'astro';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { purgeCache } from '@netlify/functions';
import { canPing, changedPageUrl, pingIndexNow } from '../../lib/indexnow';

export const prerender = false;

const NO_STORE = { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' };

function signatureMatches(body: string, secret: string, given: string | null): boolean {
  if (!given) return false;
  const expected = createHmac('sha1', secret).update(body).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(given.trim().toLowerCase());
  return a.length === b.length && timingSafeEqual(a, b);
}

export const POST: APIRoute = async ({ request, url }) => {
  const secret = process.env.STORYBLOK_WEBHOOK_SECRET || import.meta.env.STORYBLOK_WEBHOOK_SECRET;
  if (!secret) return new Response('Webhook secret not set', { status: 503, headers: NO_STORE });

  const body = await request.text();
  if (!signatureMatches(body, secret, request.headers.get('webhook-signature'))) {
    return new Response('Bad signature', { status: 401, headers: NO_STORE });
  }

  let payload: Record<string, any> = {};
  try {
    payload = JSON.parse(body) ?? {};
  } catch {
    // Storyblok always sends JSON; a body that isn't still clears the cache
  }

  try {
    await purgeCache();
  } catch (error) {
    // Off Netlify (local dev) there is no CDN cache to clear
    console.error('storyblok-webhook: purge failed', error);
    return new Response('Purge failed', { status: 500, headers: NO_STORE });
  }

  const action = payload.action ?? 'unknown';
  console.log(`storyblok-webhook: cache cleared (${action})`);

  // Story events only: a datasource change has no single page to report
  if (payload.story_id && canPing(url.origin)) {
    const page = await changedPageUrl(payload, url.origin);
    console.log(`storyblok-webhook: ${await pingIndexNow(page ? [page] : [], url.origin)}`);
  }

  return new Response('Cache cleared', { status: 200, headers: NO_STORE });
};
