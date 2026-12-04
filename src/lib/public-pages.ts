import { useStoryblokApi } from '@storyblok/astro';
import { findRedirect } from './redirects';
import { contentVersion } from './content-version';
import { RESOURCE_CATEGORIES } from './resource-archive';

/**
 * Every page the site wants found: what sitemap.xml and llms.txt list, so the
 * two never disagree.
 *
 * Only the three routable content types count. `testimonial` stories are
 * reference data (see TestimonialBlock.astro) and `config` is a singleton,
 * not a page. A page can opt out with its own `seo.noindex`, and anything in
 * an `archive/` folder (templates, retired pages) is never listed. Pages an
 * exact redirect entry sends elsewhere are left out too, since they answer
 * 301. The resource archive pages built in code (/resources and its
 * categories) are added at the end.
 */
const ROUTABLE_TYPES = new Set(['page', 'resource', 'campaign_page']);

interface StorySummary {
  name?: string;
  full_slug: string;
  published_at?: string | null;
  content?: {
    component?: string;
    resource_type?: string;
    title?: string;
    card_excerpt?: string;
    seo?: { noindex?: boolean; metatags?: { description?: string } }[];
  };
}

export interface PublicPage {
  /** Path from the site root, e.g. /services/consulting */
  loc: string;
  lastmod?: string;
  /** page, resource, campaign_page, or archive (a code page) */
  component: string;
  resourceType?: string;
  /** The page's own title field, else its Storyblok name */
  title: string;
  /** Meta description, else the resource's card excerpt */
  description?: string;
}

export async function listPublicPages(url: URL, origin: string): Promise<PublicPage[]> {
  const api = useStoryblokApi();
  const stories: StorySummary[] = [];
  const perPage = 100;

  for (let page = 1; ; page += 1) {
    const { data } = await api.get('cdn/stories', {
      version: contentVersion(url),
      per_page: perPage,
      page,
      excluding_fields: 'body',
    });
    stories.push(...(data.stories ?? []));
    if (!data.stories || data.stories.length < perPage) break;
  }

  const pages = stories
    .filter((s) => ROUTABLE_TYPES.has(s.content?.component ?? ''))
    .filter((s) => !s.content?.seo?.[0]?.noindex)
    .filter((s) => !/(^|\/)archive\//.test(s.full_slug))
    .map((s): PublicPage => ({
      loc: s.full_slug === 'home' ? '/' : `/${s.full_slug.replace(/\/+$/, '')}`,
      lastmod: s.published_at ?? undefined,
      component: s.content?.component ?? '',
      resourceType: s.content?.resource_type,
      title: s.content?.title?.trim() || s.name || s.full_slug,
      description: s.content?.seo?.[0]?.metatags?.description?.trim() || s.content?.card_excerpt?.trim() || undefined,
    }));

  // A page that an exact entry in Datasources › Redirects sends elsewhere
  // (e.g. /support → /contact) answers 301, so listing it would point
  // crawlers at a redirect. Wildcard entries only apply when no page exists,
  // so they never hide a real page.
  const redirected = await Promise.all(
    pages.map(async (p) => {
      const r = await findRedirect(new URL(p.loc, origin));
      return Boolean(r && !r.wildcard);
    })
  );
  const listed = pages.filter((_, i) => !redirected[i]);

  // The resource archive is built in code (src/pages/resources), so the story
  // list never includes it. lastmod = the newest resource of that kind, since
  // that's what changes the archive page.
  const newest = (type?: string) => listed
    .filter((p) => p.component === 'resource' && p.lastmod && (!type || p.resourceType === type))
    .map((p) => p.lastmod as string)
    .sort()
    .pop();
  const resources = listed.filter((p) => p.component === 'resource');
  if (resources.length) {
    listed.push({ loc: '/resources', lastmod: newest(), component: 'archive', title: 'Resources' });
    for (const c of RESOURCE_CATEGORIES) {
      if (!resources.some((p) => p.resourceType === c.resourceType)) continue;
      listed.push({ loc: `/resources/${c.slug}`, lastmod: newest(c.resourceType), component: 'archive', title: c.label });
    }
  }
  return listed;
}
