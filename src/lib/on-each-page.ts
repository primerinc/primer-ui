/**
 * Runs `init` once for every element matching `selector`, on the first page and
 * on each page after it.
 *
 * ClientRouter swaps the page without reloading, and a component's <script> only
 * ever runs once, so handlers attached straight from one reach only the elements
 * on the first page: everything arrived at by clicking a link stays dead until a
 * refresh. Elements that survive a swap (transition:persist) aren't set up twice.
 */
export function onEachPage<T extends Element = HTMLElement>(selector: string, init: (el: T) => void) {
  const done = new WeakSet<Element>();
  const run = () => {
    document.querySelectorAll<T>(selector).forEach((el) => {
      if (done.has(el)) return;
      done.add(el);
      init(el);
    });
  };
  document.addEventListener('astro:page-load', run);
  // astro:page-load needs the router, which the Visual Editor doesn't have
  run();
}
