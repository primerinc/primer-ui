/**
 * Internal links without a trailing slash.
 *
 * Every page's address has no trailing slash, and /platform/ answers with a
 * 301 to /platform (see trailingSlash in middleware.ts). Links typed into
 * rich text or a URL field keep whatever the editor typed, so a link to
 * /platform/ cost every visitor a redirect. This rewrites the href of every
 * <a> on a rendered page that points at this site, relative ("/partners/x/")
 * or absolute ("https://example.com/platform/"), to drop the slash. The query
 * string and #anchor stay. Links to files (a dot in the last part of the
 * path), other sites and the home page are left as they are.
 *
 * "This site" is the host the page was requested on plus `site` from
 * astro.config.mjs, with or without www, so absolute links to the live domain
 * are tidied on previews too. Nothing here is client-specific.
 *
 * Forte (2026-12-03): 37 posts linked to /platform/ or /partners/…/.
 */
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function sitePattern(hosts: string[]): RegExp | null {
  const bare = [...new Set(hosts.filter(Boolean).map((h) => h.toLowerCase().replace(/^www\./, '')))];
  if (!bare.length) return null;
  return new RegExp(`^https?:\\/\\/(?:www\\.)?(?:${bare.map(escape).join('|')})(?=[/?#]|$)`, 'i');
}

function tidy(href: string, site: RegExp | null): string {
  let prefix = '';
  let rest = href;
  const match = site ? href.match(site) : null;
  if (match) {
    prefix = match[0];
    rest = href.slice(prefix.length);
  } else if (!href.startsWith('/') || href.startsWith('//')) {
    return href; // another site, mailto:, tel:, #anchor or a relative path
  }
  const cut = rest.search(/[?#]/);
  const path = cut === -1 ? rest : rest.slice(0, cut);
  const tail = cut === -1 ? '' : rest.slice(cut);
  if (path === '' || path === '/' || !path.endsWith('/')) return href;
  const trimmed = path.replace(/\/+$/, '');
  if (/\.[a-z0-9]+$/i.test(trimmed)) return href; // a file, e.g. /brochure.pdf/
  return `${prefix}${trimmed}${tail}`;
}

/** `hosts`: the request's hostname and the configured site's hostname. */
export function tidyInternalLinks(html: string, hosts: string[]): string {
  const site = sitePattern(hosts);
  return html.replace(
    /(<a\b[^>]*?\shref=)(["'])([^"']*)\2/gi,
    (_match, before: string, quote: string, href: string) => `${before}${quote}${tidy(href, site)}${quote}`,
  );
}
