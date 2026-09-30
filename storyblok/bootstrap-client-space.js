#!/usr/bin/env node
/**
 * The one fully-mechanical piece of the client-repo-bootstrap skill: create a
 * new, empty Storyblok space and populate it from Primer Block Space rather
 * than rebuilding ~47 component schemas by hand.
 *
 * Deliberately does NOT decide when to run — the client-repo-bootstrap skill
 * confirms with the user before invoking this, since creating a space is a
 * billing-relevant, external side effect. This script just executes once
 * called; it does not prompt.
 *
 * Copies component groups + schemas straight through the Management API,
 * authenticated only by STORYBLOK_MANAGEMENT_TOKEN — no `storyblok login`
 * needed. This used to shell out to `storyblok sync --type components`, but
 * on 2026-09-28 (Forte space 295542336573830) CLI v3.36.1 failed with "Error
 * on load components groups from source and target spaces: Not Found" even
 * though the CLI was freshly logged in and the same token could read both
 * spaces fine. Forte was finished by hand with the approach now used here.
 *
 * Two things a brand-new space needs handled that a plain copy doesn't:
 *  - Fields of type `custom` with field_type `seo-metatags` (Primer's
 *    `seo.metatags`) are rejected with a 422 ("field-type plugin(s) are not
 *    available in this space") until the SEO app is installed in the target.
 *    They're held back and listed at the end to add by hand after installing it.
 *  - Storyblok seeds new spaces with starter components (feature, grid,
 *    teaser) and a Home story whose body uses teaser/grid. primer-ui has no
 *    renderer for those ("No component found for blok teaser"), so the Home
 *    story's body is emptied. The starter components themselves are left in
 *    place — deleting schemas is a destructive call left to a human.
 *
 * Deliberately does NOT sync stories from Primer Block Space. Confirmed by
 * inspecting it directly: its `config` story has real Primer branding baked
 * in (site_name "Primer", footer tagline "Primer Inc"), and the space also
 * holds other clients' demo content (Lock 8's case study/campaign stories) —
 * syncing stories wholesale would copy both straight into every new client's
 * CMS. Only component *schemas* (empty structure, no content) are safe to
 * carry over unfiltered. Instead this creates one clean `config` story
 * directly via the Management API, seeded with the new client's own name and
 * nothing else — no placeholder nav links, no borrowed branding.
 *
 * Usage: node --env-file=.env storyblok/bootstrap-client-space.js <slug> <site-name> [--region eu]
 */
const PRIMER_BLOCK_SPACE_ID = '293131252124026';

function getArg(flag, fallback) {
  const i = process.argv.indexOf(flag);
  return i !== -1 ? process.argv[i + 1] : fallback;
}

const slug = process.argv[2];
const siteName = process.argv[3];
const region = getArg('--region', 'eu');
const token = process.env.STORYBLOK_MANAGEMENT_TOKEN;

if (!slug || slug.startsWith('--') || !siteName || siteName.startsWith('--')) {
  console.error('Usage: node --env-file=.env storyblok/bootstrap-client-space.js <slug> <site-name> [--region eu]');
  process.exit(1);
}
if (!token) {
  console.error('STORYBLOK_MANAGEMENT_TOKEN not set — run via `node --env-file=.env storyblok/bootstrap-client-space.js <slug>`');
  process.exit(1);
}

const MAPI = 'https://mapi.storyblok.com/v1';
const MAX_RETRIES = 6;

/** Management API call with backoff on 429 (a full component copy is ~50
 *  writes in a row, enough to hit the rate limit). Honors Retry-After when
 *  Storyblok sends it. Throws with the status + body on any other failure;
 *  the thrown error carries `status`/`body` so callers can react to a 422. */
async function mapi(method, path, body) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${MAPI}${path}`, {
      method,
      headers: { Authorization: token, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 429 && attempt < MAX_RETRIES) {
      const retryAfter = Number(res.headers.get('retry-after'));
      const waitMs = retryAfter > 0 ? retryAfter * 1000 : 500 * 2 ** attempt;
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }
    const text = await res.text();
    if (!res.ok) {
      const err = new Error(`Storyblok API ${res.status} on ${method} ${path}: ${text}`);
      err.status = res.status;
      err.body = text;
      throw err;
    }
    return text ? JSON.parse(text) : {};
  }
}

async function createSpace(name) {
  const { space } = await mapi('POST', '/spaces/', { space: { name } });
  return space;
}

async function listAllComponents(spaceId) {
  const all = [];
  for (let page = 1; ; page++) {
    const { components } = await mapi('GET', `/spaces/${spaceId}/components/?per_page=100&page=${page}`);
    all.push(...components);
    if (components.length < 100) return all;
  }
}

/** Creates the source's component groups in the target by name (reusing any
 *  that already exist there) and returns a source-uuid → target-uuid map.
 *  Parents are created before children so nested groups keep their nesting. */
async function syncComponentGroups(targetSpaceId) {
  const { component_groups: sourceGroups } = await mapi('GET', `/spaces/${PRIMER_BLOCK_SPACE_ID}/component_groups/`);
  const { component_groups: targetGroups } = await mapi('GET', `/spaces/${targetSpaceId}/component_groups/`);
  const targetByName = new Map(targetGroups.map((g) => [g.name, g]));
  const uuidMap = new Map();
  const idMap = new Map();

  let pending = [...sourceGroups];
  while (pending.length) {
    const ready = pending.filter((g) => !g.parent_uuid || uuidMap.has(g.parent_uuid));
    if (!ready.length) throw new Error(`Unresolvable component group parents: ${pending.map((g) => g.name).join(', ')}`);
    for (const group of ready) {
      let target = targetByName.get(group.name);
      if (!target) {
        const parentId = group.parent_id ? idMap.get(group.parent_id) : undefined;
        ({ component_group: target } = await mapi('POST', `/spaces/${targetSpaceId}/component_groups/`, {
          component_group: { name: group.name, ...(parentId ? { parent_id: parentId } : {}) },
        }));
      }
      uuidMap.set(group.uuid, target.uuid);
      idMap.set(group.id, target.id);
    }
    pending = pending.filter((g) => !ready.includes(g));
  }
  return uuidMap;
}

const isSeoMetatagsField = (field) => field?.type === 'custom' && field?.field_type === 'seo-metatags';
const isPluginFieldTypeError = (err) => err.status === 422 && /field-type plugin/i.test(err.body || '');

/** Builds the payload for one component: drops space-specific/read-only keys,
 *  remaps group uuids (the component's own group and any Blocks field's
 *  `component_group_whitelist`), and removes fields matching `holdBack`. */
function toTargetComponent(component, groupUuidMap, holdBack) {
  const { id, created_at, updated_at, real_name, all_presets, preset_id, internal_tag_ids, internal_tags_list, ...rest } =
    component;
  const remap = (uuid) => groupUuidMap.get(uuid) ?? uuid;
  const schema = {};
  const heldBack = [];
  for (const [key, field] of Object.entries(component.schema || {})) {
    if (holdBack(field)) {
      heldBack.push(key);
      continue;
    }
    schema[key] = Array.isArray(field?.component_group_whitelist)
      ? { ...field, component_group_whitelist: field.component_group_whitelist.map(remap) }
      : field;
  }
  const payload = { ...rest, schema };
  if (component.component_group_uuid) payload.component_group_uuid = remap(component.component_group_uuid);
  return { payload, heldBack };
}

/** Copies every component schema from Primer Block Space into the target:
 *  POST for new names, PUT when the name already exists (e.g. the starter
 *  `page` a new space ships with). Returns the fields held back, as
 *  "component.field" strings, for the end-of-run report. */
async function syncComponentsFromPrimerBlockSpace(targetSpaceId) {
  const groupUuidMap = await syncComponentGroups(targetSpaceId);
  console.log(`  ${groupUuidMap.size} component group(s) in place.`);

  const sourceComponents = await listAllComponents(PRIMER_BLOCK_SPACE_ID);
  const targetByName = new Map((await listAllComponents(targetSpaceId)).map((c) => [c.name, c]));
  const heldBackFields = [];

  for (const component of sourceComponents) {
    const existing = targetByName.get(component.name);
    const write = (payload) =>
      existing
        ? mapi('PUT', `/spaces/${targetSpaceId}/components/${existing.id}`, { component: payload })
        : mapi('POST', `/spaces/${targetSpaceId}/components/`, { component: payload });

    let { payload, heldBack } = toTargetComponent(component, groupUuidMap, isSeoMetatagsField);
    try {
      await write(payload);
    } catch (err) {
      // Any other plugin-backed custom field hits the same 422 as seo-metatags
      // when its app isn't installed in the target. Retry once without them.
      if (!isPluginFieldTypeError(err)) throw err;
      ({ payload, heldBack } = toTargetComponent(
        component,
        groupUuidMap,
        (field) => isSeoMetatagsField(field) || field?.type === 'custom'
      ));
      await write(payload);
    }
    heldBackFields.push(...heldBack.map((key) => `${component.name}.${key}`));
    console.log(`  ${existing ? 'updated' : 'created'} ${component.name}${heldBack.length ? ` (held back: ${heldBack.join(', ')})` : ''}`);
  }
  console.log(`  ${sourceComponents.length} component(s) copied.`);
  return heldBackFields;
}

/** A new space's starter Home story has a body of teaser/grid bloks that
 *  primer-ui can't render. Empty it (and republish) so the home page loads. */
async function emptyStarterHomeBody(targetSpaceId) {
  const { stories } = await mapi('GET', `/spaces/${targetSpaceId}/stories/?with_slug=home`);
  if (!stories?.length) {
    console.log('  No Home story found — nothing to empty.');
    return;
  }
  const { story } = await mapi('GET', `/spaces/${targetSpaceId}/stories/${stories[0].id}`);
  await mapi('PUT', `/spaces/${targetSpaceId}/stories/${story.id}`, {
    story: { ...story, content: { ...story.content, body: [] } },
    publish: 1,
  });
  console.log(`  Emptied the body of story "${story.name}" (${story.id}).`);
}

/** BaseLayout.astro fetches cdn/stories/config on every page for header/
 *  footer + site_name — without one it degrades safely (no nav, no footer,
 *  per BaseLayout's own try/catch), but a client shouldn't start from
 *  literally nothing either. Seeds only site_name; header/footer are left
 *  empty for the client to fill in themselves rather than pre-filled with
 *  placeholder nav links or borrowed branding. */
async function createConfigStory(targetSpaceId, siteName) {
  await mapi('POST', `/spaces/${targetSpaceId}/stories`, {
    story: {
      name: 'Config',
      slug: 'config',
      content: { component: 'config', site_name: siteName, header: [], footer: [] },
      is_startpage: false,
    },
    publish: 1,
  });
}

async function main() {
  console.log(`Creating Storyblok space "${slug}" (region: ${region})...`);
  const space = await createSpace(slug);
  console.log(`Created space ${space.id} (${space.name}).`);

  console.log('Copying component groups + schemas from Primer Block Space...');
  const heldBackFields = await syncComponentsFromPrimerBlockSpace(space.id);

  console.log('Emptying the starter Home story\'s body (teaser/grid bloks primer-ui can\'t render)...');
  try {
    await emptyStarterHomeBody(space.id);
  } catch (err) {
    console.error(
      `Could not empty the Home story body (${err.message}) — do it by hand in the editor, ` +
        'otherwise the home page errors with "No component found for blok teaser".'
    );
  }

  console.log(`Creating a clean config story (site_name: "${siteName}", empty header/footer)...`);
  try {
    await createConfigStory(space.id, siteName);
  } catch (err) {
    console.error(
      'config story creation failed — component schemas are in place, but you\'ll need to create it ' +
        'by hand (BaseLayout.astro reads it via cdn/stories/config; without one, header/footer just render nothing, it won\'t crash).'
    );
    throw err;
  }

  console.log('\nDone. Next steps (manual, by design):');
  console.log(`  - Space ID: ${space.id}`);
  console.log('  - Fetch the space\'s preview token (Settings > API Keys in the Storyblok UI) for STORYBLOK_TOKEN.');
  console.log('  - A Management API token is a personal, account-level token — add it to the client repo\'s .env by hand, not minted here.');
  console.log('  - Region defaults to eu; the Management API create endpoint used here does not take a region parameter directly — verify the created space\'s region in the UI and reach out to Storyblok support to move it if it landed in the wrong one.');
  if (heldBackFields.length) {
    console.log(`  - Held back (field-type plugin not installed in the new space): ${heldBackFields.join(', ')}.`);
    console.log('    Install the SEO app in the new space (Apps), then add these fields to their components by hand, matching Primer Block Space.');
  }
  console.log('  - Storyblok\'s starter components (feature, grid, teaser) are still in the space, unused. Delete them in the UI if you want a clean block list.');
  console.log('  - The config story\'s header/footer are intentionally empty — add the client\'s real logo/nav/footer content in the Storyblok editor before launch, there is no placeholder content to replace.');
}

main().catch((err) => {
  console.error(err.stack || err.message);
  process.exit(1);
});
