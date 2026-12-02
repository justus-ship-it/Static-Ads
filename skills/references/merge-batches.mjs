/**
 * Two or more finished batches merged into one (2026-11-22, the owner on Aether Athletics: "I have a batch of ads
 * (static images) on Nov 22 and another one created on Nov 19. I would like to merge these two into one so I can
 * publish it as one ad set").
 *
 *   node skills/references/merge-batches.mjs --brand-dir brands/{gym} --sources a,b [--batch id] [--dry-run]
 *   node skills/references/merge-batches.mjs --brand-dir brands/{gym} --add-to merged-id --sources c [--dry-run]
 *
 * The merged batch is a NEW batch, and its ads are the sources' ads AS THEY ARE: every ad that is not excluded is
 * copied with its feed image, its Stories version and its video, renumbered in the sources' order, with the owner's
 * Keep carried over. Nothing is generated, rendered or re-encoded, and no model is called. The sources are left
 * exactly as they were (nothing is deleted or moved); each is marked `merged_into`, so the panel stops asking for it
 * to be published by itself.
 *
 * ONE AD SET needs one area. An image or a card has its area, offer and audience printed on it, so those are never
 * changed here: the merged batch takes them from its images. A video has no words in the picture — its area, offer
 * and audience are only how the campaign and the ad set are named — so a video takes the images' words. Images that
 * name two areas make two ad sets, and that is said; images with two different offers are refused (a campaign is one
 * offer).
 *
 * Like a batch of added videos, a merged batch is never run (`MERGED_NO_RUN`): to change an ad, change it in the
 * batch it came from and merge again. More ads join one through `addToMerged` (below). `brief.imported` and `batch.imported` say "merged".
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, cpSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { join, resolve, dirname } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

export const MERGED = "merged";                       // brief.imported / batch.imported
export const MERGED_NO_RUN = "this batch is other batches merged into one, as they are: there is nothing to generate or run here. Its Stories versions and its words are changed from its Publish Ads screen (Sources): each is made in the batch the ad came from and brought back";
export const ADSET_ADS = 50;                          // Meta's limit of ads in an ad set, paused ones included

const readJson = (p) => { try { return JSON.parse(readFileSync(p, "utf-8")); } catch { return null; } };
const slug = (s) => String(s).toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "batch";
const okId = (id) => /^[a-z0-9][a-z0-9-]{0,79}$/.test(String(id || ""));
const norm = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
const same = (a, b) => norm(a).toLowerCase() === norm(b).toLowerCase();
/** An ad whose words are printed in the picture (an image or a card): they cannot be changed by a merge. A video's are only names. */
const printed = (ad) => !ad.video_file;

/** The decisions of a batch as the merge reads them. */
const reviewOf = (out) => readJson(join(out, "review.json")) || { ads: {}, photos: {} };
const kindOf = (ad) => (ad.video_file ? "video" : ad.card ? "card" : "image");
/** Where an ad first came from: a merged batch's ad keeps the batch and folder it was copied from, so it is never in one batch twice. */
const originOf = (ad, from) => (ad.merged ? { batch: ad.merged.batch, folder: ad.merged.folder, candidate: ad.merged.candidate ?? null, photos: ad.merged.photos || [] } : { batch: from, folder: ad.folder, candidate: ad.candidate ?? null, photos: ad.photos || [] });
const originKey = (o) => `${o.batch}/${o.folder}`;

/**
 * A source batch as the merge reads it: its ads that are not excluded, each with its Stories file and the scene facts
 * of its photos. `take: "kept"` takes only the ads the owner kept (an ad not looked at stays behind); `leave` is the
 * ads the owner chose to leave out this time, as "{batch}/{folder}". `list` is every ad that could go, for the picker.
 */
function readSource(dir, id, { take = "open", leave = null } = {}) {
  const out = join(dir, "outputs", id), batch = readJson(join(out, "batch.json")), brief = readJson(join(dir, "batches", id, "brief.json"));
  if (!batch || !Array.isArray(batch.ads) || !brief) return { id, why: `${id} has no finished ads to merge` };
  const review = reviewOf(out), stories = readJson(join(out, "stories.json")), record = readJson(join(out, "publish.json"));
  const storyOf = new Map((stories?.ads || []).filter((s) => existsSync(join(out, s.file))).map((s) => [s.folder, s.file]));
  const visuals = Object.fromEntries((readJson(join(out, "visuals.json"))?.visuals || []).map((v) => [v.id, v])), photoOf = Object.fromEntries((batch.photos || []).map((p) => [p.id, p]));
  const gone = new Set(Object.entries(review.photos || {}).filter(([, v]) => v === "exclude").map(([k]) => k)), out_ = leave instanceof Set ? leave : new Set(leave || []);
  const ads = [], list = [], left = { excluded: 0, flagged: 0, missing: 0, unpicked: 0, chosen: 0 }; let open = 0;
  for (const a of batch.ads) {
    if (review.ads?.[a.folder] === "exclude" || (a.photos || []).some((p) => gone.has(p))) { left.excluded++; continue; }
    if (a.video?.flags?.length) { left.flagged++; continue; }              // a video with a line waiting for the owner's decision is decided where it was made
    if (!existsSync(join(out, a.file)) || (a.video_file && !existsSync(join(out, a.video_file)))) { left.missing++; continue; }
    const kept = review.ads?.[a.folder] === "keep"; if (!kept) open++;
    if (take === "kept" && !kept) { left.unpicked++; continue; }
    const story = storyOf.get(a.folder) || (a.story_file && existsSync(join(out, a.story_file)) ? a.story_file : null), key = `${id}/${a.folder}`, origin = originOf(a, id);
    list.push({ key, from: id, folder: a.folder, file: `${id}/${a.file}`, kind: kindOf(a), kept, area: a.location, story: !!story, left: out_.has(key) });
    if (out_.has(key)) { left.chosen++; continue; }
    const seen = a.merged ? a.merged.visuals || [] : (a.photos || []).map((p) => (visuals[p] ? { id: p, scene_id: visuals[p].scene_id || null, tags: visuals[p].tags || null, room: visuals[p].room || null } : photoOf[p]?.kind === "real" ? { id: p, scene_id: "real photo", tags: null, room: null } : null)).filter(Boolean);
    ads.push({ ad: a, story, kept, key, origin, visuals: seen });
  }
  return { id, out, brief, batch, ads, list, left, open, on_meta: Object.keys(record?.ads || {}).length, merged_into: brief.merged_into || null, imported: brief.imported || null };
}

/** An ad of a merged batch, copied from its source: the source's ad as it is, under this batch's folder name. */
function adFrom(x, folder, location, words, extra = {}) {
  const { merged: _m, story_file: _s, ...a } = x.ad, re = (p) => (p ? p.replace(x.ad.folder, folder) : p);
  return { ...a, folder, file: re(a.file), ...(a.video_file ? { video_file: re(a.video_file) } : {}), ...(x.story ? { story_file: re(x.story) } : {}), location, words,
    // Its photos belong to the batch it came from: here the ad stands by itself, with what its photos were on record.
    photos: [], photo_files: [], replaced: null,
    merged: { batch: x.origin.batch, folder: x.origin.folder, candidate: x.origin.candidate ?? null, photos: x.origin.photos || [], visuals: x.visuals, ...extra } };
}
const numbersIn = (out, batch) => Math.max(100, Number(batch?.numbered) || 0, ...[...(batch?.ads || []).map((a) => a.folder), ...(existsSync(out) ? readdirSync(out) : [])].map((f) => Number(String(f).match(/^(\d+)-/)?.[1] || 0)));
const videoKinds = (ads) => { const kinds = {}; for (const a of ads) if (a.video_file) { const k = a.video?.kind || "presenter"; kinds[k] = (kinds[k] || 0) + 1; } return kinds; };

/**
 * What merging these batches comes to, with nothing written:
 *   { ready, problems[], notes[], batch_id, offer, audience, locations[], sources[{ id, ads, kept, left }], ads, images, videos, cards, by_location }
 */
export function mergePlan({ brandDir, sources, batchId = null, take = {}, leave = [], now = new Date() }) {
  const dir = resolve(brandDir), problems = [], notes = [];
  if (!existsSync(join(dir, "gym-profile.json"))) throw new Error(`no gym at ${dir}`);
  const ids = [...new Set((sources || []).map(String))];
  if (ids.length < 2) problems.push("choose two batches or more to merge");
  if (ids.length > 6) problems.push("at most six batches are merged at once");
  const out_ = new Set(leave || []), read = ids.filter(okId).map((id) => readSource(dir, id, { take: take?.[id], leave: out_ }));
  for (const id of ids) if (!okId(id)) problems.push(`"${id}" is not a batch`);
  for (const s of read) {
    if (s.why) { problems.push(s.why); continue; }
    if (s.on_meta) problems.push(`${s.id} is on Facebook already (${s.on_meta} ad${s.on_meta === 1 ? "" : "s"}): merging it would make those ads a second time`);
    if (s.imported === MERGED) problems.push(`${s.id} is itself a merged batch: merge the batches it came from`);
    if (!s.ads.length) problems.push(`${s.id} has no ad left to merge: ${s.left.chosen || s.left.unpicked ? "every one is left out" : "every one is excluded"}`);
  }
  const good = read.filter((s) => !s.why), all = good.flatMap((s) => s.ads.map((x) => ({ ...x, from: s.id })));
  const fixed = all.filter((x) => printed(x.ad)), free = all.filter((x) => !printed(x.ad));
  // The words: the images' own (they are printed on them). Videos take them.
  const offers = [...new Map(fixed.map((x) => [norm(x.ad.words?.offer).toLowerCase(), norm(x.ad.words?.offer)])).values()].filter(Boolean);
  if (offers.length > 1) problems.push(`the images name ${offers.length} different offers (${offers.map((o) => `"${o}"`).join(", ")}): a campaign is one offer, so change the words in one batch first (Change words re-renders it at no cost)`);
  const offer = offers[0] || norm(free[0]?.ad.words?.offer) || norm(good[0]?.brief?.offer);
  if (!offer) problems.push("the batches name no offer");
  const auds = [...new Map(fixed.map((x) => [norm(x.ad.words?.audience).toLowerCase(), x.ad.words?.audience ?? null])).values()];
  if (auds.length > 1) notes.push(`the images call out ${auds.length} different audiences (${auds.map((a) => (a ? `"${a}"` : "nobody in particular")).join(", ")}): each ad keeps its own, and the campaign is named for the first`);
  const audience = fixed.length ? (auds[0] ?? null) : (free[0]?.ad.words?.audience ?? good[0]?.brief?.audience ?? null);
  const areas = [...new Map(fixed.map((x) => [norm(x.ad.location).toUpperCase(), x.ad.location])).values()];
  // A video goes to the images' area when they have one; with two areas it keeps its own when that is one of them, else the first.
  const areaFor = (x) => (printed(x.ad) ? x.ad.location : !areas.length ? x.ad.location : areas.find((l) => same(l, x.ad.location)) || areas[0]);
  const moved = free.filter((x) => areas.length && !same(areaFor(x), x.ad.location));
  if (moved.length) notes.push(`${moved.length} video${moved.length === 1 ? "" : "s"} made for ${[...new Set(moved.map((x) => x.ad.location))].join(", ")} ${moved.length === 1 ? "goes" : "go"} to the area ${areas[0]} with the images, so they are one ad set. Nothing is printed on a video: its area is only the ad set's name`);
  const by_location = {}; for (const x of all) { const l = areaFor(x); by_location[l] = (by_location[l] || 0) + 1; }
  const locations = Object.keys(by_location);
  if (locations.length > 1) notes.push(`the ads name ${locations.length} areas (${locations.join(", ")}): that is ${locations.length} ad sets, one for each. For one ad set, re-render one batch with the other's area first (Change words, at no cost)`);
  for (const [l, n] of Object.entries(by_location)) if (n > ADSET_ADS) notes.push(`${l} would hold ${n} ads: Facebook allows ${ADSET_ADS} in an ad set, so exclude ${n - ADSET_ADS} on Pick Ads before publishing`);
  for (const s of good) {
    if (s.left.flagged) notes.push(`${s.id}: ${s.left.flagged} video${s.left.flagged === 1 ? "" : "s"} with a line waiting for your decision ${s.left.flagged === 1 ? "is" : "are"} left out: decide on Pick Ads there, then merge again`);
    if (s.left.missing) notes.push(`${s.id}: ${s.left.missing} ad${s.left.missing === 1 ? "" : "s"} whose file is no longer on disk ${s.left.missing === 1 ? "is" : "are"} left out`);
    if (s.merged_into && existsSync(join(dir, "outputs", s.merged_into, "batch.json"))) notes.push(`${s.id} is already in the merged batch ${s.merged_into}: its ads will be in both`);
  }
  const noStory = all.filter((x) => printed(x.ad) && !x.story).length;
  if (noStory) notes.push(`${noStory} image${noStory === 1 ? " has" : "s have"} no Stories version: the merged batch makes them afterwards (Sources → Make Stories versions), or they run on the feed image alone`);
  let id = batchId;
  if (id == null) { const base = `${now.toISOString().slice(0, 10)}-${slug(offer || "batch").slice(0, 44)}-merged`; id = base; for (let n = 2; existsSync(join(dir, "batches", id)) || existsSync(join(dir, "outputs", id)); n++) id = `${base}-${n}`; }
  else if (!okId(id)) problems.push("the new batch's name is lower-case letters, digits and dashes");
  else if (existsSync(join(dir, "batches", id)) || existsSync(join(dir, "outputs", id))) problems.push(`a batch called ${id} is already there: nothing is written over it`);
  return { ready: !problems.length, problems, notes, batch_id: id, offer: offer || null, audience, locations, by_location,
    sources: good.map((s) => ({ id: s.id, ads: s.ads.length, kept: s.ads.filter((x) => x.kept).length, left: s.left, of: s.batch.ads.length, open: s.open, take: take?.[s.id] === "kept" ? "kept" : "open" })),
    list: good.flatMap((s) => s.list), no_story: noStory,
    ads: all.length, images: all.filter((x) => !x.ad.video_file && !x.ad.card).length, videos: free.length, cards: all.filter((x) => x.ad.card).length,
    _all: all, _areaFor: areaFor, _dir: dir, _good: good };
}

/**
 * Merge the batches: a new batch with the sources' ads as they are. Returns the plan with `dir`. Throws in words
 * when the plan has problems. The sources are only marked (`merged_into` on their briefs).
 */
export function mergeBatches({ brandDir, sources, batchId = null, take = {}, leave = [], now = new Date(), log = () => {} }) {
  const plan = mergePlan({ brandDir, sources, batchId, take, leave, now });
  if (!plan.ready) throw new Error(`these batches cannot be merged:\n- ${plan.problems.join("\n- ")}`);
  const dir = plan._dir, id = plan.batch_id, out = join(dir, "outputs", id), briefDir = join(dir, "batches", id);
  mkdirSync(briefDir, { recursive: true }); mkdirSync(out, { recursive: true });
  const ads = [], picks = {}; let no = 101;
  for (const x of plan._all) {
    const a = x.ad, src = join(dir, "outputs", x.from), rest = a.folder.replace(/^\d+-/, ""), folder = `${no++}-${rest}`;
    cpSync(join(src, a.folder), join(out, folder), { recursive: true });
    const location = plan._areaFor(x), words = printed(a) ? a.words : { ...a.words, location, audience: plan.audience ?? null, offer: plan.offer };
    ads.push(adFrom(x, folder, location, words));
    if (x.kept) picks[folder] = "keep";
    log(`${folder} ← ${x.from}/${a.folder}`);
  }
  const made = now.toISOString(), first = plan._good[0], seconds = Math.round(ads.reduce((t, a) => t + (a.video?.seconds || 0), 0));
  const kinds = {}; for (const a of ads) if (a.video_file) { const k = a.video?.kind || "presenter"; kinds[k] = (kinds[k] || 0) + 1; }
  writeFileSync(join(briefDir, "brief.json"), JSON.stringify({ batch_id: id, offer: plan.offer, locations: plan.locations, audience: plan.audience ?? null, free: false, generated: 0, real: [], imported: MERGED, merged_from: plan.sources.map((s) => s.id) }, null, 2) + "\n");
  writeFileSync(join(out, "batch.json"), JSON.stringify({ batch_id: id, made, imported: MERGED, merged_from: plan.sources.map((s) => ({ batch: s.id, ads: s.ads })), ratio: ads.find((a) => !a.video_file)?.ratio || first.batch.ratio || "4x5", ...(first.batch.look ? { look: first.batch.look } : {}),
    image_calls: 0, image_calls_this_run: 0, photos: [], ...(Object.keys(kinds).length ? { videos: kinds, video_seconds: seconds } : {}), failed: [], numbered: no - 1, ...remembered({}, plan, take, leave), ads }, null, 2) + "\n");
  writeFileSync(join(out, "progress.json"), JSON.stringify({ batch_id: id, run: "merge", started: made, stage: "done", calls: 0, ads: ads.length, failed: 0, error: null, photos: {}, updated: made, image_calls: 0 }, null, 2) + "\n");
  writeFileSync(join(out, "review.json"), JSON.stringify({ ads: picks, photos: {}, updated: made }, null, 2) + "\n");
  // The copy and the publish settings come along from the first source that has them: the owner's work, not to be done twice.
  for (const f of ["copy.json", "publish-settings.json"]) { const from = plan._good.find((s) => existsSync(join(s.out, f))); if (from) { cpSync(join(from.out, f), join(out, f)); log(`${f} ← ${from.id}`); } }
  // A video's own copy (drafts marked `for` its id: testimonial-video.mjs) and what was read of it come along from every source.
  const base = readJson(join(out, "copy.json")) || { drafted: null, drafts: [] }, have = new Set((base.drafts || []).map((d) => d.id)), readings = {};
  for (const s of plan._good) {
    for (const d of readJson(join(s.out, "copy.json"))?.drafts || []) if (d.for && !have.has(d.id)) { base.drafts.push(d); have.add(d.id); }
    Object.assign(readings, readJson(join(s.out, "testimonials.json"))?.videos || {});
  }
  if (base.drafts.length) writeFileSync(join(out, "copy.json"), JSON.stringify(base, null, 2) + "\n");
  if (Object.keys(readings).length) writeFileSync(join(out, "testimonials.json"), JSON.stringify({ videos: readings }, null, 2) + "\n");
  for (const s of plan._good) { const p = join(dir, "batches", s.id, "brief.json"), b = readJson(p); if (b) { b.merged_into = id; writeFileSync(p, JSON.stringify(b, null, 2) + "\n"); } }
  const { list: _l, ...said } = planView(plan);
  return { ...said, dir: out };
}

/** What a merged batch remembers of how it was put together, so that Update brings what the owner asked for and no more:
 *  the batches he took only the kept ads from (`take`), and the ads he chose to leave out (`left_out`, by where they first came from). */
function remembered(batch, plan, take, leave) {
  const out_ = new Set(leave || []), keys = new Set(batch.left_out || []);
  for (const s of plan._good) for (const l of s.list) { const o = originKey(originOf(s.batch.ads.find((a) => a.folder === l.folder), s.id)); if (out_.has(l.key)) keys.add(o); else if (!l.left) keys.delete(o); }
  const t = { ...(batch.take || {}) }; for (const s of plan._good) if (s.imported !== MERGED) { if (take?.[s.id] === "kept") t[s.id] = "kept"; else delete t[s.id]; }
  return { ...(Object.keys(t).length ? { take: t } : { take: undefined }), ...(keys.size ? { left_out: [...keys] } : { left_out: undefined }) };
}

/** The merged batch a source went into, while that batch is still there (a discarded one frees the source again). */
export function mergedInto(brandDir, brief) {
  const id = brief?.merged_into;
  return id && okId(id) && existsSync(join(resolve(brandDir), "outputs", id, "batch.json")) && existsSync(join(resolve(brandDir), "batches", id, "brief.json")) ? id : null;
}

/**
 * More ads for a merged batch (2026-11-28, the owner: "new ads into a merged batch"). Both merged campaigns were on
 * Facebook, and a merged batch can take no new photo, so refreshing their creative meant a new campaign. Here the ads
 * of other finished batches JOIN a merged batch: numbered on from its last ad, with the owner's Keep carried — and
 * nothing that is there moves (its ads, their folders, the picks, the copy, the settings and the record of what is on
 * Facebook). The same rules as a merge: an image's offer must be the batch's; an image that names an area the batch
 * does not have is a new ad set, said first; a video takes the batch's area. An ad that is already here (the same
 * batch and folder it first came from) is left out, so adding a source again brings only what is new in it.
 *
 *   addPlan      — what adding comes to, nothing written
 *   addToMerged  — does it; returns the plan with `dir`
 *
 * `absorb` (2026-12-02) lets a source be a merged batch itself: its ads move here, each keeping the batch it first came
 * from, and the emptied merged batch is set aside (never deleted). `take`, `leave`: as for a merge. `skip`: ads already
 * here under another folder name (Update's own matching).
 */
export function addPlan({ brandDir, batchId, sources, absorb = false, take = {}, leave = [], skip = null }) {
  const dir = resolve(brandDir), problems = [], notes = [];
  if (!existsSync(join(dir, "gym-profile.json"))) throw new Error(`no gym at ${dir}`);
  const id = String(batchId || ""), out = join(dir, "outputs", id);
  const brief = okId(id) ? readJson(join(dir, "batches", id, "brief.json")) : null, batch = okId(id) ? readJson(join(out, "batch.json")) : null;
  if (!brief || !batch || !Array.isArray(batch.ads) || brief.imported !== MERGED) throw new Error("ads are added to a merged batch only, and that is not one");
  const onMeta = !!readJson(join(out, "publish.json"))?.campaign?.id;
  const ids = [...new Set((sources || []).map(String))].filter((s) => s !== id);
  if (!ids.length) problems.push("choose a batch whose ads to add");
  if (ids.length > 6) problems.push("at most six batches are added at once");
  for (const s of ids) if (!okId(s)) problems.push(`"${s}" is not a batch`);
  const out_ = new Set(leave || []), read = ids.filter(okId).map((s) => readSource(dir, s, { take: take?.[s], leave: out_ }));
  for (const s of read) {
    if (s.why) { problems.push(s.why.replace("to merge", "to add")); continue; }
    if (s.on_meta) problems.push(`${s.id} is on Facebook already (${s.on_meta} ad${s.on_meta === 1 ? "" : "s"}): adding it would make those ads a second time`);
    if (s.imported === MERGED && !absorb) problems.push(`${s.id} is itself a merged batch: add the batches it came from`);
    if (!s.ads.length) problems.push(`${s.id} has no ad left to add: ${s.left.chosen || s.left.unpicked ? "every one is left out" : "every one is excluded"}`);
  }
  const here = new Set([...batch.ads.filter((a) => a.merged).map((a) => originKey(a.merged)), ...(skip || [])]);
  const good = read.filter((s) => !s.why).map((s) => ({ ...s, fresh: s.ads.filter((x) => { const k = originKey(x.origin); if (here.has(k)) return false; here.add(k); return true; }) }));
  for (const s of good) if (s.ads.length && !s.fresh.length) problems.push(`every ad of ${s.id} that is not excluded is already in this batch`);
  const all = good.flatMap((s) => s.fresh.map((x) => ({ ...x, from: s.id })));
  const fixed = all.filter((x) => printed(x.ad)), free = all.filter((x) => !printed(x.ad));
  // The words: this batch's own. An image prints its offer, so another offer cannot join the campaign.
  const offer = norm(brief.offer), other = [...new Map(fixed.filter((x) => !same(x.ad.words?.offer, offer)).map((x) => [norm(x.ad.words?.offer).toLowerCase(), norm(x.ad.words?.offer)])).values()];
  if (other.length) problems.push(`the images to add name another offer (${other.map((o) => `"${o}"`).join(", ")}) and this batch's is "${offer}": a campaign is one offer, so change the words in that batch first (Change words re-renders it at no cost)`);
  const auds = [...new Map(fixed.filter((x) => !same(x.ad.words?.audience, brief.audience)).map((x) => [norm(x.ad.words?.audience).toLowerCase(), x.ad.words?.audience ?? null])).values()];
  if (auds.length) notes.push(`some images to add call out ${auds.map((a) => (a ? `"${a}"` : "nobody in particular")).join(", ")} and this batch calls out ${brief.audience ? `"${brief.audience}"` : "nobody in particular"}: each ad keeps its own`);
  // The areas: this batch's, and any an added image names beside them (a new ad set).
  const had = (brief.locations?.length ? brief.locations : [...new Map(batch.ads.map((a) => [norm(a.location).toUpperCase(), a.location])).values()]).slice(), areas = had.slice();
  for (const x of fixed) if (!areas.some((l) => same(l, x.ad.location))) areas.push(x.ad.location);
  const areaFor = (x) => areas.find((l) => same(l, x.ad.location)) || (printed(x.ad) ? x.ad.location : areas[0]);
  const fresh = areas.slice(had.length);
  for (const l of fresh) { const n = fixed.filter((x) => same(areaFor(x), l)).length; notes.push(`${n} image${n === 1 ? " names" : "s name"} the area ${l}, which this batch does not have: that is a new ad set${onMeta ? ", made by the next create" : ""}. For the ad set this batch has, re-render that batch with its area first (Change words, at no cost)`); }
  const moved = free.filter((x) => !same(areaFor(x), x.ad.location));
  if (moved.length) notes.push(`${moved.length} video${moved.length === 1 ? "" : "s"} made for ${[...new Set(moved.map((x) => x.ad.location))].join(", ")} ${moved.length === 1 ? "goes" : "go"} to the area ${areas[0]} with this batch's ads. Nothing is printed on a video: its area is only the ad set's name`);
  // Room: what each area holds now (the ads not excluded) and what it would hold.
  const review = reviewOf(out), have = {}, adds = {};
  for (const a of batch.ads) if (review.ads?.[a.folder] !== "exclude") { const l = areas.find((k) => same(k, a.location)) || a.location; have[l] = (have[l] || 0) + 1; }
  for (const x of all) { const l = areaFor(x); adds[l] = (adds[l] || 0) + 1; }
  const by_location = {}; for (const l of new Set([...Object.keys(have), ...Object.keys(adds)])) by_location[l] = { have: have[l] || 0, adds: adds[l] || 0, after: (have[l] || 0) + (adds[l] || 0) };
  for (const [l, n] of Object.entries(by_location)) if (n.adds && n.after > ADSET_ADS) {
    const fit = Math.max(0, ADSET_ADS - n.have), over = n.after - ADSET_ADS;
    notes.push(`${l} holds ${n.have} ad${n.have === 1 ? "" : "s"} and this adds ${n.adds}: Facebook allows ${ADSET_ADS} in an ad set, paused ones included, so ${fit ? `only ${fit} of them ${fit === 1 ? "fits" : "fit"}` : "none of them fits"} as it is. ${onMeta ? `To make room, exclude ${over} of the old ads on Pick Ads and pause them on Facebook: the create then offers to archive them` : `Exclude ${over} on Pick Ads before publishing`}`);
  }
  for (const s of good) {
    const already = s.ads.length - s.fresh.length;
    if (already && s.fresh.length) notes.push(`${s.id}: ${already} of its ads ${already === 1 ? "is" : "are"} in this batch already and ${already === 1 ? "is" : "are"} not added again`);
    if (s.left.flagged) notes.push(`${s.id}: ${s.left.flagged} video${s.left.flagged === 1 ? "" : "s"} with a line waiting for your decision ${s.left.flagged === 1 ? "is" : "are"} left out: decide on Pick Ads there, then add again`);
    if (s.left.missing) notes.push(`${s.id}: ${s.left.missing} ad${s.left.missing === 1 ? "" : "s"} whose file is no longer on disk ${s.left.missing === 1 ? "is" : "are"} left out`);
    if (s.imported === MERGED) notes.push(`${s.id} is a merged batch itself: its ads move here and it is set aside, never deleted. Undo puts it back`);
    else if (s.merged_into && s.merged_into !== id && !ids.includes(s.merged_into) && existsSync(join(dir, "outputs", s.merged_into, "batch.json"))) notes.push(`${s.id} is already in the merged batch ${s.merged_into}: its ads will be in both`);
  }
  const noStory = all.filter((x) => printed(x.ad) && !x.ad.card && !x.story).length;
  if (noStory) notes.push(`${noStory} image${noStory === 1 ? " has" : "s have"} no Stories version: the merged batch makes them afterwards (Sources → Make Stories versions), or they run on the feed image alone`);
  return { ready: !problems.length, problems, notes, batch_id: id, on_meta: onMeta, offer: offer || null, audience: brief.audience ?? null, locations: areas, new_locations: fresh, by_location,
    sources: good.map((s) => ({ id: s.id, ads: s.fresh.length, kept: s.fresh.filter((x) => x.kept).length, left: s.left, of: s.batch.ads.length, already: s.ads.length - s.fresh.length, open: s.open, take: take?.[s.id] === "kept" ? "kept" : "open", ...(s.imported === MERGED ? { merged: true } : {}) })),
    list: good.flatMap((s) => s.list), no_story: noStory, absorbed: good.filter((s) => s.imported === MERGED).map((s) => s.id),
    was: batch.ads.length, adds: all.length, images: all.filter((x) => !x.ad.video_file && !x.ad.card).length, videos: free.length, cards: all.filter((x) => x.ad.card).length,
    _all: all, _areaFor: areaFor, _dir: dir, _good: good };
}

// ── A merged batch, opened to be changed ─────────────────────────────────────
const stamp = (now) => now.toISOString().slice(0, 19).replace(/[:T]/g, "");
function openMerged(brandDir, batchId, why = "that is not a merged batch") {
  const dir = resolve(brandDir), id = String(batchId || ""), out = join(dir, "outputs", id), bp = join(dir, "batches", id, "brief.json");
  if (!existsSync(join(dir, "gym-profile.json"))) throw new Error(`no gym at ${dir}`);
  const brief = okId(id) ? readJson(bp) : null, batch = okId(id) ? readJson(join(out, "batch.json")) : null;
  if (!brief || !batch || !Array.isArray(batch.ads) || brief.imported !== MERGED) throw new Error(why);
  return { dir, id, out, bp, brief, batch, review: reviewOf(out), record: readJson(join(out, "publish.json")) };
}
/** The batch's own files, written again from what it holds: where its ads first came from, its areas, its videos, its picks. */
function settle(ctx, at) {
  const { id, out, bp, brief, batch, review } = ctx, counts = new Map();
  for (const a of batch.ads) if (a.merged) counts.set(a.merged.batch, (counts.get(a.merged.batch) || 0) + 1);
  batch.merged_from = [...new Set([...(batch.merged_from || []).map((f) => f.batch || f), ...counts.keys()])].filter((b) => counts.has(b)).map((b) => ({ batch: b, ads: counts.get(b) }));
  const kinds = videoKinds(batch.ads); delete batch.videos; delete batch.video_seconds;
  if (Object.keys(kinds).length) Object.assign(batch, { videos: kinds, video_seconds: Math.round(batch.ads.reduce((t, a) => t + (a.video?.seconds || 0), 0)) });
  const areas = []; for (const l of [...(brief.locations || []), ...batch.ads.map((a) => a.location)]) if (l && !areas.some((k) => same(k, l)) && batch.ads.some((a) => same(a.location, l))) areas.push(l);
  if (areas.length) brief.locations = areas;
  brief.merged_from = batch.merged_from.map((f) => f.batch);
  for (const f of Object.keys(review.ads || {})) if (!batch.ads.some((a) => a.folder === f)) delete review.ads[f];
  writeFileSync(join(out, "batch.json"), JSON.stringify(batch, null, 2) + "\n");
  writeFileSync(bp, JSON.stringify(brief, null, 2) + "\n");
  writeFileSync(join(out, "review.json"), JSON.stringify({ ...review, ads: review.ads || {}, photos: review.photos || {}, updated: at }, null, 2) + "\n");
  const prog = readJson(join(out, "progress.json")); if (prog) writeFileSync(join(out, "progress.json"), JSON.stringify({ ...prog, ads: batch.ads.length, updated: at }, null, 2) + "\n");
  return id;
}
/** The plan's ads copied in, numbered on from the last number this batch has ever used, with the owner's Keeps. */
function addInto(ctx, plan, day, log = () => {}) {
  const { dir, out, batch, review } = ctx, added = []; let no = numbersIn(out, batch) + 1;
  for (const x of plan._all) {
    const a = x.ad, folder = `${no++}-${a.folder.replace(/^\d+-/, "")}`;
    cpSync(join(dir, "outputs", x.from, a.folder), join(out, folder), { recursive: true });
    const location = plan._areaFor(x), words = printed(a) ? a.words : { ...a.words, location, audience: plan.audience ?? null, offer: plan.offer };
    batch.ads.push(adFrom(x, folder, location, words, { added: day }));
    (review.ads ||= {}); if (x.kept) review.ads[folder] = "keep";
    added.push(folder); log(`${folder} ← ${x.from}/${a.folder}`);
  }
  batch.numbered = no - 1;
  return added;
}
/** One step in a merged batch's history: what Undo reverses. */
function step(ctx, at, entry) {
  const h = ctx.batch.history || [], e = { n: h.length + 1, at, ...entry };
  ctx.batch.history = [...h, e];
  return e;
}
const nextStep = (batch) => (batch.history || []).length + 1;
const writeBrief = (dir, id, b) => writeFileSync(join(dir, "batches", id, "brief.json"), JSON.stringify(b, null, 2) + "\n");

/** A batch set aside in outputs/_discarded with its brief (never deleted); `putBack` is its undo. */
export function setAsideBatch(dir, id, now = new Date()) {
  const out = join(dir, "outputs", id), kept = join("outputs", "_discarded", `${id}-${stamp(now)}`);
  mkdirSync(join(dir, "outputs", "_discarded"), { recursive: true });
  if (existsSync(out)) { renameSync(out, join(dir, kept)); try { renameSync(join(dir, "batches", id, "brief.json"), join(dir, kept, "brief.json")); } catch {} }
  rmSync(join(dir, "batches", id), { recursive: true, force: true });
  return kept;
}
function putBack(dir, id, kept) {
  mkdirSync(join(dir, "batches", id), { recursive: true });
  renameSync(join(dir, kept, "brief.json"), join(dir, "batches", id, "brief.json"));
  renameSync(join(dir, kept), join(dir, "outputs", id));
}

export function addToMerged({ brandDir, batchId, sources, absorb = false, take = {}, leave = [], now = new Date(), log = () => {} }) {
  const plan = addPlan({ brandDir, batchId, sources, absorb, take, leave });
  if (!plan.ready) throw new Error(`these ads cannot be added:\n- ${plan.problems.join("\n- ")}`);
  const ctx = openMerged(brandDir, batchId), { dir, id, out, batch } = ctx, at = now.toISOString(), memo = { take: batch.take || null, left_out: batch.left_out || null };
  const added = addInto(ctx, plan, at.slice(0, 10), log);
  // The copy and the publish settings stay the owner's; a batch that has none yet takes the first source's.
  for (const f of ["copy.json", "publish-settings.json"]) if (!existsSync(join(out, f))) { const from = plan._good.find((s) => existsSync(join(s.out, f))); if (from) { cpSync(join(from.out, f), join(out, f)); log(`${f} ← ${from.id}`); } }
  // A video's own copy and what was read of it come along.
  const base = readJson(join(out, "copy.json")) || { drafted: null, drafts: [] }, have = new Set((base.drafts || []).map((d) => d.id)), readings = readJson(join(out, "testimonials.json"))?.videos || {};
  let drafts = 0, reads = 0;
  for (const s of plan._good) {
    for (const d of readJson(join(s.out, "copy.json"))?.drafts || []) if (d.for && !have.has(d.id)) { base.drafts.push(d); have.add(d.id); drafts++; }
    for (const [k, v] of Object.entries(readJson(join(s.out, "testimonials.json"))?.videos || {})) if (!readings[k]) { readings[k] = v; reads++; }
  }
  if (drafts) writeFileSync(join(out, "copy.json"), JSON.stringify(base, null, 2) + "\n");
  if (reads) writeFileSync(join(out, "testimonials.json"), JSON.stringify({ videos: readings }, null, 2) + "\n");
  // The sources are marked; a merged batch that was a source is emptied into this one and set aside.
  const marks = [], absorbed = [];
  for (const s of plan._good.filter((x) => x.imported !== MERGED)) { const b = readJson(join(dir, "batches", s.id, "brief.json")); if (b && !b.merged_into) { b.merged_into = id; writeBrief(dir, s.id, b); marks.push({ batch: s.id, was: null }); } }
  for (const s of plan._good.filter((x) => x.imported === MERGED)) {
    for (const src of new Set([...(s.brief.merged_from || []), ...(s.batch.merged_from || []).map((f) => f.batch || f)])) { const b = okId(src) ? readJson(join(dir, "batches", src, "brief.json")) : null; if (b?.merged_into === s.id) { b.merged_into = id; writeBrief(dir, src, b); marks.push({ batch: src, was: s.id }); } }
    absorbed.push({ id: s.id, kept: setAsideBatch(dir, s.id, now) }); log(`${s.id} is set aside in ${absorbed.at(-1).kept}`);
  }
  Object.assign(batch, remembered(batch, plan, take, leave));
  batch.added = [...(batch.added || []), { at, sources: plan.sources.map((s) => ({ batch: s.id, ads: s.ads })), ads: added }];
  step(ctx, at, { kind: "add", text: `${added.length} ad${added.length === 1 ? "" : "s"} added from ${plan.sources.map((s) => s.id).join(", ")}`, added, marks, absorbed, memo });
  settle(ctx, at);
  const { list: _l, ...said } = planView(plan);
  return { ...said, ads: batch.ads.length, added, dir: out };
}

// ── One Merge for any batches (2026-12-02) ───────────────────────────────────
/**
 * The owner: "merge batches with complete freedom". Tick any finished batches — plain ones, added videos, merged ones —
 * and this says what merging them means, with nothing written:
 *   no merged batch among them        → mode "new": a new merged batch (mergePlan)
 *   one merged batch or more          → mode "join": the others join `target` (addPlan); the other merged batches are
 *                                       emptied into it and set aside. The target is the one on Facebook when there is
 *                                       one (so nothing is uploaded twice), else `into`, else the oldest.
 * `total` is the ads the batch would hold (the ones not excluded) and `areas` each ad set's count: the confirmation
 * names `total`. A plain batch that is on Facebook by itself is refused: its ads are a campaign already.
 */
export function mergeAnyPlan({ brandDir, sources, into = null, take = {}, leave = [], now = new Date() }) {
  const dir = resolve(brandDir), ids = [...new Set((sources || []).map(String))];
  if (!existsSync(join(dir, "gym-profile.json"))) throw new Error(`no gym at ${dir}`);
  const merged = ids.filter(okId).map((id) => ({ id, brief: readJson(join(dir, "batches", id, "brief.json")), batch: readJson(join(dir, "outputs", id, "batch.json")), live: !!readJson(join(dir, "outputs", id, "publish.json"))?.campaign?.id })).filter((x) => x.brief?.imported === MERGED && Array.isArray(x.batch?.ads));
  if (!merged.length) {
    const p = mergePlan({ brandDir, sources: ids, take, leave, now });
    return { mode: "new", target: null, targets: [], absorbed: [], ...p, total: p.ads, areas: Object.entries(p.by_location).map(([area, n]) => ({ area, have: 0, adds: n, after: n })) };
  }
  const live = merged.filter((x) => x.live), byAge = merged.slice().sort((a, b) => String(a.batch.made || "").localeCompare(String(b.batch.made || "")));
  const target = live[0]?.id || (into && merged.some((x) => x.id === into) ? into : byAge[0].id);
  const p = addPlan({ brandDir, batchId: target, sources: ids.filter((x) => x !== target), absorb: true, take, leave });
  if (ids.length < 2) { p.problems.length = 0; p.problems.push("choose two batches or more to merge"); }
  if (live.length > 1) p.problems.push(`${live.map((x) => x.id).join(" and ")} are both on Facebook already, as ${live.length} campaigns: they cannot become one batch`);
  const areas = Object.entries(p.by_location).map(([area, n]) => ({ area, ...n }));
  return { mode: "join", target, targets: live.length ? [target] : merged.map((x) => x.id), ...p, ready: !p.problems.length, ads: p.adds, total: areas.reduce((t, a) => t + a.after, 0), areas };
}
export function mergeAny({ brandDir, sources, into = null, take = {}, leave = [], now = new Date(), log = () => {} }) {
  const plan = mergeAnyPlan({ brandDir, sources, into, take, leave, now });
  if (!plan.ready) throw new Error(`these batches cannot be merged:\n- ${plan.problems.join("\n- ")}`);
  if (plan.mode === "new") return { mode: "new", target: null, ...mergeBatches({ brandDir, sources, batchId: plan.batch_id, take, leave, now, log }), total: plan.total };
  const made = addToMerged({ brandDir, batchId: plan.target, sources: [...new Set((sources || []).map(String))].filter((x) => x !== plan.target), absorb: true, take, leave, now, log });
  return { mode: "join", target: plan.target, ...made, total: plan.total };
}

// ── The sources of a merged batch: Update, Remove, Undo (2026-12-02) ─────────
const sha = (p) => createHash("sha1").update(readFileSync(p)).digest("hex");
/** Is the source's file another file than our copy of it? A copy is never older than what it was copied from, so only a source changed since is read in full. */
function differs(src, dst) {
  if (!existsSync(src)) return false;
  if (!existsSync(dst)) return true;
  const a = statSync(src), b = statSync(dst);
  return a.size !== b.size || (a.mtimeMs > b.mtimeMs && sha(src) !== sha(dst));
}
/** Every ad of a batch, excluded or not, as Update reads it. */
function readAll(dir, id) {
  const out = join(dir, "outputs", id), batch = readJson(join(out, "batch.json")), brief = readJson(join(dir, "batches", id, "brief.json"));
  if (!batch || !Array.isArray(batch.ads) || !brief) return null;
  const review = reviewOf(out), storyOf = new Map((readJson(join(out, "stories.json"))?.ads || []).filter((s) => existsSync(join(out, s.file))).map((s) => [s.folder, s.file]));
  const visuals = Object.fromEntries((readJson(join(out, "visuals.json"))?.visuals || []).map((v) => [v.id, v])), photoOf = Object.fromEntries((batch.photos || []).map((p) => [p.id, p]));
  return { id, out, brief, batch, items: batch.ads.map((a) => ({ ad: a, origin: originOf(a, id),
    story: storyOf.get(a.folder) || (a.story_file && existsSync(join(out, a.story_file)) ? a.story_file : null),
    visuals: a.merged ? a.merged.visuals || [] : (a.photos || []).map((p) => (visuals[p] ? { id: p, scene_id: visuals[p].scene_id || null, tags: visuals[p].tags || null, room: visuals[p].room || null } : photoOf[p]?.kind === "real" ? { id: p, scene_id: "real photo", tags: null, room: null } : null)).filter(Boolean) })) };
}
/** The source's ad an ad here was copied from: by its folder; when a re-render has renamed it, by its candidate and area. */
function matchIn(src, a) {
  let m = src.items.find((i) => i.ad.folder === a.merged.folder) || null;
  if (m && a.merged.candidate && m.ad.candidate && m.ad.candidate !== a.merged.candidate) m = null;
  if (!m && a.merged.candidate) m = src.items.find((i) => i.ad.candidate === a.merged.candidate && kindOf(i.ad) === kindOf(a) && (!printed(a) || same(i.ad.location, a.location))) || null;
  return m && existsSync(join(src.out, m.ad.file)) ? m : null;
}

/**
 * What Update would bring from the batches a merged batch's ads came from, with nothing written:
 *   sources[{ id, there, here, fresh, stories, changed, gone, skipped }] — `fresh`: ads there that are not excluded and
 *   not here (never one the owner left out, nor an ad not looked at from a batch he took only the kept ads of);
 *   `stories`: ads here that have no Stories version and whose source now has one; `changed`: ads whose image, video,
 *   Stories version or printed words are no longer what was copied; `gone`: ads whose source ad is no longer there.
 * The owner's picks here are never touched: a new ad comes with the Keep it has there, an ad already here keeps its own.
 */
export function updatePlan({ brandDir, batchId, sources = null }) {
  const ctx = openMerged(brandDir, batchId), { dir, out, batch, brief, record } = ctx, problems = [], notes = [];
  const origins = [...new Set(batch.ads.filter((a) => a.merged).map((a) => a.merged.batch))], ids = sources ? [...new Set(sources.map(String))] : origins;
  for (const s of ids) if (!origins.includes(s)) problems.push(`${s} is not one of the batches this batch's ads came from`);
  const rows = [], work = [], addIds = [], matched = new Set();
  for (const sid of ids.filter((s) => origins.includes(s))) {
    const src = readAll(dir, sid), mine = batch.ads.filter((a) => a.merged?.batch === sid), row = { id: sid, there: !!src, here: mine.length, fresh: 0, stories: 0, changed: 0, gone: 0, skipped: 0 };
    rows.push(row);
    if (!src) continue;
    for (const a of mine) {
      const m = matchIn(src, a);
      if (!m) { row.gone++; continue; }
      matched.add(`${sid}/${m.ad.folder}`);
      const story = a.story_file && existsSync(join(out, a.story_file)) ? a.story_file : null;
      const files = differs(join(src.out, m.ad.file), join(out, a.file)) || !!(a.video_file && m.ad.video_file && differs(join(src.out, m.ad.video_file), join(out, a.video_file))) || !!(story && m.story && differs(join(src.out, m.story), join(out, story)));
      const words = printed(a) && JSON.stringify(m.ad.words || null) !== JSON.stringify(a.words || null), gain = !story && !!m.story && kindOf(a) === "image";
      if (!files && !words && !gain) continue;
      if (printed(a) && !same(m.ad.words?.offer, brief.offer)) { row.skipped++; continue; }
      if (files || words) row.changed++; else row.stories++;
      work.push({ ad: a, m, src, why: files || words ? "changed" : "story", on_meta: !!record?.ads?.[a.folder] });
    }
    if (src.brief.imported === MERGED) continue;
    const fresh = readSource(dir, sid, { take: batch.take?.[sid] }), here = new Set(batch.ads.filter((a) => a.merged).map((a) => originKey(a.merged))), leftOut = new Set(batch.left_out || []);
    row.fresh = fresh.why ? 0 : fresh.ads.filter((x) => { const k = originKey(x.origin); return !here.has(k) && !matched.has(k) && !leftOut.has(k); }).length;
    if (row.fresh) addIds.push(sid);
  }
  let add = null;
  if (addIds.length) { add = addPlan({ brandDir, batchId, sources: addIds, take: batch.take || {}, leave: batch.left_out || [], skip: matched }); problems.push(...add.problems); notes.push(...add.notes); }
  const gone = rows.reduce((t, r) => t + r.gone, 0), skipped = rows.reduce((t, r) => t + r.skipped, 0), remade = work.filter((w) => w.why === "changed" && w.on_meta).length;
  for (const r of rows) if (!r.there) notes.push(`${r.id} is no longer there: its ${r.here} ad${r.here === 1 ? " stays" : "s stay"} here as ${r.here === 1 ? "it is" : "they are"}`);
  if (gone) notes.push(`${gone} ad${gone === 1 ? "" : "s"} here ${gone === 1 ? "is" : "are"} no longer in the batch ${gone === 1 ? "it" : "they"} came from: ${gone === 1 ? "it stays" : "they stay"} here as ${gone === 1 ? "it is" : "they are"}`);
  if (skipped) notes.push(`${skipped} image${skipped === 1 ? " now names" : "s now name"} another offer in the batch ${skipped === 1 ? "it" : "they"} came from: a campaign is one offer, so ${skipped === 1 ? "it is" : "they are"} left as ${skipped === 1 ? "it is" : "they are"} here`);
  if (remade) notes.push(`${remade} of the changed ads ${remade === 1 ? "is" : "are"} on Facebook: the next create makes ${remade === 1 ? "it" : "them"} again as ${remade === 1 ? "a new ad" : "new ads"} beside the old`);
  const fresh = add?.adds || 0, stories = work.filter((w) => w.why === "story").length, changed = work.length - stories;
  return { ready: !problems.length, problems, notes, batch_id: ctx.id, on_meta: !!record?.campaign?.id, sources: rows, fresh, stories, changed, changes: fresh + work.length, remade,
    ...(add ? { by_location: add.by_location, new_locations: add.new_locations } : {}), _ctx: ctx, _work: work, _add: add };
}
export function updateSources({ brandDir, batchId, sources = null, as = null, allowEmpty = false, now = new Date(), log = () => {} }) {
  const plan = updatePlan({ brandDir, batchId, sources });
  if (!plan.ready) throw new Error(`this batch cannot be updated:\n- ${plan.problems.join("\n- ")}`);
  if (!plan.changes && !allowEmpty) throw new Error("nothing has changed in the batches these ads came from");
  const ctx = plan._ctx, { out, batch, brief } = ctx, at = now.toISOString(), n = nextStep(batch), held = join(".history", String(n)), replaced = [];
  for (const w of plan._work) {
    const a = w.ad, i = batch.ads.indexOf(a);
    mkdirSync(join(out, held), { recursive: true }); renameSync(join(out, a.folder), join(out, held, a.folder));
    cpSync(join(w.src.out, w.m.ad.folder), join(out, a.folder), { recursive: true });
    const location = printed(a) ? (brief.locations || []).find((l) => same(l, w.m.ad.location)) || w.m.ad.location : a.location;
    const words = printed(a) ? w.m.ad.words : { ...w.m.ad.words, location, audience: brief.audience ?? null, offer: brief.offer };
    batch.ads[i] = adFrom(w.m, a.folder, location, words, { ...(a.merged.added ? { added: a.merged.added } : {}), updated: at.slice(0, 10) });
    replaced.push({ folder: a.folder, before: a }); log(`${a.folder} ← ${w.src.id}/${w.m.ad.folder} (${w.why === "story" ? "its Stories version" : "changed there"})`);
  }
  const added = plan._add ? addInto(ctx, plan._add, at.slice(0, 10), log) : [];
  const said = [added.length && `${added.length} new ad${added.length === 1 ? "" : "s"}`, plan.stories && `${plan.stories} Stories version${plan.stories === 1 ? "" : "s"}`, plan.changed && `${plan.changed} changed ad${plan.changed === 1 ? "" : "s"}`].filter(Boolean).join(", ") || "nothing new";
  step(ctx, at, { kind: "update", text: `Updated from ${plan.sources.filter((r) => r.fresh || r.stories || r.changed).map((r) => r.id).join(", ") || "its sources"}: ${said}`, added, replaced, held, ...(as || {}) });
  settle(ctx, at);
  const { _ctx, _work, _add, ...view } = plan;
  return { ...view, added, replaced: replaced.map((r) => r.folder), ads: batch.ads.length };
}

/** What taking a source's ads out of a merged batch comes to, nothing written. */
export function removePlan({ brandDir, batchId, source }) {
  const ctx = openMerged(brandDir, batchId), { batch, review, record } = ctx, problems = [], notes = [];
  const mine = batch.ads.filter((a) => a.merged?.batch === source);
  if (!mine.length) problems.push(`${source} has no ad in this batch`);
  else if (mine.length === batch.ads.length) problems.push("these are the only ads here: undo the merge instead (the batch is set aside, never deleted)");
  const live = mine.filter((a) => record?.ads?.[a.folder]?.id && !record.ads[a.folder].archived);
  if (live.length) notes.push(`${live.length} of them ${live.length === 1 ? "is" : "are"} on Facebook and ${live.length === 1 ? "stays" : "stay"} there as ${live.length === 1 ? "it is" : "they are"}: pause ${live.length === 1 ? "it" : "them"} in Ads Manager (or Review Data → Pause on Meta). When the ad set is full, the next create offers to archive the paused ones`);
  return { ready: !problems.length, problems, notes, batch_id: ctx.id, source, ads: mine.length, kept: mine.filter((a) => review.ads?.[a.folder] === "keep").length, on_meta: live.length, left: batch.ads.length - mine.length, _ctx: ctx, _mine: mine };
}
export function removeSource({ brandDir, batchId, source, now = new Date(), log = () => {} }) {
  const plan = removePlan({ brandDir, batchId, source });
  if (!plan.ready) throw new Error(`these ads cannot be taken out:\n- ${plan.problems.join("\n- ")}`);
  const ctx = plan._ctx, { dir, id, out, batch, review } = ctx, at = now.toISOString(), n = nextStep(batch), held = join(".history", String(n)), removed = [], marks = [];
  mkdirSync(join(out, held), { recursive: true });
  for (const a of plan._mine) {
    removed.push({ ad: a, pick: review.ads?.[a.folder] ?? null, index: batch.ads.indexOf(a) });
    if (existsSync(join(out, a.folder))) renameSync(join(out, a.folder), join(out, held, a.folder));
    log(`${a.folder} is set aside`);
  }
  batch.ads = batch.ads.filter((a) => !plan._mine.includes(a));
  const sb = okId(source) ? readJson(join(dir, "batches", source, "brief.json")) : null;
  if (sb?.merged_into === id) { delete sb.merged_into; writeBrief(dir, source, sb); marks.push({ batch: source, was: id, cleared: true }); }
  step(ctx, at, { kind: "remove", text: `${removed.length} ad${removed.length === 1 ? "" : "s"} from ${source} taken out`, removed, held, marks });
  settle(ctx, at);
  const { _ctx, _mine, ...view } = plan;
  return { ...view, removed: removed.map((r) => r.ad.folder), ads: batch.ads.length };
}

/** What undoing the last step of a merged batch comes to (an add, an update or a source taken out), nothing written. */
export function undoPlan({ brandDir, batchId }) {
  const ctx = openMerged(brandDir, batchId), { dir, out, batch, record } = ctx, h = (batch.history || []).filter((e) => !e.undone).pop(), problems = [];
  if (!h) return { ready: false, problems: ["there is no step here to undo. To undo the whole merge, use Undo the merge: the batch is set aside, never deleted"], batch_id: ctx.id, step: null };
  if (h.no_undo) problems.push(`the last step ${h.kind === "words" ? "changed the words" : "made Stories versions"} in the batches the ads came from, and that is not undone from here${h.kind === "words" ? ": change the words back instead" : ""}`);
  const live = (h.added || []).filter((f) => record?.ads?.[f]?.id);
  if (live.length) problems.push(`${live.length} of the ads this step added ${live.length === 1 ? "is" : "are"} on Facebook already: exclude ${live.length === 1 ? "it" : "them"} on Pick Ads instead`);
  for (const a of h.absorbed || []) {
    if (existsSync(join(dir, "outputs", a.id)) || existsSync(join(dir, "batches", a.id))) problems.push(`a batch called ${a.id} is there again, so the one set aside cannot be put back`);
    else if (!existsSync(join(dir, a.kept, "brief.json"))) problems.push(`${a.id} is no longer in ${a.kept}`);
  }
  for (const r of [...(h.removed || []).map((x) => x.ad.folder), ...(h.replaced || []).map((x) => x.folder)]) if (!existsSync(join(out, h.held, r))) problems.push(`${r} is no longer in this batch's set-aside folder`);
  const does = h.kind === "add" ? `the ${h.added.length} ad${h.added.length === 1 ? "" : "s"} it added leave this batch${(h.absorbed || []).length ? `, and ${h.absorbed.map((a) => a.id).join(", ")} ${h.absorbed.length === 1 ? "is" : "are"} put back` : ""}`
    : h.kind === "remove" ? `the ${h.removed.length} ad${h.removed.length === 1 ? "" : "s"} taken out come back, with your picks`
    : `${[(h.added || []).length && `the ${h.added.length} new ad${h.added.length === 1 ? "" : "s"} leave`, (h.replaced || []).length && `${h.replaced.length} ad${h.replaced.length === 1 ? " is" : "s are"} put back as ${h.replaced.length === 1 ? "it was" : "they were"}`].filter(Boolean).join(" and ") || "nothing changes"}`;
  return { ready: !problems.length, problems, batch_id: ctx.id, step: { n: h.n, kind: h.kind, at: h.at, text: h.text }, does, _ctx: ctx, _h: h };
}
export function undoLast({ brandDir, batchId, now = new Date(), log = () => {} }) {
  const plan = undoPlan({ brandDir, batchId });
  if (!plan.ready) throw new Error(`this cannot be undone:\n- ${plan.problems.join("\n- ")}`);
  const ctx = plan._ctx, h = plan._h, { dir, id, out, batch, review } = ctx, at = now.toISOString(), gone = join(".undone", String(h.n));
  const aside = (folder, sub = "") => { if (!existsSync(join(out, folder))) return; mkdirSync(join(out, gone, sub), { recursive: true }); renameSync(join(out, folder), join(out, gone, sub, folder)); };
  for (const f of h.added || []) { aside(f); batch.ads = batch.ads.filter((a) => a.folder !== f); delete review.ads?.[f]; log(`${f} leaves`); }
  for (const r of h.replaced || []) { aside(r.folder, "after"); renameSync(join(out, h.held, r.folder), join(out, r.folder)); const i = batch.ads.findIndex((a) => a.folder === r.folder); if (i >= 0) batch.ads[i] = r.before; else batch.ads.push(r.before); log(`${r.folder} is as it was`); }
  for (const r of (h.removed || []).slice().sort((a, b) => a.index - b.index)) { renameSync(join(out, h.held, r.ad.folder), join(out, r.ad.folder)); batch.ads.splice(Math.min(r.index, batch.ads.length), 0, r.ad); if (r.pick) (review.ads ||= {})[r.ad.folder] = r.pick; log(`${r.ad.folder} is back`); }
  for (const a of h.absorbed || []) { putBack(dir, a.id, a.kept); log(`${a.id} is back`); }
  for (const m of h.marks || []) { const b = readJson(join(dir, "batches", m.batch, "brief.json")); if (!b) continue; if (m.cleared || m.was) b.merged_into = m.cleared ? id : m.was; else if (b.merged_into === id) delete b.merged_into; writeBrief(dir, m.batch, b); }
  if (h.memo) { for (const k of ["take", "left_out"]) { if (h.memo[k]) batch[k] = h.memo[k]; else delete batch[k]; } }
  if (h.kind === "add") batch.added = (batch.added || []).filter((x) => x.at !== h.at);
  batch.history = (batch.history || []).map((e) => (e.n === h.n ? { ...e, undone: at } : e));
  settle(ctx, at);
  return { batch_id: id, undone: plan.step, ads: batch.ads.length };
}

/** A merged batch's Sources card: each batch its ads came from with what Update would bring, the steps so far, and what Undo would do. */
export function sourcesView({ brandDir, batchId }) {
  const u = updatePlan({ brandDir, batchId }), ctx = u._ctx, { batch, review, record } = ctx, un = undoPlan({ brandDir, batchId });
  return { batch_id: ctx.id, on_meta: u.on_meta, ads: batch.ads.length, changes: u.changes, notes: u.notes, problems: u.problems,
    sources: u.sources.map((r) => { const mine = batch.ads.filter((a) => a.merged?.batch === r.id); return { ...r, kept: mine.filter((a) => review.ads?.[a.folder] === "keep").length, excluded: mine.filter((a) => review.ads?.[a.folder] === "exclude").length,
      on_meta: mine.filter((a) => record?.ads?.[a.folder]?.id).length, only: mine.length === batch.ads.length, take: batch.take?.[r.id] === "kept" ? "kept" : "open", left_out: (batch.left_out || []).filter((k) => k.startsWith(`${r.id}/`)).length }; }),
    history: (batch.history || []).map((e) => ({ n: e.n, at: e.at, kind: e.kind, text: e.text, undone: e.undone || null })),
    undo: un.step ? { ready: un.ready, step: un.step, does: un.does || null, why: un.problems[0] || null } : null };
}

// ── Stories versions and new words from inside a merged batch (2026-12-02) ───
/** The picks file a Stories run reads, written again from the batch's decisions (the panel's own writer does the same after a run). */
function refreshSelections(dir, id) {
  const out = join(dir, "outputs", id), batch = readJson(join(out, "batch.json"));
  if (!batch || (!existsSync(join(out, "review.json")) && existsSync(join(out, "selections.json")))) return;     // a gallery-era picks file is the only record of its decisions
  const d = reviewOf(out), stories = new Map((readJson(join(out, "stories.json"))?.ads || []).filter((a) => existsSync(join(out, a.file))).map((a) => [a.folder, a.file]));
  const excluded = batch.ads.filter((a) => d.ads?.[a.folder] === "exclude" || (a.photos || []).some((p) => d.photos?.[p] === "exclude")).map((a) => a.folder).sort(), sel = { excluded };
  for (const a of batch.ads) if (!excluded.includes(a.folder)) sel[a.folder] = a.video_file ? { "9x16": a.video_file } : { [a.ratio || batch.ratio || "1x1"]: a.file, ...(stories.has(a.folder) ? { "9x16": stories.get(a.folder) } : a.story_file && existsSync(join(out, a.story_file)) ? { "9x16": a.story_file } : {}) };
  writeFileSync(join(out, "selections.json"), JSON.stringify(sel, null, 2) + "\n");
}
/**
 * The images of a merged batch that have no Stories version, by the batch they came from, nothing written. A Stories
 * version is made where the photo is — in that batch — and brought here by Update.
 *   sources[{ id, ads, folders[], photos, on_file, why }] · ads (to make) · photos · on_file (made there already) · cap
 */
export function storiesPlan({ brandDir, batchId }) {
  const ctx = openMerged(brandDir, batchId), { dir, out, batch, review } = ctx, rows = new Map(), notes = [];
  for (const a of batch.ads) {
    if (!a.merged || kindOf(a) !== "image" || review.ads?.[a.folder] === "exclude" || (a.story_file && existsSync(join(out, a.story_file)))) continue;
    if (!rows.has(a.merged.batch)) rows.set(a.merged.batch, { id: a.merged.batch, src: readAll(dir, a.merged.batch), ads: 0, folders: [], pids: new Set(), on_file: 0, lost: 0 });
    const r = rows.get(a.merged.batch), m = r.src ? matchIn(r.src, a) : null;
    if (!m) { r.lost++; continue; }
    if (m.story) { r.on_file++; continue; }
    r.ads++; r.folders.push(m.ad.folder); r.pids.add((m.ad.photos || [])[0] || m.ad.folder);
  }
  const sources = [...rows.values()].map((r) => ({ id: r.id, ads: r.ads, folders: r.folders, photos: r.pids.size, on_file: r.on_file, lost: r.lost,
    why: !r.src ? "it is no longer there" : r.src.brief.imported ? "its ads were added as they are, so there is no photo to make a Stories version from" : null }));
  const can = sources.filter((s) => !s.why), ads = can.reduce((t, s) => t + s.ads, 0), photos = can.reduce((t, s) => t + s.photos, 0), on_file = can.reduce((t, s) => t + s.on_file, 0);
  const stuck = sources.filter((s) => s.why).reduce((t, s) => t + s.ads + s.on_file + s.lost, 0) + can.reduce((t, s) => t + s.lost, 0);
  if (stuck) notes.push(`${stuck} image${stuck === 1 ? "" : "s"} cannot get a Stories version: the batch ${stuck === 1 ? "it" : "they"} came from is no longer there, or the ad is no longer in it`);
  return { ready: ads + on_file > 0, batch_id: ctx.id, sources, ads, photos, on_file, stuck, cap: photos * 2, notes };
}
/**
 * Make them: a Stories run in each source batch for those ads alone, under ONE cap of image calls for the lot, then
 * Update brings the versions here. `deps.runStories` is the Stories run (make-stories.mjs → runStories).
 */
export async function makeStoriesFor({ brandDir, batchId, maxCalls, deps = {}, now = new Date(), log = console.log }) {
  if (!Number.isInteger(maxCalls) || maxCalls < 0) throw new Error("max-calls must be a whole number");
  const plan = storiesPlan({ brandDir, batchId }), dir = resolve(brandDir);
  if (!plan.ready) throw new Error("every image here that can have a Stories version has one");
  const run = deps.runStories || (await import("./make-stories.mjs")).runStories; let left = maxCalls, used = 0;
  for (const s of plan.sources.filter((x) => !x.why && x.folders.length)) {
    const spend = () => readJson(join(dir, "outputs", s.id, "spend.json"))?.stories_image_calls || 0, before = spend();
    log(`· ${s.id}: Stories versions for ${s.folders.length} ad${s.folders.length === 1 ? "" : "s"} (${left} image call${left === 1 ? "" : "s"} left of ${maxCalls})`);
    refreshSelections(dir, s.id);
    await run({ brandDir: dir, batchId: s.id, maxCalls: before + left, only: s.folders, log });
    const spent = Math.max(0, spend() - before); used += spent; left = Math.max(0, left - spent);
  }
  const after = updatePlan({ brandDir, batchId });
  if (!after.changes) { log("· no Stories version was made: nothing to bring here"); return { batch_id: plan.batch_id, calls: used, stories: 0 }; }
  const r = updateSources({ brandDir, batchId, now, as: { kind: "stories", no_undo: true }, log: (m) => log(`  ${m}`) });
  log(`· ${r.stories} Stories version${r.stories === 1 ? "" : "s"} brought into ${plan.batch_id}${r.changed ? `, ${r.changed} changed ad${r.changed === 1 ? "" : "s"}` : ""}${r.added.length ? `, ${r.added.length} new ad${r.added.length === 1 ? "" : "s"}` : ""} · ${used} image call${used === 1 ? "" : "s"} used`);
  return { batch_id: plan.batch_id, calls: used, stories: r.stories, changed: r.changed, added: r.added.length };
}

/**
 * New words for a merged batch, nothing written: the offer, the audience, an area's name. An image's words are printed
 * on it, so each batch the images came from is re-rendered with the new words (free, no image call), its Stories
 * versions with it, and the ads come back here by Update; a video's words are only names and are set here.
 *   { ready, problems, notes, was, now, sources[{ id, how: render | same | videos | gone, images, videos, stories }], renders, images, videos, on_meta }
 * `check(words)` is the renderer's own rule for an ad's words (validateInputs): the caller passes it.
 */
export function wordsPlan({ brandDir, batchId, offer, audience, areas = {}, check = null }) {
  const ctx = openMerged(brandDir, batchId), { dir, batch, brief, record } = ctx, problems = [], notes = [];
  const area = (l) => { const e = Object.entries(areas || {}).find(([o]) => same(o, l)); return e && norm(e[1]) ? norm(e[1]) : l; };
  const was = { offer: brief.offer, audience: brief.audience ?? null, locations: brief.locations || [] };
  const next = { offer: offer == null ? brief.offer : norm(offer), audience: audience === undefined ? brief.audience ?? null : norm(audience) || null, locations: was.locations.map(area) };
  const changed = { offer: next.offer !== was.offer, audience: next.audience !== was.audience, areas: next.locations.some((l, i) => l !== was.locations[i]) };
  if (!changed.offer && !changed.audience && !changed.areas) problems.push("these are the words the batch has already");
  if (!next.offer) problems.push("the offer is required");
  if (new Set(next.locations.map((l) => l.toUpperCase())).size !== next.locations.length) problems.push("two areas would have the same name: one ad set is one area");
  if (check) for (const location of next.locations) for (const e of check({ location, audience: next.audience, offer: next.offer })) if (!problems.includes(e)) problems.push(e);
  const rows = [];
  for (const sid of [...new Set(batch.ads.filter((a) => a.merged).map((a) => a.merged.batch))]) {
    const mine = batch.ads.filter((a) => a.merged.batch === sid), images = mine.filter(printed).length, videos = mine.length - images, src = readAll(dir, sid);
    if (!src) { rows.push({ id: sid, how: "gone", images, videos }); if (images) problems.push(`${images} image${images === 1 ? "" : "s"} came from ${sid}, which is no longer there, so ${images === 1 ? "it" : "they"} cannot be re-rendered with new words: take that batch's ads out first (Sources → Remove)`); continue; }
    if (src.brief.imported) { rows.push({ id: sid, how: "videos", images, videos }); continue; }
    const to = { offer: changed.offer ? next.offer : src.brief.offer, audience: changed.audience ? next.audience : src.brief.audience ?? null, locations: (src.brief.locations || []).map(area) };
    const sameWords = to.offer === src.brief.offer && to.audience === (src.brief.audience ?? null) && to.locations.every((l, i) => l === src.brief.locations[i]);
    rows.push({ id: sid, how: sameWords ? "same" : "render", images, videos, stories: existsSync(join(src.out, "stories.json")), to });
    if (!sameWords && src.brief.merged_into && src.brief.merged_into !== ctx.id && existsSync(join(dir, "outputs", src.brief.merged_into, "batch.json"))) notes.push(`${sid} is also in the merged batch ${src.brief.merged_into}: its ads there keep the old words until that batch is updated`);
  }
  const renders = rows.filter((r) => r.how === "render").length, images = rows.filter((r) => r.how === "render").reduce((t, r) => t + r.images, 0), videos = batch.ads.filter((a) => !printed(a)).length, onMeta = !!record?.campaign?.id;
  if (onMeta) { const live = batch.ads.filter((a) => record?.ads?.[a.folder]?.id).length; notes.push(`this batch is on Facebook: the next create makes every ad whose words changed again (${live} ad${live === 1 ? "" : "s"} there now), as new ads beside the old`); }
  return { ready: !problems.length, problems, notes, batch_id: ctx.id, was, now: next, changed, sources: rows, renders, images, videos, on_meta: onMeta, _ctx: ctx, _area: area };
}
/**
 * A batch's picks, held across a re-render that renames its ads' folders (an area is part of a folder's name, and a
 * decision is kept by folder): each decision is remembered by the ad's candidate, its area as it will be, and its kind,
 * and `put()` writes them back under the folders the re-render made. Without this, a new area's name would drop every
 * Keep and Exclude of that batch — and the ads the owner had excluded would count as not looked at.
 */
function holdPicks(dir, id, area) {
  const out = join(dir, "outputs", id), b = readJson(join(out, "batch.json")), rv = readJson(join(out, "review.json"));
  if (!b || !rv) return { put: () => 0 };
  const key = (a, loc) => `${a.candidate ?? ""}|${norm(loc).toLowerCase()}|${kindOf(a)}`, was = new Map();
  for (const a of b.ads) if (rv.ads?.[a.folder]) was.set(key(a, area(a.location)), rv.ads[a.folder]);
  return { put: () => {
    const now = readJson(join(out, "batch.json")), cur = readJson(join(out, "review.json")) || {}, ads = {}; let n = 0;
    for (const a of now?.ads || []) { const d = cur.ads?.[a.folder] || was.get(key(a, a.location)); if (d) { ads[a.folder] = d; if (!cur.ads?.[a.folder]) n++; } }
    writeFileSync(join(out, "review.json"), JSON.stringify({ ads, photos: cur.photos || rv.photos || {}, updated: new Date().toISOString() }, null, 2) + "\n");
    return n; } };
}
const SCRIPTS = dirname(fileURLToPath(import.meta.url));
const runNode = (script, args) => spawnSync(process.execPath, [join(SCRIPTS, script), ...args], { stdio: "inherit" }).status;
/**
 * Change them. Each source that prints the words is re-rendered (`deps.render(id, briefPath)` → exit code; by default
 * plan-offer-batch.mjs --render-only --keep-videos), then its Stories versions (`deps.stories(id)`); a batch of added
 * videos has its words set (`deps.footage`); then this batch takes the words and Update brings the re-rendered ads.
 * A re-render that fails puts that source's brief back and stops, with nothing in this batch changed.
 */
export async function changeWords({ brandDir, batchId, offer, audience, areas = {}, check = null, deps = {}, now = new Date(), log = console.log }) {
  const plan = wordsPlan({ brandDir, batchId, offer, audience, areas, check });
  if (!plan.ready) throw new Error(`these words cannot be used:\n- ${plan.problems.join("\n- ")}`);
  const ctx = plan._ctx, { dir, id, out, bp } = ctx, at = now.toISOString(), done = [];
  const render = deps.render || ((sid, path) => runNode("plan-offer-batch.mjs", ["--brand-dir", dir, "--brief", path, "--render-only", "--keep-videos"]));
  const stories = deps.stories || ((sid) => runNode("make-stories.mjs", ["--brand-dir", dir, "--batch", sid, "--render-only"]));
  for (const r of plan.sources.filter((x) => x.how === "render")) {
    const path = join(dir, "batches", r.id, "brief.json"), before = readFileSync(path, "utf-8");
    log(`· ${r.id}: re-rendering ${r.images} image${r.images === 1 ? "" : "s"} with the new words (free)`);
    const picks = holdPicks(dir, r.id, plan._area);
    writeFileSync(path, JSON.stringify({ ...JSON.parse(before), ...r.to }, null, 2) + "\n");
    const code = await render(r.id, path);
    if (code === 0) { const kept = picks.put(); if (kept) log(`· ${r.id}: ${kept} of your picks there carried over to the renamed ads`); }
    if (code !== 0) { writeFileSync(path, before); throw new Error(`${r.id} could not be re-rendered with the new words, so its brief is put back and nothing in ${id} has changed.${done.length ? ` ${done.join(", ")} ${done.length === 1 ? "was" : "were"} re-rendered before it and ${done.length === 1 ? "carries" : "carry"} the new words: change the words again once this is fixed.` : ""}`); }
    refreshSelections(dir, r.id);
    if (r.stories) { log(`· ${r.id}: its Stories versions with the new words (free)`); const c2 = await stories(r.id); if (c2 !== 0) log(`- ${r.id}: the Stories versions could not be re-rendered: make them again from Pick Ads there, then Update here`); else refreshSelections(dir, r.id); }
    done.push(r.id);
  }
  if (plan.changed.offer || plan.changed.audience) for (const r of plan.sources.filter((x) => x.how === "videos")) {
    const set = deps.footage || (await import("./footage-video.mjs")).setFootageWords;
    try { set({ brandDir: dir, batchId: r.id, ...(plan.changed.offer ? { offer: plan.now.offer } : {}), ...(plan.changed.audience ? { audience: plan.now.audience || "" } : {}) }); } catch (e) { log(`- ${r.id}: its own words were not changed (${e.message.split("\n")[0]}); the videos here take the new ones all the same`); }
  }
  // This batch's own words: its brief, every ad's area, and the videos' names. The images come back by Update.
  const brief = readJson(bp), batch = readJson(join(out, "batch.json"));
  Object.assign(brief, { offer: plan.now.offer, audience: plan.now.audience, locations: plan.now.locations });
  for (const a of batch.ads) { a.location = plan._area(a.location); if (!printed(a)) a.words = { ...a.words, location: a.location, audience: plan.now.audience, offer: plan.now.offer }; }
  writeFileSync(bp, JSON.stringify(brief, null, 2) + "\n"); writeFileSync(join(out, "batch.json"), JSON.stringify(batch, null, 2) + "\n");
  const said = [plan.changed.offer && `the offer is "${plan.now.offer}"`, plan.changed.audience && `the audience is ${plan.now.audience ? `"${plan.now.audience}"` : "nobody in particular"}`, plan.changed.areas && `the area${plan.now.locations.length === 1 ? " is" : "s are"} ${plan.now.locations.join(", ")}`].filter(Boolean).join(", ");
  const r = updateSources({ brandDir, batchId, now, allowEmpty: true, as: { kind: "words", text: `The words changed: ${said}`, no_undo: true }, log: (m) => log(`  ${m}`) });
  const after = readJson(join(out, "batch.json")), stale = after.ads.filter((a) => printed(a) && (!same(a.words?.offer, plan.now.offer) || !plan.now.locations.some((l) => same(l, a.location)))).map((a) => a.folder);
  if (stale.length) log(`- ${stale.length} image${stale.length === 1 ? "" : "s"} still ${stale.length === 1 ? "carries" : "carry"} the old words (${stale.join(", ")}): the ad is no longer in the batch it came from. Exclude ${stale.length === 1 ? "it" : "them"} on Pick Ads`);
  log(`· ${id}: ${said} · ${r.changed} image${r.changed === 1 ? "" : "s"} brought back with the new words, ${plan.videos} video${plan.videos === 1 ? "" : "s"} renamed`);
  return { batch_id: id, was: plan.was, now: plan.now, images: r.changed, videos: plan.videos, stale, rendered: done, at };
}

/** A plan without what only the functions themselves use. */
export const planView = (plan) => Object.fromEntries(Object.entries(plan).filter(([k]) => !k.startsWith("_")));

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values: v } = parseArgs({ options: { "brand-dir": { type: "string" }, sources: { type: "string" }, batch: { type: "string" }, "add-to": { type: "string" }, "dry-run": { type: "boolean" },
    stories: { type: "string" }, "max-calls": { type: "string" }, words: { type: "string" }, offer: { type: "string" }, audience: { type: "string" }, "no-audience": { type: "boolean" }, area: { type: "string", multiple: true } } });
  const usage = () => { console.error("usage: merge-batches.mjs --brand-dir brands/{gym} --sources batch-a,batch-b [--dry-run]\n       merge-batches.mjs --brand-dir brands/{gym} --add-to merged-id --sources c [--dry-run]\n       merge-batches.mjs --brand-dir brands/{gym} --stories merged-id --max-calls N\n       merge-batches.mjs --brand-dir brands/{gym} --words merged-id [--offer \"…\"] [--audience \"…\" | --no-audience] [--area \"OLD=NEW\"]…"); process.exit(2); };
  if (!v["brand-dir"]) usage();
  const done = (code) => { const end = () => process.exit(code); if (process.stdout.writableLength) process.stdout.once("drain", end); else end(); };
  if (v.stories) {
    makeStoriesFor({ brandDir: v["brand-dir"], batchId: v.stories, maxCalls: parseInt(v["max-calls"] ?? "0", 10) }).then(() => done(0)).catch((e) => { console.error(e.message); done(1); });
  } else if (v.words) {
    const areas = Object.fromEntries((v.area || []).map((a) => { const i = a.indexOf("="); return [a.slice(0, i).trim(), a.slice(i + 1).trim()]; }).filter(([a, b]) => a && b));
    import("./render-composites.mjs").then(({ validateInputs }) => changeWords({ brandDir: v["brand-dir"], batchId: v.words, offer: v.offer, audience: v["no-audience"] ? "" : v.audience, areas, check: validateInputs }))
      .then(() => done(0)).catch((e) => { console.error(e.message); done(1); });
  } else {
    if (!v.sources) usage();
    const args = { brandDir: v["brand-dir"], sources: v.sources.split(",").map((x) => x.trim()).filter(Boolean), batchId: v.batch || null };
    if (v["add-to"]) {
      try {
        const a = { brandDir: args.brandDir, batchId: v["add-to"], sources: args.sources }, p = v["dry-run"] ? planView(addPlan(a)) : addToMerged({ ...a, log: (m) => console.log(`  ${m}`) });
        console.log(`${v["dry-run"] ? "would add" : "added"} ${p.adds} ad${p.adds === 1 ? "" : "s"} to ${p.batch_id} (${p.was} before) · ${Object.entries(p.by_location).map(([l, n]) => `${l}: ${n.have} + ${n.adds}`).join(" · ")}`);
        for (const n of p.notes) console.log(`  note: ${n}`);
        for (const e of p.problems) console.log(`  PROBLEM: ${e}`);
        process.exit(p.ready ? 0 : 1);
      } catch (e) { console.error(e.message); process.exit(1); }
    }
    try {
      // Any batches: with a merged batch among them the others join it; with none, a new merged batch is made.
      const p = v["dry-run"] || args.batchId ? null : mergeAny({ ...args, log: (m) => console.log(`  ${m}`) }), q = p || (args.batchId && !v["dry-run"] ? { mode: "new", ...mergeBatches({ ...args, log: (m) => console.log(`  ${m}`) }) } : planView(mergeAnyPlan(args)));
      const dry = v["dry-run"] ? "would " : "";
      if (q.mode === "join") console.log(`${dry}${v["dry-run"] ? "add" : "added"} ${q.adds} ad${q.adds === 1 ? "" : "s"} to ${q.target}: ${q.total} ads in it · ${Object.entries(q.by_location).map(([l, n]) => `${l}: ${n.have} + ${n.adds}`).join(" · ")}`);
      else console.log(`${dry}${v["dry-run"] ? "make" : "made"} ${q.batch_id}: ${q.ads} ads (${q.images} image${q.images === 1 ? "" : "s"}, ${q.videos} video${q.videos === 1 ? "" : "s"}${q.cards ? `, ${q.cards} card${q.cards === 1 ? "" : "s"}` : ""}) · ${q.offer} · ${Object.entries(q.by_location).map(([l, n]) => `${l}: ${n}`).join(" · ")}`);
      for (const s of q.sources) console.log(`  from ${s.id}: ${s.ads} of ${s.of} ads (${s.kept} kept by you${s.left.excluded ? `, ${s.left.excluded} excluded left behind` : ""})`);
      for (const n of q.notes) console.log(`  note: ${n}`);
      for (const e of q.problems) console.log(`  PROBLEM: ${e}`);
      if (!q.ready) process.exit(1);
    } catch (e) { console.error(e.message); process.exit(1); }
  }
}
