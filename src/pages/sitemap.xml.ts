import type { APIRoute } from 'astro';
import { listPublicPages } from '../lib/public-pages';

/**
 * Dynamic sitemap, not the static @astrojs/sitemap integration — this repo is
 * pure SSR with content that only exists in Storyblok (no build-time route
 * list to crawl), and it's cloned per client with a different domain each
 * time, so a request-derived origin (matching the pattern already used in
 * BaseLayout/[...slug].astro) is more correct than a hardcoded `site` config.
 *
 * Which pages are listed, and why, is in src/lib/public-pages.ts (shared with
 * llms.txt).
 */
export const GET: APIRoute = async ({ site, url }) => {
  const origin = site?.origin ?? url.origin;
  const urls = await listPublicPages(url, origin);

  const body = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls
  .map(
    (u) => `  <url>
    <loc>${origin}${u.loc}</loc>${u.lastmod ? `\n    <lastmod>${u.lastmod.slice(0, 10)}</lastmod>` : ''}
  </url>`
  )
  .join('\n')}
</urlset>
`;

  return new Response(body, {
    headers: { 'Content-Type': 'application/xml; charset=utf-8' },
  });
};
