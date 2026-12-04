/**
 * The page story for a URL, or undefined when there isn't one.
 *
 * Used by [...slug].astro and by resources/[category].astro, which also gets
 * /resources/<post> because Astro matches the more specific route first. Both
 * render the result with components/StoryPage.astro.
 *
 * - The Visual Editor's live-preview payload wins when it's a page story. A
 *   payload for a non-page story (`config` opened in the editor) is ignored.
 * - A folder's start page answers to the folder's slug with a trailing slash
 *   (a Partners folder's start page is `partners/`), so that's tried second.
 */
import { useStoryblokApi, getPayload } from '@storyblok/astro';
import type { SbBlokData, ISbStoryData } from '@storyblok/astro';
import type { AstroGlobal } from 'astro';
import { contentVersion } from './content-version';
import { isPageStory } from './storyblok-payload';

export interface PageStory extends ISbStoryData<SbBlokData & {
  seo?: SbBlokData[];
  hide_nav?: boolean;
  hide_footer?: boolean;
}> {}

export async function loadStory(Astro: AstroGlobal, slug: string): Promise<PageStory | undefined> {
  const payload = await getPayload<object, PageStory>({ locals: Astro.locals });
  if (isPageStory(payload?.story)) return payload!.story;

  const api = useStoryblokApi();
  const fetchStory = async (path: string): Promise<PageStory | undefined> => {
    try {
      // resolve_relations inlines testimonials.items' referenced testimonial
      // stories in this one request — see TestimonialBlock.astro. The
      // live-preview payload path above doesn't get this param (Storyblok's
      // bridge doesn't apply it), which is why that component also resolves
      // defensively on its own.
      const { data } = await api.get(`cdn/stories/${path}`, {
        version: contentVersion(Astro.url),
        resolve_relations: 'testimonials.items',
      });
      return isPageStory(data.story) ? data.story : undefined;
    } catch {
      return undefined;
    }
  };
  return (await fetchStory(slug)) ?? (await fetchStory(`${slug}/`));
}
