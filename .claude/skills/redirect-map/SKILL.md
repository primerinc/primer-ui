---
name: redirect-map
description: Maps every URL on a client's old site to its new page — builds the list from the old sitemap/WordPress, reconciles it with the client's redirect sheet or an SEO consultant's redirect map (xlsx with Action, Priority and a Decisions tab), syncs it into Storyblok › Datasources › Redirects (read by the site's redirect middleware, no deploy), checks every old URL goes straight to a 200 with a single 301, and produces the final spreadsheet for the client's developer. Use when a rebuild replaces an existing site, when the client or their SEO person sends a redirect sheet, when James asks "are the redirects right" or "what redirects still need adding", or before a domain move.
---

# Redirect map

## Why this exists

Forte replaced energysys.com and moved to a new domain.

- The client's sheet had 245 rows. 44 of them weren't in Storyblok yet, and a
  few conflicted with later slug renames.
- Old internal links inside 49 posts still pointed at energysys.com.
- Redirects live in a Storyblok datasource, not in code, so editors can add
  one without a deploy and the middleware picks it up within a minute.

The check script catches what's still wrong.

## How redirects work on a primer site

- **Storyblok › Datasources › Redirects** (slug `redirects`): the Name is the
  old path and the Value is the new path (or a full URL).
  - `/blog/*` → `/posts/*` keeps the rest of the path.
  - `/old/*` → `/resources` sends everything under `/old/` to one page.
- **Middleware** (`src/lib/redirects.ts`, called from `src/middleware.ts`):
  - matching ignores case and trailing slashes, and keeps the query string
  - an exact entry wins
  - **chains are followed:** when a page is renamed and gets its own entry
    (old slug → new slug), entries that already pointed at the old slug go
    straight to the new one. Forte's energysys → forte post renames had left
    13 old URLs redirecting twice until this went in (Forte #148)
  - a wildcard only fires when the site has no page of its own at that
    address (it renders first and redirects only on a 404). While it checks,
    the trailing-slash step stands aside, so `/category/news/` goes straight
    to the wildcard's target instead of to `/category/news` first (Forte #146:
    all 62 URLs the client's SEO person flagged were this)
  - a path with capitals goes straight to its lowercase page, or to the
    lowercase path's redirect (Forte #147)
  - the list is cached for 60 seconds
  - **old WordPress ID links:** an entry named `/?p=863` (or `/?page_id=863`)
    sends that link to its page. The ID is dropped and utm and gclid are
    kept. Only the homepage path matches. Once any ID entry exists, an
    unknown ID gets a 404 rather than the homepage (no soft 404s). These
    entries are safe to load before the code that reads them ships: older
    code treats the name as a path that never matches.
  - **paginated archives:** `/<x>/page/N` goes to `/resources`
    (`PAGED_ARCHIVE_TO`; Forte's is `/learning-hub`) when nothing else
    matches.
  - **with CDN caching,** the cache key must include `p` and `page_id`, or
    `/?p=ID` gets the cached homepage (see the launch-cutover skill)

  This is in primer-ui's `src/` since primerinc/primer-ui#3. A client
  cloned earlier ports `src/lib/redirects.ts` and the `redirects`
  middleware from primer-ui, then creates the datasource.
- **Old domain → new domain** is `OLD_HOSTS` in `src/middleware.ts`: each
  old URL looks up the datasource itself and 301s straight to its final
  page. Don't use a host rule (netlify.toml `:splat`) for this: it sends the
  URL to the same path on the new domain, which then redirects again. See
  the launch-cutover skill.
- **The goal is one redirect per old URL,** on the old apex and www, with
  and without a trailing slash, in any case. Only http:// gets a second one,
  from the host's HTTPS upgrade, which code can't avoid.

## Procedure

1. **Collect every old URL:**
   - the old site's sitemap(s)
   - the WordPress REST API: `/wp-json/wp/v2/posts?per_page=100`, pages, and
     category/tag archives if they were indexed
   - the client's sheet, if they have one
   - Search Console top pages, if the client can export them

   De-duplicate on the lower-cased path without the trailing slash.
2. **Map** each URL to a live page:
   - Prefer the specific page. Use a section index only when nothing fits.
   - Never send a whole old section to the home page.
   - Where the client's sheet disagrees with a rename that happened later,
     keep the live target and list the row for James (Forte had 11).
3. **Sync**: export the sheet as CSV (two columns: old, new), then:

   ```bash
   node --env-file=.env scripts/check-redirects.mjs --csv redirects.csv --sync           # dry run
   node --env-file=.env scripts/check-redirects.mjs --csv redirects.csv --sync --apply   # writes; backs up first
   ```

   - It never deletes entries.
   - Show James the add and change lists before running `--apply`.
4. **Check** that every row lands:

   ```bash
   node --env-file=.env scripts/check-redirects.mjs --base https://<site>.netlify.app --csv redirects.csv
   node --env-file=.env scripts/check-redirects.mjs --base https://<site>.netlify.app --from-storyblok
   ```

   - It flags a non-200 end, no redirect, more than one redirect, a 302 instead of
     a 301, loops, and landing somewhere other than the sheet's target.
   - Wildcards are skipped, so test one sample path of each by hand.
   - **Then every old URL on the old domain**, once its DNS points here:
     `node scripts/launch-check.mjs --domain <domain> --old <old.com> --urls <old-urls.txt>`
     tries each on the apex and www, with and without a trailing slash, and
     flags any that redirect more than once. The client's SEO person will
     run this kind of check; run it first.
   - Forte's final pass: 257 entries, 0 problems.
5. **Repoint links inside content**:
   - Search every story for links to the old domain and repoint them to the
     new internal paths (Forte: 89 links in 49 posts). Back up first.
   - Files under `/wp-content/uploads/` must move into Storyblok assets, or
     they die when the old server goes. A free Starter space refuses PDFs
     until a card is on the account.
6. **Final sheet for the client's developer:**
   - Write an .xlsx with the old URL, the new URL, the status and notes.
   - Keep it untracked in `docs/`. Sending it to anyone needs James's OK.

## An SEO consultant's redirect map

Forte's SEO person (2026-12-01) sent an xlsx with these tabs:
- **Start here:** who does what.
- **Redirect map:** old URL, title, backlinks, destination name, destination URL, Action, Priority P1–P4.
- **Forte pages:** each destination once, with its URL.
- **Decisions:** old pages with no clear new equivalent, for the client to pick.
- **Pattern rules:** ordered regex rules.
- **Hosts:** which subdomains move. Only the apex and www ever do.

Of 634 exact rows, 243 were right at first. Loading 376 entries and shipping the ID-link code (Forte PR #138) brought that to 621. The 13 left were all decisions for the client, a destination that wasn't live, or kept on purpose.

**Reading it:**
- Dump the Start here, Decisions, Pattern rules and Hosts tabs and read them in full. James's action items are usually the Decisions tab (for the client), filling in the new URLs (for us), the loading, and the subdomains (HubSpot, Unbounce and short-link domains for the client's marketing person).
- Only rows whose Action is "301 required" or "Optional exact 301" need entries. "Optional pattern 301" and "Covered by another rule" are handled by wildcards. "Leave 404" and "No redirect" stay as they are.
- **Blank destination URLs:** find the page in Storyblok and write a `fills.json` of `{"destination name": ["https://new/path", "note"]}`. If a page isn't published, use its section page and say so.

**The scripts** in `scripts/` are Python. Use a scratch venv with openpyxl, run them with `python3 -I`, and source the repo `.env` first (`set -a; . ./.env; set +a`).

```bash
python3 -I .claude/skills/redirect-map/scripts/reconcile.py --sheet "<map>.xlsx" --out <scratch>/rmap [--fills fills.json]
python3 -I .claude/skills/redirect-map/scripts/storyblok_redirects.py backup --out ~/Documents/<Client>-Storyblok-backups
python3 -I .claude/skills/redirect-map/scripts/storyblok_redirects.py plan --report <scratch>/rmap/report.json --out <scratch>/rmap --skip decisions.txt [--keep keep.txt]
python3 -I .claude/skills/redirect-map/scripts/storyblok_redirects.py apply --ops <scratch>/rmap/ops.json --yes
```

- **`reconcile.py`** requests every row on the live internet and sorts the misses:
  - `no-redirect`
  - `hub`: a wildcard caught it, but the sheet names a specific page
  - `wrong-page`
  - `dest-not-live`: report it, don't load it
  - `id-link`
  - `no-destination`

  Before the old domain's DNS moves, check against the new domain, since the paths are what matter. Group the report by priority. Low backlink counts mean the risk is tidiness and shared links (PDFs), not rankings: say so plainly.
- **`storyblok_redirects.py plan`:**
  - creates or updates entries
  - skips an old path where a real page lives, destinations that aren't live, and paths in `--skip` (every Decisions-tab path, including its `/?p=ID` twins)
  - **Read every UPDATE line before applying.** Use `--keep` where the current entry beats the sheet: for example the sheet sends a news item to a partner page "because the old post was broken" but the new site has a working post, or the current destination is more specific than the sheet's hub.
  - If an ID link and a path are the same old page, they go to the same place.
- **`apply`** only writes with `--yes`, and only after James's yes. Loading is live within a minute.
- **Verify:**
  - Wait a minute, then re-run `reconcile.py` into a new folder. Report before and after, and every remaining miss with its reason.
  - A few new entries still 404? Check them with `?page=zz123`; they were probably caught in the one-minute window.
  - The local dev server caches Storyblok responses: restart `npm run dev` before testing new entries locally.
- **The client's spreadsheet:** never overwrite it. Write to a copy with a "(before edits)" backup, and keep formulas (openpyxl without `data_only`).

For a plain two-column list, `scripts/check-redirects.mjs --sync` (above) is simpler.

## Rules

- Back up the datasource before any write (the script does this; one-offs
  use `storyblok/lib/backup.js`).
- Slug renames add their own redirect at the same time: old `/use-cases/x` →
  new `/use-cases/y`.
- No redirect should point at a page that's in `archive/` or unpublished.
