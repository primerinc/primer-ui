/**
 * Shared bits for posting forms to HubSpot's Forms API
 * (ContactForm.astro and ContentGate.astro).
 */

/**
 * The `context` HubSpot records with a submission: the page it came from and,
 * when present, the visitor's `hubspotutk` cookie (`hutk`), which links the
 * submission to that visitor's page history in HubSpot. The tracking code
 * only sets the cookie once a visitor allows analytics, so without consent
 * it's simply left out.
 */
export function hubspotContext() {
  const hutk = document.cookie.match(/(?:^|;\s*)hubspotutk=([^;]+)/)?.[1];
  return {
    pageUri: window.location.href,
    pageName: document.title,
    ...(hutk && { hutk }),
  };
}

/**
 * Spam check for forms posting straight to HubSpot's Forms API, which has no
 * CAPTCHA for API submissions. Two cheap traps a real visitor never trips:
 *  - a hidden `bot-field` input (off-screen, out of the tab order, hidden
 *    from screen readers) that only form-filling bots complete;
 *  - a submit within MIN_FILL_MS of the form being set up, faster than a
 *    person can type a name and email.
 * A caught submission is dropped but shown the normal success state, so the
 * bot gets no signal to adapt to.
 */
const MIN_FILL_MS = 3000;

/** Call when the form is set up on the page; stamps the start time. */
export function armSpamCheck(form: HTMLFormElement) {
  form.dataset.armedAt = String(Date.now());
}

export function looksLikeSpam(form: HTMLFormElement): boolean {
  const trap = form.querySelector<HTMLInputElement>('input[name="bot-field"]');
  if (trap?.value) return true;
  const armedAt = Number(form.dataset.armedAt);
  return Boolean(armedAt) && Date.now() - armedAt < MIN_FILL_MS;
}
