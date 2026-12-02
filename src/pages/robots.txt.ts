import type { APIRoute } from 'astro';

// Same request-derived-origin pattern as sitemap.xml.ts / BaseLayout — this
// repo is cloned per client onto a different domain each time, so the
// Sitemap directive can't be a hardcoded value.
export const GET: APIRoute = async ({ site, url }) => {
  const origin = site?.origin ?? url.origin;

  // Keep preview and staging hosts (client.netlify.app, pr-12--…, a Vercel or
  // Cloudflare preview) out of search results. With `site` set in
  // astro.config.mjs, any other hostname counts as a preview too. The real
  // domain gets the normal rules.
  const host = url.hostname.replace(/^www\./, '');
  const isPreviewHost =
    /\.(netlify\.app|vercel\.app|pages\.dev|onrender\.com)$/.test(host) ||
    (site ? host !== site.hostname.replace(/^www\./, '') : false);

  const body = isPreviewHost
    ? `User-agent: *
Disallow: /
`
    : `User-agent: *
Allow: /

Sitemap: ${origin}/sitemap.xml
`;

  return new Response(body, {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
};
