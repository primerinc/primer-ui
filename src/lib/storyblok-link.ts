/**
 * Turns a Storyblok Multilink into an href.
 *
 * A link picked from the story picker (linktype "story") comes back with
 * `url` empty and `cached_url` as the story's full slug with no leading slash
 * ("about", "posts/my-post"), which as an href would resolve relative to the
 * current page. Story links get a leading slash here, and the home story maps
 * to "/". URL links pass through; email links become mailto:.
 */
interface Multilink {
  url?: string;
  cached_url?: string;
  linktype?: string;
  email?: string;
  anchor?: string;
  story?: { full_slug?: string; url?: string };
}

export function linkHref(link?: Multilink | null): string | undefined {
  if (!link) return undefined;

  if (link.linktype === 'email') {
    const email = link.email || link.url;
    return email ? `mailto:${email.replace(/^mailto:/, '')}` : undefined;
  }

  if (link.linktype === 'story') {
    const slug = (link.story?.full_slug || link.cached_url || '').replace(/^\/+|\/+$/g, '');
    if (!slug && !link.anchor) return undefined;
    const path = slug === 'home' || slug === '' ? '/' : `/${slug}`;
    return link.anchor ? `${path}#${link.anchor}` : path;
  }

  const href = link.url || link.cached_url;
  return href || undefined;
}
