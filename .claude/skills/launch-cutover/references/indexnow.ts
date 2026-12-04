import { useStoryblokApi } from '@storyblok/astro';
import { storyPath } from './story-path';

/**
 * IndexNow: tells Bing, Yandex and the other IndexNow engines that a page
 * changed, so they recrawl it now instead of on their next visit. Google
 * doesn't use it. https://www.indexnow.org/documentation
 *
 * The key is public by design. It must match the file at the site root,
 * public/<key>.txt, which holds the key itself: that's how the engines know
 * the ping really comes from this site. To change the key, rename that file,
 * put the new key in it and change KEY here.
 *
 * Called from the Storyblok webhook (src/pages/api/storyblok-webhook.ts) on
 * publish, unpublish, delete and move. A removed page is pinged too, so the
 * engines see its 404 sooner.
 */
const KEY = 'ebca3d819d0ac06720d7933cd4cecc3b';
const ENDPOINT = 'https://api.indexnow.org/indexnow';

const ROUTABLE_TYPES = new Set(['page', 'resource', 'campaign_page']);
/** Folders whose stories are never pages */
const NOT_PAGES = /^(config$|testimonials\/|archive\/)/;

/** Only the real site pings: not local dev, not *.netlify.app previews. */
export function canPing(origin: string): boolean {
  const { hostname } = new URL(origin);
  return !(hostname === 'localhost' || hostname === '127.0.0.1' || hostname.endsWith('.netlify.app'));
}

interface WebhookPayload {
  action?: string;
  story_id?: number | string;
  full_slug?: string;
}

/**
 * The page a Storyblok story event is about, or null if the story isn't a
 * page (Config, a testimonial, the archive folder, a noindex page).
 */
export async function changedPageUrl(payload: WebhookPayload, origin: string): Promise<string | null> {
  const { action, story_id: id } = payload;
  const slug = payload.full_slug?.replace(/^\/+|\/+$/g, '');

  // Still published: read the story itself, for its type and noindex.
  // cv busts Storyblok's CDN cache, which may not have the publish yet.
  if ((action === 'published' || action === 'moved') && id) {
    try {
      const { data } = await useStoryblokApi().get(`cdn/stories/${id}`, {
        version: 'published',
        cv: Date.now(),
      });
      const story = data?.story;
      if (!story) return null;
      if (!ROUTABLE_TYPES.has(story.content?.component ?? '')) return null;
      if (story.content?.seo?.[0]?.noindex) return null;
      if (NOT_PAGES.test(story.full_slug)) return null;
      return origin + storyPath(story.full_slug, story.content?.resource_type);
    } catch {
      // Fall back to the slug in the payload
    }
  }

  if (!slug || NOT_PAGES.test(slug)) return null;
  return origin + storyPath(slug);
}

/** Pings IndexNow. Never throws: a failed ping mustn't fail the webhook. */
export async function pingIndexNow(urls: string[], origin: string): Promise<string> {
  if (!urls.length) return 'nothing to ping';
  const host = new URL(origin).hostname;
  try {
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ host, key: KEY, keyLocation: `${origin}/${KEY}.txt`, urlList: urls }),
      signal: AbortSignal.timeout(5000),
    });
    // 200 OK and 202 Accepted both mean it was taken
    return `IndexNow ${res.status} for ${urls.join(', ')}`;
  } catch (error) {
    return `IndexNow failed for ${urls.join(', ')}: ${error}`;
  }
}
