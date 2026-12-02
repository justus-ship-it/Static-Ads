/**
 * Tests for merging batches (merge-batches.mjs). No model, no browser, no network: the batches are small files made here.
 * Run: node --test skills/references/merge-batches.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergePlan, mergeBatches, mergedInto, addPlan, addToMerged, planView, MERGED, MERGED_NO_RUN, ADSET_ADS, mergeAnyPlan, mergeAny, updatePlan, updateSources, removePlan, removeSource, undoPlan, undoLast, sourcesView, storiesPlan, makeStoriesFor, wordsPlan, changeWords } from "./merge-batches.mjs";
import { keptAds } from "./meta-publish.mjs";
import { batchRows } from "./meta-results.mjs";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const NOW = new Date("2026-11-22T10:00:00Z");
/** A gym with an image batch (three ads on two photos, Stories for two, one excluded, one kept) and a batch of two added videos for another area. */
function gym({ offerB = "6 Week Reset", areaA = "BOAT QUAY & CBD" } = {}) {
  const d = mkdtempSync(join(tmpdir(), "merge-")), g = join(d, "brands", "testgym");
  mkdirSync(g, { recursive: true }); writeFileSync(join(g, "gym-profile.json"), JSON.stringify({ display_name: "Test Gym" }));
  const put = (rel, bytes = PNG) => { const f = join(g, rel); mkdirSync(join(f, ".."), { recursive: true }); writeFileSync(f, bytes); };
  const json = (rel, o) => put(rel, JSON.stringify(o, null, 2));
  const img = (n, c, photo) => { const folder = `${n}-${c}-area-t1-navy`, file = `${folder}/4x5/${c}-area_4x5_v1.png`; put(`outputs/a/${file}`);
    return { folder, file, candidate: c, location: areaA, location_index: 0, photos: [photo], photo_files: [`${photo}.jpg`], treatment: "t1-bottom-stack", style: "s1", palette: "navy", ratio: "4x5", format: "workout", crop: [[0.5, 0.5]], words: { location: areaA, audience: null, offer: "6 Week Reset", free: false }, replaced: null, text_cover: 0.04 }; };
  const A = [img(101, "c01", "g01"), img(102, "c02", "g01"), img(103, "c03", "g02")];
  for (const a of A.slice(0, 2)) put(`outputs/a/${a.folder}/9x16/${a.candidate}-area_9x16_v1.png`);
  json("batches/a/brief.json", { batch_id: "a", offer: "6 Week Reset", locations: [areaA], audience: null, generated: 2 });
  json("outputs/a/batch.json", { batch_id: "a", made: "2026-11-22T01:00:00Z", ratio: "4x5", look: "reference", photos: [{ id: "g01", kind: "generated" }, { id: "g02", kind: "generated" }], ads: A, failed: [] });
  json("outputs/a/visuals.json", { visuals: [{ id: "g01", scene_id: "w-squat", tags: { exercise: "squat", setting: "solo" }, room: "gym-floor" }, { id: "g02", scene_id: "w-lunge", tags: { exercise: "lunge", setting: "group" } }] });
  json("outputs/a/stories.json", { batch_id: "a", ads: A.slice(0, 2).map((a) => ({ folder: a.folder, file: `${a.folder}/9x16/${a.candidate}-area_9x16_v1.png` })), failed: [], left_out: [] });
  json("outputs/a/review.json", { ads: { [A[0].folder]: "keep", [A[2].folder]: "exclude" }, photos: {} });
  json("outputs/a/copy.json", { drafts: [{ id: "d1", kind: "copy", status: "kept", message: "Hello" }] });
  json("outputs/a/publish-settings.json", { adsets: { [areaA]: { daily: 60 } } });
  const vid = (n, c) => { const folder = `${n}-${c}-boat-quay-real-video`, base = `${folder}/9x16/${c}-boat-quay_9x16_v1`; put(`outputs/b/${base}.mp4`, Buffer.from("mp4")); put(`outputs/b/${base}.jpg`);
    return { folder, file: `${base}.jpg`, video_file: `${base}.mp4`, candidate: c, location: "BOAT QUAY", location_index: 0, photos: [], photo_files: [], treatment: "video-real", style: "video", palette: null, ratio: "9x16", format: "presenter-video", video: { kind: "real", title: "One", seconds: 30, words: [], notes: [] }, crop: [], words: { location: "BOAT QUAY", audience: null, offer: offerB, free: false }, replaced: null }; };
  json("batches/b/brief.json", { batch_id: "b", offer: offerB, locations: ["BOAT QUAY"], audience: null, generated: 0, real: [], imported: "real-footage" });
  json("outputs/b/batch.json", { batch_id: "b", made: "2026-11-19T01:00:00Z", imported: "real-footage", ratio: "4x5", photos: [], videos: { real: 2 }, ads: [vid(101, "v01"), vid(102, "v02")], failed: [] });
  return { d, g, A, put, json };
}

test("MB1 what merging comes to, with nothing written: the ads that are not excluded from each batch, in the batches' order; the images' words are the batch's (they are printed), and a video made for another area goes to the images' area so that they are one ad set — said; the name of the new batch; nothing on disk changes", () => {
  const { d, g } = gym();
  try {
    const before = readdirSync(join(g, "outputs")).join(",");
    const p = planView(mergePlan({ brandDir: g, sources: ["a", "b"], now: NOW }));
    assert.deepEqual([p.ready, p.problems, p.batch_id, p.offer, p.audience, p.locations, p.by_location, p.ads, p.images, p.videos, p.cards], [true, [], "2026-11-22-6-week-reset-merged", "6 Week Reset", null, ["BOAT QUAY & CBD"], { "BOAT QUAY & CBD": 4 }, 4, 2, 2, 0]);
    assert.deepEqual(p.sources, [{ id: "a", ads: 2, kept: 1, left: { excluded: 1, flagged: 0, missing: 0, unpicked: 0, chosen: 0 }, of: 3, open: 1, take: "open" }, { id: "b", ads: 2, kept: 0, left: { excluded: 0, flagged: 0, missing: 0, unpicked: 0, chosen: 0 }, of: 2, open: 2, take: "open" }]);
    assert.deepEqual(p.notes, ["2 videos made for BOAT QUAY go to the area BOAT QUAY & CBD with the images, so they are one ad set. Nothing is printed on a video: its area is only the ad set's name"]);
    assert.ok(!("_all" in p) && readdirSync(join(g, "outputs")).join(",") === before && !existsSync(join(g, "batches", p.batch_id)), "a plan writes nothing");
    // The order asked for is the order of the ads; a name of one's own is taken, a taken one refused.
    assert.equal(planView(mergePlan({ brandDir: g, sources: ["b", "a"], batchId: "boat-quay-all", now: NOW })).batch_id, "boat-quay-all");
    assert.deepEqual(mergePlan({ brandDir: g, sources: ["a", "b"], batchId: "a", now: NOW }).problems, ["a batch called a is already there: nothing is written over it"]);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("MB2 the merge: one new batch with the ads as they are — each ad's folder copied whole and renumbered, its Stories version and its video with it, the owner's Keep carried, the copy and the publish settings brought along; the batches it came from are byte for byte what they were, only marked; the merged batch reads as kept ads with their Stories and videos, its results keep each photo's scene, and it is never run", async () => {
  const { d, g, A } = gym();
  try {
    const srcBefore = ["a", "b"].map((x) => readFileSync(join(g, "outputs", x, "batch.json"), "utf-8"));
    const log = [], r = mergeBatches({ brandDir: g, sources: ["a", "b"], now: NOW, log: (m) => log.push(m) });
    const id = "2026-11-22-6-week-reset-merged", out = join(g, "outputs", id);
    assert.deepEqual([r.batch_id, r.ads, r.dir], [id, 4, out]);
    const batch = JSON.parse(readFileSync(join(out, "batch.json"), "utf-8")), brief = JSON.parse(readFileSync(join(g, "batches", id, "brief.json"), "utf-8"));
    assert.deepEqual([brief.imported, brief.merged_from, brief.offer, brief.locations, brief.generated, batch.imported, batch.merged_from, batch.ratio, batch.look, batch.videos, batch.video_seconds], [MERGED, ["a", "b"], "6 Week Reset", ["BOAT QUAY & CBD"], 0, MERGED, [{ batch: "a", ads: 2 }, { batch: "b", ads: 2 }], "4x5", "reference", { real: 2 }, 60]);
    assert.deepEqual(batch.ads.map((a) => [a.folder, a.location, a.words.location, a.photos, a.merged.batch, a.merged.folder, !!a.story_file]), [
      ["101-c01-area-t1-navy", "BOAT QUAY & CBD", "BOAT QUAY & CBD", [], "a", A[0].folder, true],
      ["102-c02-area-t1-navy", "BOAT QUAY & CBD", "BOAT QUAY & CBD", [], "a", A[1].folder, true],
      ["103-v01-boat-quay-real-video", "BOAT QUAY & CBD", "BOAT QUAY & CBD", [], "b", "101-v01-boat-quay-real-video", false],
      ["104-v02-boat-quay-real-video", "BOAT QUAY & CBD", "BOAT QUAY & CBD", [], "b", "102-v02-boat-quay-real-video", false]]);
    for (const a of batch.ads) { assert.ok(existsSync(join(out, a.file)), a.file); if (a.video_file) assert.ok(existsSync(join(out, a.video_file))); if (a.story_file) assert.ok(existsSync(join(out, a.story_file))); assert.ok(a.file.startsWith(a.folder + "/")); }
    assert.deepEqual(batch.ads[0].merged.visuals, [{ id: "g01", scene_id: "w-squat", tags: { exercise: "squat", setting: "solo" }, room: "gym-floor" }]);
    assert.deepEqual([batch.ads[0].text_cover, batch.ads[0].treatment, batch.ads[2].video.kind, batch.ads[2].words.offer], [0.04, "t1-bottom-stack", "real", "6 Week Reset"]);
    // The owner's Keep comes along; an ad he had not looked at is still not looked at.
    assert.deepEqual(JSON.parse(readFileSync(join(out, "review.json"), "utf-8")).ads, { "101-c01-area-t1-navy": "keep" });
    assert.equal(JSON.parse(readFileSync(join(out, "copy.json"), "utf-8")).drafts[0].message, "Hello");
    assert.deepEqual(JSON.parse(readFileSync(join(out, "publish-settings.json"), "utf-8")).adsets, { "BOAT QUAY & CBD": { daily: 60 } });
    assert.equal(JSON.parse(readFileSync(join(out, "progress.json"), "utf-8")).stage, "done");
    // The sources: their ads as they were, their briefs only marked.
    assert.deepEqual(["a", "b"].map((x) => readFileSync(join(g, "outputs", x, "batch.json"), "utf-8")), srcBefore);
    assert.ok(existsSync(join(g, "outputs", "a", A[2].folder)) && existsSync(join(g, "outputs", "a", A[0].folder)), "nothing is moved out of a source");
    const ba = JSON.parse(readFileSync(join(g, "batches", "a", "brief.json"), "utf-8"));
    assert.deepEqual([ba.merged_into, mergedInto(g, ba), mergedInto(g, { merged_into: "gone-batch" }), mergedInto(g, {})], [id, id, null, null]);
    // What Publish Ads reads: every ad, with its Stories version or its video.
    const kept = keptAds(out);
    assert.deepEqual(kept.map((k) => [k.folder, k.location, !!k.story, !!k.video]), [["101-c01-area-t1-navy", "BOAT QUAY & CBD", true, false], ["102-c02-area-t1-navy", "BOAT QUAY & CBD", true, false], ["103-v01-boat-quay-real-video", "BOAT QUAY & CBD", false, true], ["104-v02-boat-quay-real-video", "BOAT QUAY & CBD", false, true]]);
    // Results keep what each photo was: the scene and its tags, by the ad's own record.
    writeFileSync(join(out, "publish.json"), JSON.stringify({ campaign: { id: "c1", name: "x" }, adsets: { "BOAT QUAY & CBD": { id: "s1" } }, ads: { "101-c01-area-t1-navy": { id: "ad1", adset: "BOAT QUAY & CBD" } } }));
    const rows = batchRows(g, id);
    assert.deepEqual([rows.length, rows[0].scenes, rows[0].exercise, rows[0].setting, rows[0].room, rows[0].photos, rows[0].merged_from, rows[0].format], [1, "w-squat", "squat", "solo", "gym-floor", "g01", "a", "workout"]);
    // Never run.
    const { runBatch } = await import("./plan-offer-batch.mjs");
    await assert.rejects(runBatch({ brandDir: g, brief, deps: {}, log: () => {} }), (e) => e.message === MERGED_NO_RUN);
    assert.ok(log.some((l) => /copy\.json ← a/.test(l)) && log.some((l) => /103-v01-boat-quay-real-video ← b\/101-v01-boat-quay-real-video/.test(l)));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("MB3 what is refused or said: fewer than two batches; a batch with no ads, one on Facebook already, a merged batch itself, one with every ad excluded; images that name two offers (a campaign is one offer); images in two areas make two ad sets, and a video keeps its own area when the images name it; an ad set over Facebook's limit, an image with no Stories version and a flagged video are said", () => {
  const { d, g, A, json } = gym({ offerB: "Another Offer" });
  try {
    const P = (sources, extra = {}) => mergePlan({ brandDir: g, sources, now: NOW, ...extra });
    assert.deepEqual(P(["a"]).problems, ["choose two batches or more to merge"]);
    assert.ok(P(["a", "nope"]).problems.includes("nope has no finished ads to merge"));
    assert.ok(P(["a", "../x"]).problems.includes('"../x" is not a batch'));
    // A video's offer is only a name: it takes the images'. Two image batches with two offers are refused.
    assert.deepEqual([P(["a", "b"]).ready, P(["a", "b"]).offer], [true, "6 Week Reset"]);
    const C = A.slice(0, 1).map((a) => ({ ...a, folder: "101-c09-east-t1-navy", file: "101-c09-east-t1-navy/4x5/c09_4x5_v1.png", candidate: "c09", location: "EAST COAST", words: { ...a.words, location: "EAST COAST", offer: "12 Week Reset" } }));
    json("batches/c/brief.json", { batch_id: "c", offer: "12 Week Reset", locations: ["EAST COAST"] });
    json("outputs/c/batch.json", { batch_id: "c", ratio: "4x5", photos: [], ads: C, failed: [] });
    mkdirSync(join(g, "outputs", "c", "101-c09-east-t1-navy", "4x5"), { recursive: true }); writeFileSync(join(g, "outputs", "c", C[0].file), PNG);
    assert.ok(P(["a", "c"]).problems.some((e) => /the images name 2 different offers \("6 Week Reset", "12 Week Reset"\): a campaign is one offer/.test(e)));
    // Same offer, two areas: two ad sets, said; a video for one of those areas stays there.
    C[0].words.offer = "6 Week Reset"; json("outputs/c/batch.json", { batch_id: "c", ratio: "4x5", photos: [], ads: C, failed: [] });
    const two = P(["a", "c", "b"]);
    assert.deepEqual([two.ready, two.by_location], [true, { "BOAT QUAY & CBD": 4, "EAST COAST": 1 }]);
    assert.ok(two.notes.some((n) => /the ads name 2 areas \(BOAT QUAY & CBD, EAST COAST\): that is 2 ad sets, one for each/.test(n)));
    assert.ok(two.notes.some((n) => /1 image has no Stories version/.test(n)));
    // On Facebook already; a merged batch; every ad excluded; a flagged video.
    writeFileSync(join(g, "outputs", "c", "publish.json"), JSON.stringify({ campaign: { id: "1" }, ads: { x: { id: "2" } } }));
    assert.ok(P(["a", "c"]).problems.includes("c is on Facebook already (1 ad): merging it would make those ads a second time"));
    rmSync(join(g, "outputs", "c", "publish.json"));
    json("outputs/a/review.json", { ads: Object.fromEntries(A.map((a) => [a.folder, "exclude"])), photos: {} });
    assert.ok(P(["a", "b"]).problems.includes("a has no ad left to merge: every one is excluded"));
    json("outputs/a/review.json", { ads: {}, photos: { g01: "exclude" } });
    assert.deepEqual(P(["a", "b"]).sources[0], { id: "a", ads: 1, kept: 0, left: { excluded: 2, flagged: 0, missing: 0, unpicked: 0, chosen: 0 }, of: 3, open: 1, take: "open" }, "an excluded photo takes its ads with it");
    const b = JSON.parse(readFileSync(join(g, "outputs", "b", "batch.json"), "utf-8")); b.ads[0].video.flags = [{ line: 2, why: "x" }]; json("outputs/b/batch.json", b);
    const fl = P(["a", "b"]);
    assert.deepEqual([fl.videos, fl.notes.some((n) => /b: 1 video with a line waiting for your decision is left out/.test(n))], [1, true]);
    const made = mergeBatches({ brandDir: g, sources: ["a", "b"], now: NOW });
    assert.ok(P([made.batch_id, "c"]).problems.includes(`${made.batch_id} is itself a merged batch: merge the batches it came from`));
    assert.ok(P(["a", "c"]).notes.some((n) => n === `a is already in the merged batch ${made.batch_id}: its ads will be in both`));
    assert.equal(ADSET_ADS, 50);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

/** A third image batch for the same gym: two ads on one photo, one kept, Stories for both. */
function third({ put, json }, id = "c", { offer = "6 Week Reset", area = "BOAT QUAY & CBD", n = 2 } = {}) {
  const ads = Array.from({ length: n }, (_, i) => { const c = `c0${i + 1}`, folder = `${101 + i}-${c}-area-t3-white`, file = `${folder}/4x5/${c}-area_4x5_v1.png`; put(`outputs/${id}/${file}`, Buffer.from(`png-${id}-${i}`)); put(`outputs/${id}/${folder}/9x16/${c}-area_9x16_v1.png`);
    return { folder, file, candidate: c, location: area, location_index: 0, photos: ["g01"], photo_files: ["g01.jpg"], treatment: "t3-left-column", style: "s2", palette: "white", ratio: "4x5", format: "studio-portrait", crop: [[0.5, 0.5]], words: { location: area, audience: null, offer, free: false }, replaced: null }; });
  json(`batches/${id}/brief.json`, { batch_id: id, offer, locations: [area], audience: null, generated: 1 });
  json(`outputs/${id}/batch.json`, { batch_id: id, made: "2026-11-27T01:00:00Z", ratio: "4x5", photos: [{ id: "g01", kind: "generated" }], ads, failed: [] });
  json(`outputs/${id}/visuals.json`, { visuals: [{ id: "g01", scene_id: "w-p-dark-wall", tags: { backdrop: "dark-wall" } }] });
  json(`outputs/${id}/stories.json`, { batch_id: id, ads: ads.map((a) => ({ folder: a.folder, file: `${a.folder}/9x16/${a.candidate}-area_9x16_v1.png` })), failed: [], left_out: [] });
  json(`outputs/${id}/review.json`, { ads: { [ads[0].folder]: "keep" }, photos: {} });
  return ads;
}

test("MB4 more ads for a merged batch (2026-11-28): the ads of another finished batch join it, numbered on from its last ad, with the Keep carried — and nothing that was there moves (its ads, the picks, the copy, the settings); what it comes to is said first with nothing written; an ad that is already here is not added twice, so adding a batch again brings only what is new in it; another offer, a batch on Facebook, a merged batch and a batch that is not merged are refused; an image naming another area is a new ad set, said; a full ad set is said with how to make room", () => {
  const G = gym(), { d, g } = G;
  try {
    const NOW2 = new Date("2026-11-28T03:00:00Z"), id = mergeBatches({ brandDir: g, sources: ["a", "b"], now: NOW }).batch_id, out = join(g, "outputs", id), read = (f) => JSON.parse(readFileSync(join(out, f), "utf-8"));
    const C = third(G), was = { batch: read("batch.json"), copy: readFileSync(join(out, "copy.json"), "utf-8"), settings: readFileSync(join(out, "publish-settings.json"), "utf-8"), review: read("review.json") };
    // What it comes to, nothing written.
    const p = planView(addPlan({ brandDir: g, batchId: id, sources: ["c"] }));
    assert.deepEqual([p.ready, p.problems, p.notes, p.batch_id, p.on_meta, p.was, p.adds, p.images, p.videos, p.locations, p.new_locations, p.by_location], [true, [], [], id, false, 4, 2, 2, 0, ["BOAT QUAY & CBD"], [], { "BOAT QUAY & CBD": { have: 4, adds: 2, after: 6 } }]);
    assert.deepEqual(p.sources, [{ id: "c", ads: 2, kept: 1, left: { excluded: 0, flagged: 0, missing: 0, unpicked: 0, chosen: 0 }, of: 2, already: 0, open: 1, take: "open" }]);
    assert.equal(readFileSync(join(out, "batch.json"), "utf-8"), JSON.stringify(was.batch, null, 2) + "\n", "a plan writes nothing");
    // The add.
    const log = [], r = addToMerged({ brandDir: g, batchId: id, sources: ["c"], now: NOW2, log: (m) => log.push(m) }), b = read("batch.json");
    assert.deepEqual([r.adds, r.ads, r.added], [2, 6, ["105-c01-area-t3-white", "106-c02-area-t3-white"]]);
    assert.deepEqual(b.ads.slice(0, 4), was.batch.ads, "the ads that were there are as they were");
    assert.deepEqual(b.ads.slice(4).map((a) => [a.folder, a.file, a.story_file, a.location, a.photos, a.merged.batch, a.merged.folder, a.merged.added, a.merged.visuals[0].scene_id]), [
      ["105-c01-area-t3-white", "105-c01-area-t3-white/4x5/c01-area_4x5_v1.png", "105-c01-area-t3-white/9x16/c01-area_9x16_v1.png", "BOAT QUAY & CBD", [], "c", C[0].folder, "2026-11-28", "w-p-dark-wall"],
      ["106-c02-area-t3-white", "106-c02-area-t3-white/4x5/c02-area_4x5_v1.png", "106-c02-area-t3-white/9x16/c02-area_9x16_v1.png", "BOAT QUAY & CBD", [], "c", C[1].folder, "2026-11-28", "w-p-dark-wall"]]);
    assert.equal(readFileSync(join(out, b.ads[4].file), "utf-8"), "png-c-0", "the file came as it is");
    assert.deepEqual([b.merged_from, b.added.map((x) => [x.sources, x.ads.length]), read("review.json").ads], [[{ batch: "a", ads: 2 }, { batch: "b", ads: 2 }, { batch: "c", ads: 2 }], [[[{ batch: "c", ads: 2 }], 2]], { ...was.review.ads, "105-c01-area-t3-white": "keep" }]);
    assert.deepEqual([readFileSync(join(out, "copy.json"), "utf-8"), readFileSync(join(out, "publish-settings.json"), "utf-8")], [was.copy, was.settings], "the copy and the settings are the owner's and stay");
    assert.deepEqual([JSON.parse(readFileSync(join(g, "batches", id, "brief.json"), "utf-8")).merged_from, JSON.parse(readFileSync(join(g, "batches", "c", "brief.json"), "utf-8")).merged_into, mergedInto(g, JSON.parse(readFileSync(join(g, "batches", "c", "brief.json"), "utf-8")))], [["a", "b", "c"], id, id]);
    assert.deepEqual(keptAds(out).map((a) => [a.folder, !!a.story]).slice(-2), [["105-c01-area-t3-white", true], ["106-c02-area-t3-white", true]], "the new ads are kept ads of the plan, with their Stories versions");
    // The same batch again brings nothing; with a new ad in it, only that one.
    assert.deepEqual(addPlan({ brandDir: g, batchId: id, sources: ["c"] }).problems, ["every ad of c that is not excluded is already in this batch"]);
    assert.throws(() => addToMerged({ brandDir: g, batchId: id, sources: ["c"] }), /these ads cannot be added:\n- every ad of c/);
    const cb = JSON.parse(readFileSync(join(g, "outputs", "c", "batch.json"), "utf-8")), extra = { ...cb.ads[0], folder: "103-c03-area-t3-white", file: "103-c03-area-t3-white/4x5/c03-area_4x5_v1.png", candidate: "c03" };
    G.put(`outputs/c/${extra.file}`); cb.ads.push(extra); G.json("outputs/c/batch.json", cb);
    const p2 = planView(addPlan({ brandDir: g, batchId: id, sources: ["c"] }));
    assert.deepEqual([p2.ready, p2.adds, p2.sources[0].already, p2.notes], [true, 1, 2, ["c: 2 of its ads are in this batch already and are not added again", "1 image has no Stories version: the merged batch makes them afterwards (Sources → Make Stories versions), or they run on the feed image alone"]]);
    assert.deepEqual(addToMerged({ brandDir: g, batchId: id, sources: ["c"], now: NOW2 }).added, ["107-c03-area-t3-white"]);
    // Refused.
    assert.throws(() => addPlan({ brandDir: g, batchId: "a", sources: ["c"] }), /ads are added to a merged batch only/);
    third(G, "other-offer", { offer: "12 Week Sculpt" }); third(G, "on-fb"); G.json("outputs/on-fb/publish.json", { ads: { x: { id: "1" } } });
    const bad = addPlan({ brandDir: g, batchId: id, sources: ["other-offer", "on-fb", id, "nope"] });
    assert.equal(bad.ready, false);
    assert.match(bad.problems.join(" | "), /on-fb is on Facebook already \(1 ad\): adding it would make those ads a second time \| nope has no finished ads to add \| the images to add name another offer \("12 Week Sculpt"\) and this batch's is "6 Week Reset"/);
    assert.deepEqual(addPlan({ brandDir: g, batchId: id, sources: [] }).problems, ["choose a batch whose ads to add"]);
    // An image naming another area is a new ad set; a video goes to this batch's area.
    third(G, "elsewhere", { area: "TANJONG PAGAR" });
    const p3 = planView(addPlan({ brandDir: g, batchId: id, sources: ["elsewhere"] }));
    assert.deepEqual([p3.ready, p3.locations, p3.new_locations, p3.by_location["TANJONG PAGAR"]], [true, ["BOAT QUAY & CBD", "TANJONG PAGAR"], ["TANJONG PAGAR"], { have: 0, adds: 2, after: 2 }]);
    assert.match(p3.notes[0], /^2 images name the area TANJONG PAGAR, which this batch does not have: that is a new ad set\. For the ad set this batch has, re-render that batch with its area first/);
    // A full ad set, on Facebook: said with how many fit and how to make room.
    const full = read("batch.json"); while (full.ads.length < 49) full.ads.push({ ...full.ads[0], folder: `${200 + full.ads.length}-pad` }); G.json(`outputs/${id}/batch.json`, full); G.json(`outputs/${id}/publish.json`, { campaign: { id: "9" }, ads: {} });
    third(G, "fresh", { n: 2 });
    const p4 = planView(addPlan({ brandDir: g, batchId: id, sources: ["fresh"] }));
    assert.deepEqual([p4.ready, p4.on_meta, p4.by_location["BOAT QUAY & CBD"]], [true, true, { have: 49, adds: 2, after: 51 }]);
    assert.equal(p4.notes[0], `BOAT QUAY & CBD holds 49 ads and this adds 2: Facebook allows ${ADSET_ADS} in an ad set, paused ones included, so only 1 of them fits as it is. To make room, exclude 1 of the old ads on Pick Ads and pause them on Facebook: the create then offers to archive them`);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

const J = (f) => JSON.parse(readFileSync(f, "utf-8"));
const later = (f, bytes) => { writeFileSync(f, bytes); const t = new Date(Date.now() + 60_000); utimesSync(f, t, t); };   // a source file changed after it was copied

test("MB5 one Merge for any batches (2026-12-02): with no merged batch among them a new one is made; with a merged batch among them the others join it; two merged batches become one — the ads move into the older, each keeping the batch it first came from, and the emptied one is set aside, never deleted; take 'kept' leaves the ads not looked at behind and leave names the ads the owner left out; the total and each ad set's count are said; a plain batch on Facebook is refused", () => {
  const G = gym(), { d, g, json } = G;
  try {
    third(G, "c"); third(G, "e", { n: 3 });
    // No merged batch: a new one. take / leave narrow what goes in.
    const p0 = planView(mergeAnyPlan({ brandDir: g, sources: ["a", "b"], now: NOW }));
    assert.deepEqual([p0.mode, p0.target, p0.ready, p0.total, p0.areas], ["new", null, true, 4, [{ area: "BOAT QUAY & CBD", have: 0, adds: 4, after: 4 }]]);
    assert.deepEqual(p0.list.map((l) => [l.key, l.kind, l.kept, l.story, l.left]), [["a/101-c01-area-t1-navy", "image", true, true, false], ["a/102-c02-area-t1-navy", "image", false, true, false], ["b/101-v01-boat-quay-real-video", "video", false, false, false], ["b/102-v02-boat-quay-real-video", "video", false, false, false]]);
    assert.equal(p0.list[0].file, "a/101-c01-area-t1-navy/4x5/c01-area_4x5_v1.png");
    const p1 = planView(mergeAnyPlan({ brandDir: g, sources: ["a", "b"], take: { a: "kept" }, leave: ["b/102-v02-boat-quay-real-video"], now: NOW }));
    assert.deepEqual([p1.total, p1.sources.map((x) => [x.id, x.ads, x.take, x.left.unpicked, x.left.chosen])], [2, [["a", 1, "kept", 1, 0], ["b", 1, "open", 0, 1]]]);
    assert.equal(p1.list.find((l) => l.key === "b/102-v02-boat-quay-real-video").left, true, "an ad left out stays in the picker's list, marked");
    const m1 = mergeAny({ brandDir: g, sources: ["a", "b"], take: { a: "kept" }, leave: ["b/102-v02-boat-quay-real-video"], now: NOW }), id = m1.batch_id, out = join(g, "outputs", id);
    assert.deepEqual([m1.mode, m1.total, J(join(out, "batch.json")).ads.length, J(join(out, "batch.json")).take, J(join(out, "batch.json")).left_out, J(join(out, "batch.json")).numbered], ["new", 2, 2, { a: "kept" }, ["b/102-v02-boat-quay-real-video"], 102]);
    // A merged batch among them: the others join it.
    const p2 = planView(mergeAnyPlan({ brandDir: g, sources: ["c", id] }));
    assert.deepEqual([p2.mode, p2.target, p2.ready, p2.adds, p2.total, p2.areas], ["join", id, true, 2, 4, [{ area: "BOAT QUAY & CBD", have: 2, adds: 2, after: 4 }]]);
    const m2 = mergeAny({ brandDir: g, sources: ["c", id], now: new Date("2026-11-28T03:00:00Z") });
    assert.deepEqual([m2.mode, m2.target, m2.ads, m2.added], ["join", id, 4, ["103-c01-area-t3-white", "104-c02-area-t3-white"]]);
    // Two merged batches: the ads of the newer move into the older.
    const other = mergeBatches({ brandDir: g, sources: ["e", "b"], now: new Date("2026-11-29T03:00:00Z") }).batch_id;   // b's first video is here already; its second was left out there
    const p3 = planView(mergeAnyPlan({ brandDir: g, sources: [other, id] }));
    assert.deepEqual([p3.mode, p3.target, p3.targets.sort(), p3.absorbed, p3.ready, p3.adds], ["join", id, [id, other].sort(), [other], true, 4]);
    assert.ok(p3.notes.includes(`${other} is a merged batch itself: its ads move here and it is set aside, never deleted. Undo puts it back`));
    assert.ok(p3.notes.some((n) => n === `${other}: 1 of its ads is in this batch already and is not added again`), "an ad is never in one batch twice, whichever batch it came through");
    assert.equal(planView(mergeAnyPlan({ brandDir: g, sources: [other, id], into: other })).target, other, "the owner may name the batch the others join");
    const m3 = mergeAny({ brandDir: g, sources: [other, id], now: new Date("2026-11-30T03:00:00Z") }), B = J(join(out, "batch.json"));
    assert.deepEqual(m3.added, ["105-c01-area-t3-white", "106-c02-area-t3-white", "107-c03-area-t3-white", "108-v02-boat-quay-real-video"]);
    assert.deepEqual(B.ads.slice(4).map((a) => [a.merged.batch, a.merged.folder]), [["e", "101-c01-area-t3-white"], ["e", "102-c02-area-t3-white"], ["e", "103-c03-area-t3-white"], ["b", "102-v02-boat-quay-real-video"]], "each ad keeps the batch it first came from");
    assert.deepEqual(B.merged_from, [{ batch: "a", ads: 1 }, { batch: "b", ads: 2 }, { batch: "c", ads: 2 }, { batch: "e", ads: 3 }]);
    assert.equal(B.left_out, undefined, "an ad that was left out and has now come in is no longer on the left-out list");
    assert.ok(!existsSync(join(g, "outputs", other)) && !existsSync(join(g, "batches", other)), "the emptied merged batch is gone from the lists");
    const kept = B.history.at(-1).absorbed[0].kept;
    assert.ok(existsSync(join(g, kept, "batch.json")) && existsSync(join(g, kept, "brief.json")), "and set aside whole, never deleted");
    assert.equal(J(join(g, "batches", "e", "brief.json")).merged_into, id, "its sources now point at the batch their ads are in");
    assert.deepEqual(keptAds(out).map((a) => a.folder).length, 8);
    // Refused: a plain batch that is on Facebook by itself; two merged batches both on Facebook.
    third(G, "f"); json("outputs/f/publish.json", { campaign: { id: "1" }, ads: { x: { id: "2" } } });
    assert.match(mergeAnyPlan({ brandDir: g, sources: ["f", id] }).problems[0], /^f is on Facebook already \(1 ad\)/);
    assert.deepEqual(mergeAnyPlan({ brandDir: g, sources: [id] }).problems, ["choose two batches or more to merge"]);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("MB6 a merged batch stays connected to its sources: Update brings the new ads of a source, a Stories version made there since, and an ad changed there since — never an ad the owner left out, never one not looked at from a batch he took only the kept ads of — and never touches a pick made here; an ad whose source ad is gone stays as it is; Remove takes a source's ads out (set aside) and frees the source; the last step is undone, one step at a time, with the picks it took; a step whose ads are on Facebook is not undone", () => {
  const G = gym(), { d, g, put, json } = G;
  try {
    const C = third(G, "c", { n: 3 });
    rmSync(join(g, "outputs/c", C[1].folder, "9x16"), { recursive: true }); json("outputs/c/stories.json", { batch_id: "c", ads: [C[0], C[2]].map((a) => ({ folder: a.folder, file: `${a.folder}/9x16/${a.candidate}-area_9x16_v1.png` })) });
    const id = mergeAny({ brandDir: g, sources: ["a", "b", "c"], leave: [`c/${C[2].folder}`], now: NOW }).batch_id, out = join(g, "outputs", id), B = () => J(join(out, "batch.json")), R = () => J(join(out, "review.json")).ads;
    assert.deepEqual(B().ads.map((a) => a.folder), ["101-c01-area-t1-navy", "102-c02-area-t1-navy", "103-v01-boat-quay-real-video", "104-v02-boat-quay-real-video", "105-c01-area-t3-white", "106-c02-area-t3-white"]);
    // Nothing has changed: nothing to bring. The ad left out is not "new".
    const u0 = planView(updatePlan({ brandDir: g, batchId: id }));
    assert.deepEqual([u0.ready, u0.changes, u0.sources.map((r) => [r.id, r.there, r.here, r.fresh, r.stories, r.changed, r.gone])], [true, 0, [["a", true, 2, 0, 0, 0, 0], ["b", true, 2, 0, 0, 0, 0], ["c", true, 2, 0, 0, 0, 0]]]);
    assert.throws(() => updateSources({ brandDir: g, batchId: id }), /nothing has changed in the batches these ads came from/);
    // Since the merge: c's second ad gets a Stories version, a's first image is re-rendered, a's excluded ad is kept, b's second video is gone.
    put(`outputs/c/${C[1].folder}/9x16/c02-area_9x16_v1.png`); json("outputs/c/stories.json", { batch_id: "c", ads: C.map((a) => ({ folder: a.folder, file: `${a.folder}/9x16/${a.candidate}-area_9x16_v1.png` })) });
    later(join(g, "outputs/a", G.A[0].file), Buffer.from("re-rendered"));
    json("outputs/a/review.json", { ads: { [G.A[0].folder]: "keep", [G.A[2].folder]: "keep" }, photos: {} });
    const bb = J(join(g, "outputs/b/batch.json")); bb.ads.pop(); json("outputs/b/batch.json", bb);
    // A pick made here since the merge is the owner's and stays.
    const rv = J(join(out, "review.json")); rv.ads["101-c01-area-t1-navy"] = "exclude"; json(`outputs/${id}/review.json`, rv);
    const u1 = planView(updatePlan({ brandDir: g, batchId: id }));
    assert.deepEqual(u1.sources.map((r) => [r.id, r.fresh, r.stories, r.changed, r.gone]), [["a", 1, 0, 1, 0], ["b", 0, 0, 0, 1], ["c", 0, 1, 0, 0]]);
    assert.deepEqual([u1.fresh, u1.stories, u1.changed, u1.changes], [1, 1, 1, 3]);
    assert.ok(u1.notes.includes("1 ad here is no longer in the batch it came from: it stays here as it is"));
    const view = sourcesView({ brandDir: g, batchId: id });
    assert.deepEqual([view.changes, view.sources.find((r) => r.id === "c").left_out, view.undo], [3, 1, null], "a batch just merged has no step to undo: Undo the merge is the way");
    const r1 = updateSources({ brandDir: g, batchId: id, now: new Date("2026-11-23T10:00:00Z") });
    assert.deepEqual([r1.added, r1.replaced.sort(), r1.ads], [["107-c03-area-t1-navy"], ["101-c01-area-t1-navy", "106-c02-area-t3-white"], 7]);
    assert.equal(readFileSync(join(out, "101-c01-area-t1-navy/4x5/c01-area_4x5_v1.png"), "utf-8"), "re-rendered");
    assert.equal(B().ads.find((a) => a.folder === "106-c02-area-t3-white").story_file, "106-c02-area-t3-white/9x16/c02-area_9x16_v1.png");
    assert.ok(existsSync(join(out, "106-c02-area-t3-white/9x16/c02-area_9x16_v1.png")));
    assert.deepEqual([R()["101-c01-area-t1-navy"], R()["107-c03-area-t1-navy"]], ["exclude", "keep"], "the pick made here stays; a new ad comes with the Keep it has there");
    assert.equal(B().ads.find((a) => a.folder === "101-c01-area-t1-navy").merged.updated, "2026-11-23");
    assert.ok(existsSync(join(out, ".history/1/101-c01-area-t1-navy")), "what an update replaced is set aside in the batch");
    assert.equal(planView(updatePlan({ brandDir: g, batchId: id })).changes, 0, "and a second look finds nothing left to bring");
    // Remove a source: its ads leave, set aside; the source is free again.
    const rp = planView(removePlan({ brandDir: g, batchId: id, source: "c" }));
    assert.deepEqual([rp.ready, rp.ads, rp.kept, rp.left], [true, 2, 1, 5]);
    assert.deepEqual(removePlan({ brandDir: g, batchId: id, source: "zzz" }).problems, ["zzz has no ad in this batch"]);
    const rm = removeSource({ brandDir: g, batchId: id, source: "c", now: new Date("2026-11-24T10:00:00Z") });
    assert.deepEqual([rm.removed, rm.ads, B().merged_from.map((f) => f.batch), J(join(g, "batches/c/brief.json")).merged_into, R()["105-c01-area-t3-white"]], [["105-c01-area-t3-white", "106-c02-area-t3-white"], 5, ["a", "b"], undefined, undefined]);
    assert.ok(!existsSync(join(out, "105-c01-area-t3-white")) && existsSync(join(out, ".history/2/105-c01-area-t3-white")));
    // A number is never used twice, even after ads have left.
    const p = addPlan({ brandDir: g, batchId: id, sources: ["c"], leave: [`c/${C[2].folder}`, `c/${C[1].folder}`] }); assert.equal(p.adds, 1);
    const ad = addToMerged({ brandDir: g, batchId: id, sources: ["c"], leave: [`c/${C[2].folder}`, `c/${C[1].folder}`], now: new Date("2026-11-25T10:00:00Z") });
    assert.deepEqual(ad.added, ["108-c01-area-t3-white"]);
    // Undo, one step at a time: the add, then the remove, then the update.
    const u = undoPlan({ brandDir: g, batchId: id });
    assert.deepEqual([u.ready, u.step.kind, u.does], [true, "add", "the 1 ad it added leave this batch"]);
    undoLast({ brandDir: g, batchId: id });
    assert.ok(!B().ads.some((a) => a.folder === "108-c01-area-t3-white") && existsSync(join(out, ".undone/3/108-c01-area-t3-white")));
    assert.equal(J(join(g, "batches/c/brief.json")).merged_into, undefined);
    assert.equal(undoPlan({ brandDir: g, batchId: id }).step.kind, "remove");
    undoLast({ brandDir: g, batchId: id });
    assert.deepEqual(B().ads.map((a) => a.folder), ["101-c01-area-t1-navy", "102-c02-area-t1-navy", "103-v01-boat-quay-real-video", "104-v02-boat-quay-real-video", "105-c01-area-t3-white", "106-c02-area-t3-white", "107-c03-area-t1-navy"], "the ads come back where they were");
    assert.deepEqual([R()["105-c01-area-t3-white"], J(join(g, "batches/c/brief.json")).merged_into, B().merged_from.map((f) => f.batch)], ["keep", id, ["a", "b", "c"]]);
    // An update whose new ad is on Facebook is not undone; without that it is: the files and the ads as they were.
    json(`outputs/${id}/publish.json`, { campaign: { id: "1" }, ads: { "107-c03-area-t1-navy": { id: "9" } } });
    assert.deepEqual(undoPlan({ brandDir: g, batchId: id }).problems, ["1 of the ads this step added is on Facebook already: exclude it on Pick Ads instead"]);
    rmSync(join(out, "publish.json"));
    undoLast({ brandDir: g, batchId: id });
    assert.deepEqual(B().ads.map((a) => a.folder), ["101-c01-area-t1-navy", "102-c02-area-t1-navy", "103-v01-boat-quay-real-video", "104-v02-boat-quay-real-video", "105-c01-area-t3-white", "106-c02-area-t3-white"]);
    assert.notEqual(readFileSync(join(out, "101-c01-area-t1-navy/4x5/c01-area_4x5_v1.png"), "utf-8"), "re-rendered");
    assert.equal(B().ads.find((a) => a.folder === "106-c02-area-t3-white").story_file, undefined);
    assert.deepEqual(undoPlan({ brandDir: g, batchId: id }).problems, ["there is no step here to undo. To undo the whole merge, use Undo the merge: the batch is set aside, never deleted"]);
    assert.deepEqual(B().history.map((e) => [e.kind, !!e.undone]), [["update", true], ["remove", true], ["add", true]]);
    // Undoing a merge of two merged batches puts the emptied one back.
    third(G, "e"); const m2 = mergeBatches({ brandDir: g, sources: ["e", "c"], now: new Date("2026-11-29T03:00:00Z") }).batch_id;
    mergeAny({ brandDir: g, sources: [id, m2], now: new Date("2026-11-30T03:00:00Z") });
    assert.ok(!existsSync(join(g, "outputs", m2)));
    undoLast({ brandDir: g, batchId: id });
    assert.ok(existsSync(join(g, "outputs", m2, "batch.json")) && existsSync(join(g, "batches", m2, "brief.json")), "the merged batch that was emptied is back");
    assert.deepEqual([J(join(g, "batches/e/brief.json")).merged_into, B().ads.length], [m2, 6]);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("MB7 Stories versions from inside a merged batch: the images with none are counted by the batch they came from; the run makes them THERE, for those ads alone, under one cap of image calls for the lot, and Update brings them here; a version made there already needs no run; a source of added videos or one that is gone cannot make any, and that is said", async () => {
  const G = gym(), { d, g, put, json } = G;
  try {
    const C = third(G, "c", { n: 3 }); for (const a of C) rmSync(join(g, "outputs/c", a.folder, "9x16"), { recursive: true }); json("outputs/c/stories.json", { batch_id: "c", ads: [] });
    json("outputs/a/review.json", { ads: { [G.A[0].folder]: "keep" }, photos: {} });       // a's third image (no Stories version) goes in too
    const id = mergeAny({ brandDir: g, sources: ["a", "b", "c"], now: NOW }).batch_id, out = join(g, "outputs", id);
    const p = storiesPlan({ brandDir: g, batchId: id });
    assert.deepEqual([p.ready, p.ads, p.photos, p.on_file, p.cap, p.sources.map((s) => [s.id, s.ads, s.photos, s.why])], [true, 4, 2, 0, 4, [["a", 1, 1, null], ["c", 3, 1, null]]]);
    assert.deepEqual(p.sources[1].folders, C.map((a) => a.folder));
    // The run, with a Stories run of our own: it makes a version for each ad asked for and counts a call a photo.
    const asked = [];
    const runStories = async ({ brandDir, batchId, maxCalls, only }) => {
      const o = join(brandDir, "outputs", batchId), b = J(join(o, "batch.json")), sp = existsSync(join(o, "spend.json")) ? J(join(o, "spend.json")) : {}, st = existsSync(join(o, "stories.json")) ? J(join(o, "stories.json")) : { ads: [] };
      asked.push({ batchId, maxCalls, only, picks: Object.keys(J(join(o, "selections.json"))).length });
      for (const f of only) { const a = b.ads.find((x) => x.folder === f), file = `${f}/9x16/${a.candidate}-area_9x16_v1.png`; put(`outputs/${batchId}/${file}`, Buffer.from(`story-${f}`)); st.ads.push({ folder: f, file }); }
      json(`outputs/${batchId}/stories.json`, st); json(`outputs/${batchId}/spend.json`, { ...sp, stories_image_calls: (sp.stories_image_calls || 0) + 1 });
    };
    json("outputs/c/spend.json", { stories_image_calls: 5 });
    const lines = [], r = await makeStoriesFor({ brandDir: g, batchId: id, maxCalls: 4, deps: { runStories }, log: (m) => lines.push(m) });
    assert.deepEqual(asked.map((x) => [x.batchId, x.maxCalls, x.only.length]), [["a", 4, 1], ["c", 8, 3]], "each source's own running total, plus what is left of the one cap");
    assert.ok(asked.every((x) => x.picks > 0), "the source's picks file is written before its run");
    assert.deepEqual([r.calls, r.stories], [2, 4]);
    const B = J(join(out, "batch.json"));
    assert.ok(B.ads.filter((a) => !a.video_file).every((a) => a.story_file && existsSync(join(out, a.story_file))), "every image here now has its Stories version");
    assert.deepEqual([B.history.at(-1).kind, undoPlan({ brandDir: g, batchId: id }).ready], ["stories", false]);
    assert.deepEqual([storiesPlan({ brandDir: g, batchId: id }).ready, keptAds(out).filter((a) => a.story).length], [false, 6]);
    await assert.rejects(makeStoriesFor({ brandDir: g, batchId: id, maxCalls: 4, deps: { runStories } }), /every image here that can have a Stories version has one/);
    // A version made there since the merge needs no run; a source that is gone cannot make one.
    const D = third(G, "e", { n: 2 }); for (const a of D) rmSync(join(g, "outputs/e", a.folder, "9x16"), { recursive: true }); json("outputs/e/stories.json", { batch_id: "e", ads: [] });
    addToMerged({ brandDir: g, batchId: id, sources: ["e"], now: new Date("2026-11-28T03:00:00Z") });
    put(`outputs/e/${D[0].folder}/9x16/c01-area_9x16_v1.png`); json("outputs/e/stories.json", { batch_id: "e", ads: [{ folder: D[0].folder, file: `${D[0].folder}/9x16/c01-area_9x16_v1.png` }] });
    const p2 = storiesPlan({ brandDir: g, batchId: id });
    assert.deepEqual([p2.ads, p2.on_file, p2.sources.map((s) => [s.id, s.ads, s.on_file])], [1, 1, [["e", 1, 1]]]);
    rmSync(join(g, "outputs/e"), { recursive: true }); rmSync(join(g, "batches/e"), { recursive: true });
    const p3 = storiesPlan({ brandDir: g, batchId: id });
    assert.deepEqual([p3.ready, p3.stuck, p3.sources[0].why, p3.notes], [false, 2, "it is no longer there", ["2 images cannot get a Stories version: the batch they came from is no longer there, or the ad is no longer in it"]]);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("MB8 new words from inside a merged batch: an image prints its words, so each batch the images came from is re-rendered with them and the ads come back by Update; a video's words are only names and are set here; an area is renamed everywhere; the renderer's own rule is asked first; a re-render that fails puts that batch's brief back and changes nothing here; a source that is gone, with images here, is refused", async () => {
  const G = gym(), { d, g, put, json } = G;
  try {
    third(G, "c");
    const id = mergeAny({ brandDir: g, sources: ["a", "b", "c"], now: NOW }).batch_id, out = join(g, "outputs", id), B = () => J(join(out, "batch.json"));
    const check = ({ location, offer }) => [/^singapore$/i.test(location) && "location is the whole country", !offer && "offer is required"].filter(Boolean);
    assert.deepEqual(wordsPlan({ brandDir: g, batchId: id, offer: "6 Week Reset" }).problems, ["these are the words the batch has already"]);
    assert.deepEqual(wordsPlan({ brandDir: g, batchId: id, areas: { "boat quay & cbd": "Singapore" }, check }).problems, ["location is the whole country"]);
    const p = planView(wordsPlan({ brandDir: g, batchId: id, offer: "42 Day Reset", areas: { "BOAT QUAY & CBD": "RAFFLES PLACE" }, check }));
    assert.deepEqual([p.ready, p.now, p.renders, p.images, p.videos, p.sources.map((s) => [s.id, s.how, s.images, s.videos])], [true, { offer: "42 Day Reset", audience: null, locations: ["RAFFLES PLACE"] }, 2, 4, 2, [["a", "render", 2, 0], ["b", "videos", 0, 2], ["c", "render", 2, 0]]]);
    assert.deepEqual(p.sources[0].to, { offer: "42 Day Reset", audience: null, locations: ["RAFFLES PLACE"] });
    // A re-render of our own: the batch's ads take the brief's words and a new picture.
    const rendered = [], render = (fail) => (sid, path) => { if (sid === fail) return 1; const br = J(path), bp = join(g, "outputs", sid, "batch.json"), b = J(bp);
      for (const a of b.ads) { a.location = br.locations[0]; a.words = { ...a.words, location: br.locations[0], offer: br.offer, audience: br.audience }; later(join(g, "outputs", sid, a.file), Buffer.from(`${br.offer} ${a.folder}`)); }
      writeFileSync(bp, JSON.stringify(b)); rendered.push(sid); return 0; };
    const storied = [], args = { brandDir: g, batchId: id, offer: "42 Day Reset", areas: { "BOAT QUAY & CBD": "RAFFLES PLACE" }, check, log: () => {} };
    // The second source fails: its brief is put back, and nothing here has changed.
    await assert.rejects(changeWords({ ...args, deps: { render: render("c"), stories: () => 0 } }), /^Error: c could not be re-rendered with the new words, so its brief is put back and nothing in .* has changed\. a was re-rendered before it and carries the new words: change the words again once this is fixed\.$/);
    assert.deepEqual([J(join(g, "batches/c/brief.json")).offer, J(join(g, "batches", id, "brief.json")).offer, B().ads[0].words.offer], ["6 Week Reset", "6 Week Reset", "6 Week Reset"]);
    // Again, and it goes through: a is as asked already, c is re-rendered, b's videos are renamed.
    rendered.length = 0;
    const r = await changeWords({ ...args, deps: { render: render(null), stories: (sid) => { storied.push(sid); return 0; } } });
    assert.deepEqual([rendered, storied, r.images, r.videos, r.stale], [["c"], ["c"], 4, 2, []], "a batch that already carries the words is not re-rendered again; one with Stories versions has them re-rendered");
    assert.deepEqual(J(join(g, "batches", id, "brief.json")).locations.concat(J(join(g, "batches", id, "brief.json")).offer), ["RAFFLES PLACE", "42 Day Reset"]);
    assert.ok(B().ads.every((a) => a.location === "RAFFLES PLACE" && a.words.offer === "42 Day Reset" && a.words.location === "RAFFLES PLACE"), "every ad, image and video, carries the new words");
    assert.equal(readFileSync(join(out, B().ads[0].file), "utf-8"), "42 Day Reset 101-c01-area-t1-navy", "the image here is the re-rendered one");
    assert.deepEqual([J(join(g, "batches/b/brief.json")).offer, J(join(g, "outputs/b/batch.json")).ads[0].words.offer], ["42 Day Reset", "42 Day Reset"], "the batch of added videos has its own words changed too");
    assert.deepEqual([B().history.at(-1).kind, undoPlan({ brandDir: g, batchId: id }).problems[0]], ["words", "the last step changed the words in the batches the ads came from, and that is not undone from here: change the words back instead"]);
    assert.ok(existsSync(join(g, "outputs/c/selections.json")), "the source's picks file is written again after its re-render");
    // A source that is gone, with images here.
    rmSync(join(g, "outputs/c"), { recursive: true }); rmSync(join(g, "batches/c"), { recursive: true });
    assert.deepEqual(wordsPlan({ brandDir: g, batchId: id, offer: "Other" }).problems, ["2 images came from c, which is no longer there, so they cannot be re-rendered with new words: take that batch's ads out first (Sources → Remove)"]);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("MB9 a new area's name renames the ads' folders in the batch they came from, and a pick is kept by folder: the batch's Keeps and Excludes are carried over to the renamed ads, so an ad the owner excluded there stays out of the merged batch, and the ads here are matched to the renamed ones", async () => {
  const G = gym(), { d, g, json } = G;
  try {
    const { renameSync } = await import("node:fs");
    const C = third(G, "c", { n: 3 }); json("outputs/c/review.json", { ads: { [C[0].folder]: "keep", [C[2].folder]: "exclude" }, photos: {} });
    const id = mergeAny({ brandDir: g, sources: ["a", "b", "c"], now: NOW }).batch_id, out = join(g, "outputs", id), B = () => J(join(out, "batch.json"));
    assert.equal(B().ads.length, 6);
    // A re-render as the real one does it: the folder is named for the area, so every ad's folder changes.
    const render = (sid, path) => { const br = J(path), o = join(g, "outputs", sid), b = J(join(o, "batch.json")), slug = br.locations[0].toLowerCase().replace(/[^a-z0-9]+/g, "-");
      for (const a of b.ads) { const folder = a.folder.replace("-area-", `-${slug}-`); renameSync(join(o, a.folder), join(o, folder)); a.file = a.file.replace(a.folder, folder); a.folder = folder; a.location = br.locations[0]; a.words = { ...a.words, location: br.locations[0], offer: br.offer }; later(join(o, a.file), Buffer.from(`${br.locations[0]} ${folder}`)); }
      writeFileSync(join(o, "batch.json"), JSON.stringify(b)); if (existsSync(join(o, "stories.json"))) writeFileSync(join(o, "stories.json"), JSON.stringify({ ads: [] })); return 0; };
    const lines = [], r = await changeWords({ brandDir: g, batchId: id, areas: { "BOAT QUAY & CBD": "RAFFLES PLACE" }, deps: { render, stories: () => 0 }, log: (m) => lines.push(m) });
    assert.deepEqual(J(join(g, "outputs/c/review.json")).ads, { "101-c01-raffles-place-t3-white": "keep", "103-c03-raffles-place-t3-white": "exclude" }, "the picks there follow the ads to their new folders");
    assert.ok(lines.includes("· c: 2 of your picks there carried over to the renamed ads"));
    assert.deepEqual([B().ads.length, r.images, r.stale, B().ads.filter((a) => a.merged.batch === "c").map((a) => [a.folder, a.merged.folder, a.location])], [6, 4, [], [["105-c01-area-t3-white", "101-c01-raffles-place-t3-white", "RAFFLES PLACE"], ["106-c02-area-t3-white", "102-c02-raffles-place-t3-white", "RAFFLES PLACE"]]], "no excluded ad comes in, and each ad here now points at the renamed one");
    assert.equal(readFileSync(join(out, B().ads[4].file), "utf-8"), "RAFFLES PLACE 101-c01-raffles-place-t3-white");
    assert.equal(planView(updatePlan({ brandDir: g, batchId: id })).changes, 0);
  } finally { rmSync(d, { recursive: true, force: true }); }
});
