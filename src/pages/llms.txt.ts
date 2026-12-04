import type { APIRoute } from 'astro';
import { useStoryblokApi } from '@storyblok/astro';
import { listPublicPages, type PublicPage } from '../lib/public-pages';
import { contentVersion } from '../lib/content-version';
import { RESOURCE_CATEGORIES } from '../lib/resource-archive';

/**
 * /llms.txt: a plain-text guide to the site for AI assistants and LLM search
 * (format: https://llmstxt.org). It's built from Storyblok on each request,
 * like sitemap.xml, so new pages and posts appear without anyone editing a
 * file.
 *
 * What it reads:
 * - Config: site_name, legal_name and alternate_names (the same fields as the
 *   Organization JSON-LD in BaseLayout).
 * - The home page's meta description, as the one-line summary.
 * - The same page list as the sitemap (src/lib/public-pages.ts), with each
 *   page's meta description, grouped by section. Blog posts go under
 *   "Optional", which the format uses for things a reader can skip.
 *
 * Per client: put the top-level pages a newcomer should read first in
 * MAIN_ORDER (others follow alphabetically), the legal pages in LEGAL, and
 * adjust the sections if the client's resource types differ.
 */
const MAIN_ORDER: string[] = ['/about', '/contact'];
const LEGAL = new Set(['/privacy-policy', '/terms-and-conditions', '/cookie-policy']);
/** Resource types listed under "Optional" rather than in their own section */
const OPTIONAL_TYPES = new Set(['blog']);

/** Square brackets would break the markdown link */
const linkText = (s: string) => s.replace(/[[\]]/g, '').replace(/\s+/g, ' ').trim();
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

function list(pages: PublicPage[], origin: string): string {
  return pages
    .map((p) => `- [${linkText(p.title)}](${origin}${p.loc})${p.description ? `: ${oneLine(p.description)}` : ''}`)
    .join('\n');
}

const byTitle = (a: PublicPage, b: PublicPage) => a.title.localeCompare(b.title);

function mainRank(p: PublicPage) {
  const i = MAIN_ORDER.indexOf(p.loc);
  return i === -1 ? MAIN_ORDER.length : i;
}

export const GET: APIRoute = async ({ site, url }) => {
  const origin = site?.origin ?? url.origin;

  let siteName = site?.hostname ?? url.hostname;
  let legalName: string | undefined;
  let alternateNames: string[] = [];
  try {
    const { data } = await useStoryblokApi().get('cdn/stories/config', { version: contentVersion(url) });
    const c = data?.story?.content ?? {};
    siteName = c.site_name?.trim() || siteName;
    legalName = c.legal_name?.trim() || undefined;
    alternateNames = String(c.alternate_names ?? '').split('\n').map((n: string) => n.trim()).filter(Boolean);
  } catch {
    // No Config story: the file still lists the pages
  }

  const pages = await listPublicPages(url, origin);
  const home = pages.find((p) => p.loc === '/');
  const rest = pages.filter((p) => p.loc !== '/');
  const resources = rest.filter((p) => p.component === 'resource');

  const sections: [string, PublicPage[]][] = [
    [
      'Main pages',
      rest
        .filter((p) => p.component === 'page' && !LEGAL.has(p.loc))
        .sort((a, b) => mainRank(a) - mainRank(b) || byTitle(a, b)),
    ],
    ...RESOURCE_CATEGORIES
      .filter((c) => !OPTIONAL_TYPES.has(c.resourceType))
      .map((c): [string, PublicPage[]] => [c.label, resources.filter((p) => p.resourceType === c.resourceType).sort(byTitle)]),
    ['Campaigns', rest.filter((p) => p.component === 'campaign_page').sort(byTitle)],
    ['Legal', rest.filter((p) => LEGAL.has(p.loc)).sort(byTitle)],
    [
      'Optional',
      [
        ...resources.filter((p) => OPTIONAL_TYPES.has(p.resourceType ?? '')),
        // Resources whose type isn't one of the archive's categories
        ...resources.filter((p) => !RESOURCE_CATEGORIES.some((c) => c.resourceType === p.resourceType)),
      ].sort(byTitle),
    ],
  ];

  const about = [
    alternateNames.length
      ? `${siteName} is also known as ${new Intl.ListFormat('en', { type: 'conjunction' }).format(alternateNames)}.`
      : '',
    legalName ? `The company is ${legalName}.` : '',
  ]
    .filter(Boolean)
    .join(' ');

  const body = [
    `# ${siteName}`,
    home?.description ? `> ${oneLine(home.description)}` : '',
    about,
    `Home page: ${origin}/. Full list of pages: ${origin}/sitemap.xml.`,
    ...sections
      .filter(([, items]) => items.length)
      .map(([heading, items]) => `## ${heading}\n\n${list(items, origin)}`),
  ]
    .filter(Boolean)
    .join('\n\n');

  return new Response(`${body}\n`, {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
};
