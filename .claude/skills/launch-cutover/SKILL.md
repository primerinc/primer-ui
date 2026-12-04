---
name: launch-cutover
description: Takes a primer site from "preview on netlify.app showing Storyblok drafts" to "live on the client's domain" — the launch switch (CONTENT_VERSION=published), CDN caching with a signed Storyblok webhook that clears it, domains and old-domain 301s, what to read out to the client's DNS person, the certificate, the runbook for the day, the post-launch checks (scripts/launch-check.mjs, the drafts hole, PageSpeed), Search Console change of address, and the handover to the client's own accounts. Use when planning a launch date, writing the launch runbook, on launch day, when the client is about to change DNS, or when James asks "what has to happen on launch day".
---

# Launch cutover

## Why this exists

The Forte launch (forteplatform.com 2026-11-30, old domain energysys.com 2026-12-01)
worked as settings, DNS and one deploy, with no code changes on the day. The
code went in weeks earlier and was dormant until switched on. This skill gets
the next client to the same place.

**Rules that hold throughout:**
- **Deploy only when James says so,** and say what it costs (Netlify credits).
- **Never message the client, the agency or anyone else** without James's yes.
- **Never put a secret in chat, a commit or a repo file.** Write the webhook secret to a scratch file, have James save it to 1Password, then delete the scratch copy.
- **The client's DNS is theirs.** James reads them the exact changes during a call. Claude doesn't log in to it.

## The pieces

| Piece | Where | What it does |
|---|---|---|
| Launch switch | `src/lib/content-version.ts` (in primer-ui since #3) | Until `CONTENT_VERSION=published`, the site reads Storyblok drafts so the team sees edits without publishing. After it, visitors get published content only |
| Signed editor check | `isEditorRequest` in the same file | After launch, only a genuine Visual Editor request (a valid `_storyblok_tk` signature, under 12 hours old) sees drafts. A hand-typed `?_storyblok=1` gets published content: Forte's client found that hole the day after launch. Every `?_storyblok` response is `private, no-store` and `noindex` |
| Redirects | `src/lib/redirects.ts` (primer-ui) | See the `redirect-map` skill |
| robots.txt | `src/pages/robots.txt.ts` (primer-ui) | Disallows preview hosts (`*.netlify.app` and others), allows the real domain plus the Sitemap line. No switch needed |
| Canonical | `BaseLayout.astro` (primer-ui) | Drops the trailing slash, matching the sitemap. Needs `site` set in `astro.config.mjs` |
| One address per page | `trailingSlash` and `lowercase` in `src/middleware.ts` (primer-ui) | `/about/` 301s to `/about`, and `/About` 301s straight to `/about` (a capital used to 404). Both answer with a single redirect, never a chain: the wildcard redirect step strips the slash itself while it checks for a page |
| Internal links | `internalLinks` step + `src/lib/internal-links.ts` (primer-ui) | Strips the trailing slash from every internal `<a href>` as the page renders, so rich text and buttons never cost a click a redirect. Forte's client had hand-fixed 37 posts before this |
| llms.txt | `src/pages/llms.txt.ts` (primer-ui) | Built from Storyblok like the sitemap, from the same page list (`src/lib/public-pages.ts`). Per client: `MAIN_ORDER`, `LEGAL`, `OPTIONAL_TYPES`. Reads Config `legal_name` and `alternate_names` (also in the Organization JSON-LD); fill those in when the client has been renamed |
| security.txt | `references/security.txt` → `public/.well-known/` | Per client: ask them early for a security contact (Forte used its contact page). `Expires` must be under a year ahead, so put the renewal in `docs/handover.md` under yearly upkeep |
| IndexNow (Netlify) | `references/indexnow.ts` → `src/lib/`, called from the webhook | Pings Bing and the other IndexNow engines on each publish, unpublish, delete and move. Make a new key per client (`openssl rand -hex 16`), put it in `KEY` and in `public/<key>.txt`. Only the live domain pings |
| Security headers | `securityHeaders` in `src/middleware.ts` (primer-ui) | Referrer-Policy, Permissions-Policy, `frame-ancestors 'self' https://app.storyblok.com`. Never use X-Frame-Options DENY: it breaks the Visual Editor |
| CDN caching (Netlify) | `cacheHeaders` in `references/middleware.ts` | Published mode only. `Netlify-CDN-Cache-Control: public, durable, s-maxage=3600, stale-while-revalidate=86400`; browsers `max-age=0`; `Netlify-Vary: query=page\|_storyblok\|p\|page_id`. Leaving `p` and `page_id` out means `/?p=ID` gets the cached homepage. `/api`, `/guide`, editor requests and non-200s are never cached |
| Cache purge (Netlify) | `references/storyblok-webhook.ts` → `src/pages/api/` | A Storyblok publish, unpublish, delete, move or datasource change sends an HMAC-SHA1-signed POST, which calls `purgeCache()`. With no secret set it refuses everything (503) |
| Old domain 301 | `OLD_HOSTS` in `src/middleware.ts` (primer-ui, empty by default) | List the old apex and www. Each old URL then 301s straight to its final page on `site`: the Redirects entry if there is one, else the same path, lowercase, without the slash. Inert until the old domain is an alias on the site. **Never a host rule** (netlify.toml `force = true` to `:splat`, vercel.json, a Cloudflare rule): it sends every old URL to the same path first, which then redirects again (Forte, fixed in its #143). Only the apex and www, never a wildcard (product, login, status and support subdomains stay) |
| Unpublished check | `npm run check:unpublished` | Lists stories that would 404 or show stale content after the switch |

**The Netlify rows** depend on `@netlify/functions` (for `purgeCache`) and the `@astrojs/netlify` adapter. primer-ui stays on `@astrojs/node`, so a Netlify client swaps the adapter and ports these. Forte-Platform/forte is the working example.

## Weeks before

1. **Port the Netlify pieces** if the client is on Netlify. Deploy them while dormant and test on the preview:
   - The webhook should return 503 until the secret is set.
   - There should be no cache headers yet.
   - robots should Disallow.
2. **Write the runbook** from `references/forte-launch-runbook.md`, and commit it as `docs/launch-runbook.md`. Include:
   - the date and time, with both time zones if the client is abroad
   - the domains, and whether the old domain moves the same day or later (Forte's moved the day after)
   - who at the client holds the DNS
3. **Ask the client for DNS early.** On Forte this was still outstanding a week before launch.
   - Get the registrar or DNS host (Route 53, GoDaddy, Cloudflare), and a named person who can make changes during the launch window.
   - Look up the current records yourself:
     - `dig +short NS <domain>`
     - `dig +short A <domain>`
     - `dig +short CNAME www.<domain>`
     - `dig +short MX <domain>`
     - `dig +short TXT <domain>`
     - `dig +short CAA <domain>`

     The current A and CNAME values are the undo. MX, TXT and CAA stay untouched. A CAA record must allow `letsencrypt.org`.
4. **Accounts:** the client should own Netlify (a Pro team), Storyblok (a paid space plan with enough seats), the domain, GTM/GA4, HubSpot and Search Console. See `docs/handover.md`.
5. **Content:**
   - Run `prelaunch-audit` and `redirect-map`. Redirects work on the new domain straight away, and the old domain only needs DNS.
   - Get `check:unpublished` to 0. Publish, or move unwanted stories to `archive/`. Don't unpublish: before launch the site reads drafts, so unpublishing hides nothing.
6. **Tracking and forms** (the `forms-and-tracking` skill):
   - HubSpot form IDs, and the tracking-domain list including the new domain
   - the GTM container ID in config
   - the cookie banner

**Don't add the new domain in Netlify early.** Adding it as the primary makes
`<site>.netlify.app` redirect to it before its DNS exists, which breaks the
preview everyone is using. Old-domain **aliases** are safe to add early:
nothing redirects until their DNS points at Netlify.

## Day before

- Lower the TTL on the records that will change to 300s.
- Run `check:unpublished` again.
- Publish the Config story, so the popup, banner and menus are live.

## Launch (the order matters)

1. **Content:** `npm run check:unpublished` → 0. Publish Config.
2. **Netlify env:**
   - `CONTENT_VERSION=published`
   - `STORYBLOK_WEBHOOK_SECRET`: run `openssl rand -hex 32 > <scratchpad>/secret.txt` and don't print it. Mark it secret in Netlify.

   Env changes only apply on the next deploy.
3. **Storyblok webhook** (Settings › Webhooks):
   - URL: `https://<domain>/api/storyblok-webhook`, with the same secret.
   - Triggers: story published, unpublished, deleted and moved; datasource entry saved.
4. **Deploy:** the repo's manual workflow (e.g. `gh workflow run deploy-netlify.yml --ref main`, then `gh run watch`). Mention the credit cost. Check the netlify.app address now serves published content with caching.
5. **The DNS call.** Give James a script he can read out:

   > In the DNS for **<domain>**, edit two records. Don't create new ones, don't touch anything else.
   > 1. The **A record** for the bare domain (Name blank or `@`): replace its value(s) with one value, **75.2.60.5**. TTL 300. On Route 53, "Alias" stays **off**.
   > 2. The **CNAME** for **www**: change its value to **<site>.netlify.app**. TTL 300.
   > Leave the MX (email), TXT and CAA records exactly as they are.

   - **On Route 53, before they edit:** have them open **Hosted zone details** and check that its four nameservers match `dig +short NS <domain>`. A domain can have two hosted zones. On Forte, edits saved in the zone the internet wasn't reading took about 2 hours to appear.
   - **Watch from public resolvers:** `dig @1.1.1.1 +short A <domain>` and the same against `8.8.8.8`, in a background until-loop.
6. **Domains** (Netlify › Domain management), once the records resolve:
   - Add the primary domain, plus the old domain and its www as aliases.
   - Wait for the Let's Encrypt certificate to list every name.
   - **If the certificate API returns 422:** `provisionSiteTLSCertificate`, via the API or CLI, can return 422 with no reason. Don't loop on it. Ask James to click **Renew certificate** under Domain management › HTTPS; on Forte that issued at once.
7. **Storyblok preview URL:** make `https://<domain>/` the default. Remove the local dev entry only if James asks.

## Checks after

```bash
node scripts/launch-check.mjs --domain <domain> --old <olddomain.com> --paths /,/solutions/,/about-us/ --urls <old-urls.txt> --preview <site>.netlify.app
```

The script checks:
- 200 with a valid certificate, and www → apex
- a cache header on the first request and a cache hit on the second
- robots Allow plus a Sitemap line on the domain
- canonical and og:url on the domain
- old-domain paths giving a single 301 that lands on a 200
- with `--urls <file>` (every old URL from the redirect sheet), each one on the old apex and www, with and without a trailing slash, redirecting once to a 200. Ryan at Forte found 62 that redirected twice; this would have caught them
- a capitalised path redirecting once to its lowercase page
- no internal links ending in a slash on any sitemap page
- `/llms.txt` served, and `security.txt` with a Contact and a future Expires
- the preview host still Disallowing

Then:
- **http:// adds one redirect** of its own: the host upgrades `http://old.com/x` to `https://old.com/x` before any site code runs (Netlify does this for every domain on the site, with HSTS). It can't be fixed in code, so the checks only use https://. If a client's SEO person counts it, that's the reason.
- **Every sitemap page returns 200.** The sitemap may be a single `urlset`, not an index:
  `curl -s https://<domain>/sitemap.xml | grep -oE '<loc>[^<]+' | sed 's/<loc>//' | xargs -P 8 -n1 curl -s -o /dev/null -w '%{http_code}\n' | sort | uniq -c`
- **The drafts hole is closed:** `curl -sI "https://<domain>/?_storyblok=1"` shows `private, no-store` and `x-robots-tag: noindex`, and the page shows published content.
- **Cache race after any deploy:** compare a cache-busting render (`?page=zz123`) with the plain URL. If the plain one is old, a request raced the publish, so clear the cache: `POST https://api.netlify.com/api/v1/purge` with `{"site_id": "<id>"}`. The token is in `~/Library/Preferences/netlify/config.json`; never print it.
- **The webhook:** publish a small change in Storyblok. It should be live in seconds, and Netlify › Logs › Functions should show `storyblok-webhook: cache cleared`.
- **The Visual Editor** still loads drafts and shows unsaved changes.
- **On the page:** the popup or banner behaves, the mega menus open, and a form submits with `+skipform@hubspot.com`.
- **GA4 Realtime** shows page views from the new domain.
- **PageSpeed:** use pagespeed.web.dev in the browser pane. The public API's shared quota is often used up, and Lighthouse via npx may be blocked. Read the scores from `.lh-gauge__wrapper`. The usual quick wins:
  - "Read more" links get visually hidden text inside the link, not `aria-label`, because Lighthouse only counts text.
  - YouTube thumbnails use `i.ytimg.com/vi_webp/<id>/maxresdefault.webp`.
  - Only the first hero image gets `fetchpriority="high"`.
- **Search Console:** add the new domain's property, submit the sitemap, and run Change of Address from the old domain's property. This needs owner access to both.
- **Record the launch** (times, the certificate, anything left open) in the project's memory.

## Undo

- **Content wrong:** unset `CONTENT_VERSION` and redeploy. The site goes back to drafts, uncached.
- **Stale page:** Netlify › Deploys › "Clear cache and deploy", the purge API above, or wait an hour.
- **DNS wrong:**
  - Remove the domain or alias in Netlify.
  - The client puts the old A and CNAME values back.
  - Ask the client to keep the old hosting for a couple of weeks after launch.
