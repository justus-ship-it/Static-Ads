// A gym's Instagram videos for an offer (instagram-videos.mjs). No Meta, no model: a fake Graph client and fake
// listening; ffmpeg makes the test videos, served from memory to the reader.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { videosOf, squash, durationIn, programmesIn, fitFor, flagsOf, frameTimes, readInstagramVideos, readLibrary, writeLibrary, dropVideoFile, listenVideos, chooseVideo, videosForOffer, usedIn, findUses, IGV_DIR } from "./instagram-videos.mjs";
import { fingerprint, sameFootage } from "./video-match.mjs";
import { readiness, settleCut, shapeOf, batchPlan, addInstagramBatch, buildCutPrompt, IG_READY, INSTAGRAM, piecesFor, pausesOf, readVideo, toRead, LISTEN_PIECE, LISTEN_OVERLAP, soundOf } from "./instagram-videos.mjs";
import { keptAds } from "./meta-publish.mjs";
import { copyProblems, copyRules, seasonsIn, pastYearsIn } from "./draft-copy.mjs";

const clip = (file, { w = 720, h = 1280, seconds = 3, mov = false } = {}) => execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `testsrc=size=${w}x${h}:rate=10:duration=${seconds}`,
  "-f", "lavfi", "-i", `sine=frequency=300:duration=${seconds}`, "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", ...(mov ? ["-f", "mov"] : []), file]);
const gym = () => { const root = mkdtempSync(join(tmpdir(), "igv-")), dir = join(root, "brands", "test-gym"); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "gym-profile.json"), JSON.stringify({ schema: 3, gym: "test-gym", display_name: "Test Gym", social: { instagram: "testgym" } })); return { root, dir }; };
const NOW = new Date("2026-12-18T04:00:00Z");
const said = (text, start = 1, end = 3) => ({ text, start, end, kind: "speech" });

test("IV1 the rules: videos in a list of posts, the offer's words, the fit and the flags", () => {
  // every video post, and each video of a carousel; photos left out
  const posts = [
    { id: "1", media_type: "VIDEO", media_product_type: "REELS", permalink: "https://www.instagram.com/reel/AbC1/", timestamp: "2026-12-01T00:00:00+0000", caption: "hi", like_count: 12, media_url: "https://cdn/1.mp4", thumbnail_url: "https://cdn/1.jpg" },
    { id: "2", media_type: "IMAGE", permalink: "https://www.instagram.com/p/Ph1/", media_url: "https://cdn/2.jpg" },
    { id: "3", media_type: "CAROUSEL_ALBUM", permalink: "https://www.instagram.com/p/Car9/", timestamp: "2026-11-01T00:00:00+0000", children: { data: [{ id: "3a", media_type: "IMAGE", media_url: "x" }, { id: "3b", media_type: "VIDEO", media_url: "https://cdn/3b.mp4" }, { id: "3c", media_type: "VIDEO" }] } },
  ];
  const v = videosOf(posts);
  assert.deepEqual(v.map((x) => x.id), ["ig-AbC1", "ig-Car9-1", "ig-Car9-2"]);
  assert.equal(v[0].likes, 12); assert.equal(v[0].product, "REELS"); assert.equal(v[1].in_post, 2); assert.equal(v[2].of, 3); assert.equal(v[2].url, null);

  // words compared the way they are written two ways
  assert.equal(squash("六週 精實體態計劃"), squash("6週精實體態計畫"));
  assert.equal(squash("六周"), squash("6週"));
  assert.deepEqual(durationIn("40天川字肌計畫"), ["40d"]); assert.deepEqual(durationIn("a six-week challenge"), ["6w"]); assert.deepEqual(durationIn("六週"), ["6w"]);
  assert.deepEqual(programmesIn("報名我們的男性線條挑戰！還有40天川字肌計畫"), ["40天川字肌計畫"]);
  assert.deepEqual(programmesIn("join the 6 Week Body Reset Challenge today"), ["6 Week Body Reset Challenge"]);

  const offer = "六週精實體態計畫", offers = [offer, "40天川字肌計畫", "男性線條挑戰計畫"];
  const vid = (phrases, screen = [], extra = {}) => ({ id: "x", seconds: 20, read: { phrases, screen, ...extra } });
  assert.equal(fitFor({ id: "x" }, { offer }).fit, "unread");
  assert.equal(fitFor(vid([said("快來參加六週精實體態計劃")]), { offer, offers }).fit, "this", "計劃 is 計畫");
  assert.equal(fitFor(vid([], [{ text: "精實體態計畫", start: 0, end: 2 }]), { offer, offers }).fit, "this", "the programme without its length, on screen");
  let f = fitFor(vid([said("40天川字肌計畫開跑")]), { offer, offers });
  assert.equal(f.fit, "other"); assert.match(f.why, /another offer: 40天川字肌計畫/);
  assert.equal(fitFor(vid([said("八週挑戰開始")]), { offer, offers }).fit, "other", "another length");
  f = fitFor(vid([said("男生們一起來練")]), { offer, audience: "女性", offers });
  assert.equal(f.fit, "other"); assert.match(f.why, /speaks to men/);
  f = fitFor(vid([said("每天練45分鐘就夠")]), { offer, offers });
  assert.equal(f.fit, "general"); assert.match(f.why, /names no offer/);
  assert.equal(fitFor(vid([{ text: "40天川字肌計畫", start: 0, end: 3, kind: "lyrics" }]), { offer, offers }).fit, "general", "a song's words are not the video's");
  assert.equal(fitFor({ ...vid([said("練起來")]), caption: "報名 40天川字肌計畫" }, { offer, offers }).fit, "general", "the caption is not in the ad");
  assert.match(fitFor({ ...vid([said("練起來")]), caption: "報名 40天川字肌計畫" }, { offer, offers }).why, /caption names 40天川字肌計畫/);

  // flags, each with where and when; never on a song's words
  const flags = flagsOf(vid([said("2025年最後一次機會", 2, 4), said("今年過年前一起練", 5, 7), said("先來免費體驗課", 8, 9), said("我瘦了5公斤", 10, 12), { text: "summer 2025", start: 13, end: 14, kind: "lyrics" }], [{ text: "全台最強 2026", start: 15, end: 16 }, { text: "只要NT$999", start: 17, end: 18 }]), { now: NOW });
  const kinds = flags.map((x) => `${x.kind}:${x.words}`);
  for (const k of ["year:2025", "season:今年", "season:過年", "trial:免費", "trial:體驗課", "weight:瘦了5公斤", "country:全台", "year:2026", "price:NT$999"]) assert.ok(kinds.includes(k), `${k} in ${kinds.join(" | ")}`);
  assert.ok(!kinds.some((k) => /summer/.test(k)), "lyrics are not flagged");
  const y = flags.find((x) => x.words === "2025"); assert.equal(y.where, "said"); assert.equal(y.start, 2); assert.equal(y.note, "a past year");
  assert.equal(flags.find((x) => x.words === "2026").note, "this year"); assert.equal(flags.find((x) => x.words === "2026").where, "on screen");
  assert.ok(flagsOf(vid([], [], { before_after: true })).some((x) => x.kind === "before_after"), "before-and-after as the frames show it");
  assert.deepEqual(flagsOf({ id: "x" }), []);

  // frames read: one every 1.5 s, never more than 24, spread over the video
  assert.equal(frameTimes(6).length, 4); assert.equal(frameTimes(120).length, 24); assert.ok(frameTimes(120).at(-1) < 120);

  // the copy rule: a past year always refused; season words refused in the agent's drafts only, never the offer's own
  const rules = copyRules({});
  const d = (message) => ({ message, headline: "", description: "" });
  assert.ok(copyProblems(d(`${offer} 2025 回來了`), { offer, rules, kind: "copy", now: NOW }).some((p) => /past year \(2025\)/.test(p)));
  assert.deepEqual(copyProblems(d(`${offer} 2026 開跑`), { offer, rules, kind: "copy", now: NOW }), [], "this year is not a past year");
  assert.deepEqual(copyProblems(d(`今年一起完成${offer}`), { offer, rules, kind: "copy", now: NOW }), [], "the owner's own copy may say a season word");
  assert.ok(copyProblems(d(`今年一起完成${offer}`), { offer, rules, kind: "copy", now: NOW, seasons: true }).some((p) => /season or holiday word \(今年\)/.test(p)));
  assert.deepEqual(copyProblems(d("報名六週夏季甩肉挑戰"), { offer: "六週夏季甩肉挑戰", rules, kind: "copy", now: NOW, seasons: true }), [], "a season word the offer carries is the offer's name");
  assert.deepEqual(seasonsIn("我三年前開始運動"), [], "years ago is not a season"); assert.deepEqual(pastYearsIn("since 2019, now 2026", NOW), ["2019"]);
});

test("IV2 reading the videos: downloads, the gym's own media, the owner's file, a re-read keeps what is known", async () => {
  const { root, dir } = gym();
  try {
    const a = join(root, "a.mp4"), b = join(root, "b.mp4"), mov = join(root, "c.mov"); clip(a); clip(b, { seconds: 4 }); clip(mov, { mov: true });
    const files = { "https://cdn/a.mp4": readFileSync(a), "https://cdn/b-owned.mp4": readFileSync(b), "https://cdn/a.jpg": Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]) };
    const fetchImpl = async (url) => files[url] ? { ok: true, status: 200, arrayBuffer: async () => files[url] } : { ok: false, status: 404 };
    let likes = 5;
    const posts = () => [
      { id: "m1", media_type: "VIDEO", media_product_type: "REELS", permalink: "https://www.instagram.com/reel/One1/", timestamp: "2026-12-10T00:00:00+0000", caption: "first", like_count: likes, media_url: "https://cdn/a.mp4", thumbnail_url: "https://cdn/a.jpg" },
      { id: "m2", media_type: "VIDEO", media_product_type: "REELS", permalink: "https://www.instagram.com/reel/Two2/", timestamp: "2026-12-09T00:00:00+0000", caption: "licensed music, owned media has it" },
      { id: "m3", media_type: "VIDEO", media_product_type: "REELS", permalink: "https://www.instagram.com/reel/Three3/", timestamp: "2026-12-08T00:00:00+0000", caption: "no download anywhere" },
      { id: "m4", media_type: "IMAGE", permalink: "https://www.instagram.com/p/Pic4/", media_url: "https://cdn/p.jpg" },
    ];
    const asked = [];
    const client = {
      list: async () => [{ id: "pg", name: "Strategym", instagram_business_account: { id: "ask1", username: "strategym" } }],
      get: async (id, params) => {
        asked.push(id);
        if (id === "ask1") { assert.match(params.fields, /caption,like_count/); return { business_discovery: { username: "testgym", name: "Test Gym", followers_count: 900, media_count: 4, media: { data: posts() } } }; }
        if (id === "m2") return { media_url: "https://cdn/b-owned.mp4" };
        if (id === "m3") return { id: "m3" };
        throw new Error("unexpected " + id);
      },
    };
    const r = await readInstagramVideos({ gymDir: dir, handle: "@testgym", client, fetchImpl, log: () => {}, now: NOW });
    assert.equal(r.added, 3); assert.equal(r.fetched, 2); assert.equal(r.owned, 1); assert.equal(r.missing, 1);
    let lib = readLibrary(dir);
    assert.deepEqual(lib.videos.map((v) => v.id), ["ig-One1", "ig-Two2", "ig-Three3"], "newest first, photos left out");
    const [one, two, three] = lib.videos;
    assert.equal(one.file, "files/ig-One1.mp4"); assert.equal(one.from, "discovery"); assert.equal(one.w, 720); assert.equal(one.h, 1280); assert.ok(one.sound); assert.equal(one.likes, 5); assert.equal(one.thumb, "thumbs/ig-One1.jpg");
    assert.equal(two.from, "owned", "asked again as the gym's own media"); assert.equal(two.seconds, 4); assert.ok(two.thumb, "a poster frame when Instagram gives none");
    assert.equal(three.file, null); assert.match(three.no_file, /drop the video file here/);
    assert.ok(!asked.includes("m1"), "a post with a download is not asked again");

    // the owner's file for the one with no download: a MOV re-wrapped, nothing re-encoded
    const dropped = dropVideoFile(dir, "ig-Three3", readFileSync(mov), { name: "from the gym.mov" });
    assert.equal(dropped.file, "files/ig-Three3.mp4"); assert.equal(dropped.from, "owner"); assert.equal(dropped.no_file, undefined);
    assert.ok(existsSync(join(dir, IGV_DIR, "files", "ig-Three3.mp4")));
    assert.throws(() => dropVideoFile(dir, "ig-Three3", Buffer.from("not a video at all")), /MP4 or a MOV/);
    assert.throws(() => dropVideoFile(dir, "ig-Nope", readFileSync(a)), /no such Instagram video/);

    // a reading and a decision survive a re-read; the likes are brought up to date; nothing is downloaded twice
    lib = readLibrary(dir); lib.videos[0].read = { phrases: [], screen: [] }; writeLibrary(dir, lib);
    chooseVideo(dir, { offer: "六週精實體態計畫", id: "ig-One1", choice: "out" });
    likes = 50; asked.length = 0;
    const again = await readInstagramVideos({ gymDir: dir, handle: "testgym", client, fetchImpl, log: () => {}, now: NOW });
    assert.equal(again.added, 0); assert.equal(again.fetched, 0); assert.equal(again.missing, 0);
    lib = readLibrary(dir);
    assert.equal(lib.videos[0].likes, 50); assert.ok(lib.videos[0].read, "the reading is kept"); assert.equal(lib.videos[2].from, "owner", "the owner's file is kept");
    assert.equal(lib.choices[squash("六週精實體態計畫")].videos["ig-One1"], "out");
    assert.ok(!asked.includes("m2") && !asked.includes("m3"));
    // a dropped file replaces an old one, set aside, and its reading goes with the old file
    lib.videos[2].read = { phrases: [], screen: [] }; writeLibrary(dir, lib);
    dropVideoFile(dir, "ig-Three3", readFileSync(a));
    assert.equal(readLibrary(dir).videos[2].read, undefined); assert.ok(existsSync(join(dir, IGV_DIR, "_replaced")));
    await assert.rejects(readInstagramVideos({ gymDir: dir, handle: "not a handle!", client, fetchImpl, log: () => {} }), /not an Instagram handle/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("IV3 listened to and sorted for the owner's offer: his moves, and a video used for another offer", async () => {
  const { root, dir } = gym();
  try {
    mkdirSync(join(dir, IGV_DIR, "files"), { recursive: true });
    const mk = (id, seconds = 6) => { clip(join(dir, IGV_DIR, "files", `${id}.mp4`), { seconds }); return { id, file: `files/${id}.mp4`, seconds, taken: "2026-12-01" }; };
    writeLibrary(dir, { handle: "testgym", videos: [mk("ig-A"), mk("ig-B"), mk("ig-C"), mk("ig-D"), { id: "ig-E", file: null, no_file: "drop it" }, { ...mk("ig-F"), seconds: 2093 }] });
    writeFileSync(join(dir, "ad-wordings.json"), JSON.stringify({ wordings: [{ text: "40天川字肌計畫" }] }));
    const heard = { "ig-A.mp4": [said("快來參加六週精實體態計畫")], "ig-B.mp4": [said("40天川字肌計畫開跑")], "ig-C.mp4": [said("2025年最後機會", 1, 2)], "ig-D.mp4": [said("今天也要練", 0, 1)] };
    let sheets = 0;
    const models = {
      listen: async (file) => ({ phrases: heard[file.split("/").pop()] || [], music: false, sounds: "room" }),
      look: async (sheet, n) => { sheets++; assert.ok(existsSync(sheet), "a sheet of the frames"); assert.equal(n, 4); return { text: sheet.includes("ig-D") ? [{ frame: 2, words: "過年前報名" }, { frame: 99, words: "not a frame" }] : [], shows: "a class", to_camera: true, people: 3, who: "women", before_after: false }; },
    };
    const r = await listenVideos({ gymDir: dir, models, log: () => {} });
    assert.equal(r.read, 4); assert.equal(sheets, 4, "the one with no file is not read, nor the 35-minute one");
    assert.match(readLibrary(dir).videos.find((v) => v.id === "ig-F").skip, /longer than 15 minutes/);
    const d = readLibrary(dir).videos.find((v) => v.id === "ig-D");
    assert.deepEqual(d.read.screen.map((x) => [x.text, x.frame]), [["過年前報名", 2]], "on-screen words with the frame they are on; a frame that is not there is dropped");
    assert.ok(d.read.screen[0].start >= 0 && d.read.screen[0].end <= 6);
    assert.equal((await listenVideos({ gymDir: dir, models, log: () => {} })).read, 0, "nothing read twice");

    const offer = "六週精實體態計畫";
    let rows = Object.fromEntries(videosForOffer(dir, { offer, audience: "女性", now: NOW }).map((x) => [x.id, x]));
    assert.equal(rows["ig-A"].fit, "this"); assert.ok(rows["ig-A"].in);
    assert.equal(rows["ig-B"].fit, "other"); assert.ok(!rows["ig-B"].in); assert.equal(rows["ig-B"].agent, "out");
    assert.equal(rows["ig-C"].fit, "general"); assert.ok(rows["ig-C"].in); assert.deepEqual(rows["ig-C"].flags.map((x) => x.words), ["2025"]);
    assert.ok(rows["ig-D"].flags.some((x) => x.words === "過年" && x.where === "on screen"));
    assert.ok(!rows["ig-E"].in, "a video with no file is never in"); assert.equal(rows["ig-E"].fit, "unread");
    // the owner's one click each way, kept for this offer only; null puts it back to what the agent said
    chooseVideo(dir, { offer, id: "ig-B", choice: "in" }); chooseVideo(dir, { offer, id: "ig-C", choice: "out" });
    rows = Object.fromEntries(videosForOffer(dir, { offer, now: NOW }).map((x) => [x.id, x]));
    assert.ok(rows["ig-B"].in); assert.equal(rows["ig-B"].choice, "in"); assert.ok(!rows["ig-C"].in);
    assert.ok(!Object.fromEntries(videosForOffer(dir, { offer: "40天川字肌計畫", now: NOW }).map((x) => [x.id, x]))["ig-B"].choice, "another offer has its own moves");
    chooseVideo(dir, { offer, id: "ig-C", choice: null });
    assert.ok(Object.fromEntries(videosForOffer(dir, { offer, now: NOW }).map((x) => [x.id, x]))["ig-C"].in);
    assert.throws(() => chooseVideo(dir, { offer, id: "ig-A", choice: "maybe" }), /in or out/);

    // a general video already in another offer's batch: shown, not ticked, and said; in this offer's own batch it stays ticked
    mkdirSync(join(dir, "outputs", "b-40"), { recursive: true });
    writeFileSync(join(dir, "outputs", "b-40", "batch.json"), JSON.stringify({ offer: "40天川字肌計畫", ads: [{ folder: "101", offer: "40天川字肌計畫", video: { instagram: "ig-D" } }] }));
    mkdirSync(join(dir, "outputs", "_set-aside"), { recursive: true });
    writeFileSync(join(dir, "outputs", "_set-aside", "batch.json"), JSON.stringify({ ads: [{ video: { instagram: "ig-C" } }] }));
    assert.deepEqual(usedIn(dir), { "ig-D": [{ batch: "b-40", folder: "101", offer: "40天川字肌計畫" }] }, "a set-aside folder does not count");
    rows = Object.fromEntries(videosForOffer(dir, { offer, now: NOW }).map((x) => [x.id, x]));
    assert.ok(!rows["ig-D"].in); assert.match(rows["ig-D"].why, /already in the b-40 batch for 40天川字肌計畫/); assert.equal(rows["ig-D"].used.length, 1);
    chooseVideo(dir, { offer, id: "ig-D", choice: "in" });
    assert.ok(Object.fromEntries(videosForOffer(dir, { offer, now: NOW }).map((x) => [x.id, x]))["ig-D"].in, "one click re-uses it for this offer");
    assert.ok(Object.fromEntries(videosForOffer(dir, { offer: "40天川字肌計畫", now: NOW, batch: "b-40" }).map((x) => [x.id, x]))["ig-D"].in, "its own batch does not count against it");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("IV4 used before: the same footage found in the app's batches, an ad made from the post, a poster frame; the owner's four defaults", () => {
  const { root, dir } = gym();
  const lav = (file, src, { w = 720, h = 1280, seconds = 8, from = 0, scale = null } = {}) => execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `${src}=size=${w}x${h}:rate=10`, "-t", String(seconds), "-ss", String(from), "-vf", scale || "null", "-an", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", file]);
  try {
    const igd = join(dir, IGV_DIR, "files"); mkdirSync(igd, { recursive: true }); mkdirSync(join(dir, IGV_DIR, "thumbs"), { recursive: true });
    lav(join(igd, "ig-Same.mp4"), "testsrc2", { seconds: 10 }); lav(join(igd, "ig-Other.mp4"), "mandelbrot", { seconds: 8 });
    // an ad cut from ig-Same: three seconds in, re-encoded at another size, plus a different clip after it
    const ob = join(dir, "outputs", "2026-12-17-old"); mkdirSync(join(ob, "101-v01-x-real-video"), { recursive: true }); mkdirSync(join(ob, "102-v02-x-real-video"), { recursive: true });
    lav(join(ob, "101-v01-x-real-video", "v.mp4"), "testsrc2", { seconds: 10, from: 3, scale: "scale=1080:1920" });
    lav(join(ob, "102-v02-x-real-video", "v.mp4"), "smptehdbars", { seconds: 6 });
    writeFileSync(join(ob, "batch.json"), JSON.stringify({ offer: "六週精實體態計畫", ads: [{ folder: "101-v01-x-real-video", video_file: "101-v01-x-real-video/v.mp4", words: { offer: "六週精實體態計畫" } }, { folder: "102-v02-x-real-video", video_file: "102-v02-x-real-video/v.mp4", words: { offer: "六週精實體態計畫" } }] }));
    const a = fingerprint(join(ob, "101-v01-x-real-video", "v.mp4")), b = fingerprint(join(igd, "ig-Same.mp4")), c = fingerprint(join(igd, "ig-Other.mp4"));
    assert.ok(sameFootage(a, b).same, "a cut of the footage, re-encoded at another size, is the same footage");
    assert.ok(!sameFootage(a, c).same, "other footage is not");
    // the account: an ad made from the post itself, and a video ad whose poster is a frame of ig-Other
    mkdirSync(join(dir, "history-pictures"), { recursive: true });
    execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-ss", "4", "-i", join(igd, "ig-Other.mp4"), "-frames:v", "1", "-vf", "scale=360:-2", join(dir, "history-pictures", "p1.jpg")]);
    writeFileSync(join(dir, "account-history.json"), JSON.stringify({ campaigns: [], adsets: [], ads: [{ id: "ad-post", media: "video", ig_media: "m-other", all_time: {} }, { id: "ad-poster", media: "video", poster: "p1", all_time: {} }, { id: "ad-none", media: "video", poster: "nope", all_time: {} }] }));
    writeLibrary(dir, { handle: "testgym", videos: [{ id: "ig-Same", media_id: "m-same", file: "files/ig-Same.mp4", seconds: 10 }, { id: "ig-Other", media_id: "m-other", file: "files/ig-Other.mp4", seconds: 8 }] });
    const r = findUses(dir);
    assert.equal(r.used, 2);
    const lib = readLibrary(dir), u = Object.fromEntries(lib.videos.map((v) => [v.id, v.uses]));
    assert.deepEqual(u["ig-Same"].map((x) => [x.how, x.batch, x.folder]), [["content", "2026-12-17-old", "101-v01-x-real-video"]]);
    assert.deepEqual(u["ig-Other"].map((x) => [x.how, x.ad_id]).sort(), [["post", "ad-post"], ["poster", "ad-poster"]]);
    assert.ok(existsSync(join(dir, IGV_DIR, "fingerprints.json")), "fingerprints are kept, so the next check is quick");

    // the four defaults, with the results the account says (rows as allRows gives them)
    const offer = "六週精實體態計畫", heard = (t) => ({ phrases: [{ text: t, start: 0, end: 2, kind: "speech" }], screen: [] });
    const row = (o) => ({ source: "account", ad_id: o.id, status: o.status || "paused", leads: o.leads, spend: o.spend, cost_per_lead: o.leads ? o.spend / o.leads : null, ad_name: o.name, adset_name: "set", campaign: o.campaign || "", offer: null });
    const rows = [row({ id: "r-run", status: "live", leads: 9, spend: 900, campaign: "六週精實體態計畫 test" }), row({ id: "r-good", leads: 10, spend: 800, campaign: "1217 六週精實體態計畫" }), row({ id: "r-poor", leads: 1, spend: 900, campaign: "六週精實體態計畫 old" }), row({ id: "r-40", leads: 6, spend: 600, campaign: "40天川字肌計畫" }), row({ id: "m1", leads: 5, spend: 500 }), row({ id: "m2", leads: 5, spend: 1000 })];
    writeLibrary(dir, { handle: "testgym", videos: [
      { id: "ig-run", file: "files/ig-Same.mp4", read: heard("練起來"), uses: [{ how: "poster", ad_id: "r-run" }] },
      { id: "ig-good", file: "files/ig-Same.mp4", read: heard("練起來"), uses: [{ how: "poster", ad_id: "r-good" }] },
      { id: "ig-poor", file: "files/ig-Same.mp4", read: heard("練起來"), uses: [{ how: "poster", ad_id: "r-poor" }] },
      { id: "ig-40", file: "files/ig-Same.mp4", read: heard("練起來"), uses: [{ how: "poster", ad_id: "r-40" }] },
      { id: "ig-new", file: "files/ig-Same.mp4", read: heard("練起來"), uses: [] },
    ] });
    const by = Object.fromEntries(videosForOffer(dir, { offer, rows, now: NOW }).map((x) => [x.id, x]));
    assert.equal(by["ig-run"].in, false); assert.match(by["ig-run"].why, /already running in the ad/);
    assert.equal(by["ig-good"].in, true); assert.match(by["ig-good"].why, /ran before for this offer: 10 leads at 80/);
    assert.equal(by["ig-poor"].in, false); assert.match(by["ig-poor"].why, /ran before for this offer: 1 lead at 900/);
    assert.equal(by["ig-40"].in, false); assert.match(by["ig-40"].why, /already in the ad/);
    assert.equal(by["ig-new"].in, true);
    assert.equal(by["ig-good"].used[0].leads, 10, "each use carries its numbers");
    chooseVideo(dir, { offer, id: "ig-run", choice: "in" });
    assert.ok(Object.fromEntries(videosForOffer(dir, { offer, rows, now: NOW }).map((x) => [x.id, x]))["ig-run"].in, "one click overrides");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("IV5 the offer's videos as a batch: low resolution left out, a long one cut by the agent at sentence ends and clear of its flags, flagged ones kept only on the owner's Keep", async () => {
  const { root, dir } = gym();
  try {
    // the rules, pure
    assert.equal(readiness({ file: "f", w: 360, h: 640, seconds: 20 }).ok, false);
    assert.match(readiness({ file: "f", w: 360, h: 640, seconds: 20 }).why, /low resolution \(360×640\)/);
    assert.deepEqual(readiness({ file: "f", w: 720, h: 960, seconds: 30 }), { ok: true, cut: false, why: null }, "any shape is used as it is");
    assert.equal(readiness({ file: "f", w: 720, h: 1280, seconds: 95 }).ok, false, "a long video not listened to cannot be cut");
    assert.equal(readiness({ file: "f", w: 720, h: 1280, seconds: 95, read: { phrases: [] } }).cut, true);
    assert.equal(readiness({ no_file: "x" }).ok, false);
    assert.equal(shapeOf(720, 1280), "9x16"); assert.equal(shapeOf(720, 900), "4x5"); assert.equal(shapeOf(720, 960), "3x4");
    const long = { seconds: 90, read: { phrases: [said("第一句話很長", 2, 8), said("第二句", 10, 14), said("2025年的活動", 20, 24), said("第四句", 30, 40), said("第五句", 50, 60)] } };
    const flags = [{ start: 20, end: 24, label: "a year", words: "2025" }];
    const c = settleCut([{ from: 4, to: 12, why: "hook" }, { from: 19, to: 26, why: "the year" }, { from: 31, to: 39, why: "middle" }], long, flags);
    assert.deepEqual(c.ranges, [[1.85, 14.3], [29.85, 40.3]], "a stretch moves to its sentences' ends, with room before and after; the flagged one is dropped");
    assert.equal(c.seconds, 22.9);
    assert.match(settleCut([{ from: 2, to: 8, why: "x" }], long, []).error, /under 15 s/);
    assert.deepEqual(settleCut([{ from: 1, to: 10.6, why: "ends just into the next sentence" }, { from: 29, to: 40, why: "x" }], long, []).ranges[0], [0.85, 10], "an end just inside the next sentence does not take it");
    assert.match(settleCut([{ from: 20, to: 24, why: "x" }], long, flags).error, /left nothing/);
    const tooMuch = settleCut([{ from: 0, to: 40, why: "a" }, { from: 49, to: 61, why: "b" }], long, []);
    assert.ok(tooMuch.seconds <= IG_READY.cut[1], "never over the most an ad runs");
    assert.match(buildCutPrompt({ ...long, read: long.read }, { offer: "六週精實體態計畫", flags }), /LEAVE OUT[\s\S]*2025/);

    // the library: a long one (read), a low-resolution one, a short one with a flag, an unticked one
    const igd = join(dir, IGV_DIR, "files"); mkdirSync(igd, { recursive: true });
    clip(join(igd, "ig-Long.mp4"), { seconds: 70 }); clip(join(igd, "ig-Low.mp4"), { w: 360, h: 640, seconds: 10 }); clip(join(igd, "ig-Short.mp4"), { w: 720, h: 900, seconds: 12 });
    const offer = "六週精實體態計畫";
    writeLibrary(dir, { handle: "testgym", videos: [
      { id: "ig-Long", post: "https://www.instagram.com/reel/Long/", file: "files/ig-Long.mp4", seconds: 70, w: 720, h: 1280, sound: true, read: { phrases: [said("你想改變嗎", 1, 4), said("我們的教練會陪你", 5, 12), said("每一次訓練都很有效", 13, 22), said("2025年冬天的活動", 30, 36), said("快來參加六週精實體態計畫", 40, 48)], screen: [] } },
      { id: "ig-Low", file: "files/ig-Low.mp4", seconds: 10, w: 360, h: 640, sound: true, read: { phrases: [said("練起來")], screen: [] } },
      { id: "ig-Short", file: "files/ig-Short.mp4", seconds: 12, w: 720, h: 900, sound: true, read: { phrases: [said("去年我們一起練", 1, 4)], screen: [{ text: "2025", start: 1, end: 3 }] } },
      { id: "ig-None", seconds: 9, w: 720, h: 1280, read: null },
    ] });
    const plan = batchPlan(dir, { offer, rows: [], now: NOW });
    assert.deepEqual(plan.add, ["ig-Long", "ig-Short"]); assert.deepEqual(plan.cut, ["ig-Long"]);
    assert.deepEqual(plan.left.map((l) => l.id), [], "the low-resolution one is not even ticked");
    const low = videosForOffer(dir, { offer, rows: [], now: NOW }).find((x) => x.id === "ig-Low");
    assert.equal(low.in, false); assert.match(low.why, /low resolution/);

    await assert.rejects(addInstagramBatch({ brandDir: dir, offer, locations: ["Singapore"], now: NOW, log: () => {} }), /whole country|Singapore/i);
    let asked = null;
    const ask = async (prompt) => { asked = prompt; return { stretches: [{ from: 1, to: 22, why: "the hook and the coaches" }, { from: 30, to: 36, why: "flagged: dropped" }, { from: 41, to: 47, why: "the offer" }], note: "keeps the coaches and the offer" }; };
    const r = await addInstagramBatch({ brandDir: dir, offer, locations: ["信義區"], audience: "女性", ask, finish: false, rows: [], now: NOW, log: () => {} });
    assert.match(asked, /2025年冬天的活動/); assert.match(asked, /LEAVE OUT/);
    assert.equal(r.videos, 2); assert.equal(r.ads, 2); assert.equal(r.cut, 1);
    const out = join(dir, "outputs", r.batch_id), batch = JSON.parse(readFileSync(join(out, "batch.json"), "utf8"));
    assert.equal(batch.imported, INSTAGRAM); assert.equal(JSON.parse(readFileSync(join(dir, "batches", r.batch_id, "brief.json"), "utf8")).imported, INSTAGRAM);
    const [a1, a2] = batch.ads;
    assert.equal(a1.video.kind, "instagram"); assert.equal(a1.video.instagram, "ig-Long"); assert.ok(a1.folder.endsWith("-instagram-video"));
    assert.deepEqual(a1.video.cut.ranges, [[0.85, 22.3], [39.85, 48.3]]);
    assert.ok(Math.abs(a1.video.seconds - 29.9) < 0.01);
    assert.ok(existsSync(join(out, a1.video_file)) && existsSync(join(out, a1.file)));
    const dur = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", join(out, a1.video_file)]).toString());
    assert.ok(Math.abs(dur - 29.9) < 0.4, `the cut runs ${dur} s`);
    assert.equal(a1.video.decide, undefined, "the flagged stretch is not in the cut, so nothing to decide");
    assert.equal(a2.ratio, "4x5", "its own shape"); assert.ok(a2.video.decide?.some((d) => /2025/.test(d)), "a flag in the video goes to the owner");
    // published only on his Keep: an ad not looked at counts as kept, this one must not
    assert.deepEqual(keptAds(out, batch).map((a) => a.folder), [a1.folder]);
    assert.equal(keptAds(out, batch)[0].video_kind, "instagram");
    writeFileSync(join(out, "review.json"), JSON.stringify({ ads: { [a2.folder]: "keep" }, photos: {} }));
    assert.equal(keptAds(out, batch).length, 2);
    // used before: this batch now counts, and the cut is kept for the offer
    assert.deepEqual(usedIn(dir)["ig-Long"].map((u) => u.batch), [r.batch_id]);
    assert.equal(readLibrary(dir).videos.find((v) => v.id === "ig-Long").cut.seconds, 29.9);
    // a second batch for the same offer: these are already in one, so they are left out and said; his click puts them back, and the cut is reused (no call)
    const after = Object.fromEntries(videosForOffer(dir, { offer, rows: [], now: NOW }).map((x) => [x.id, x]));
    assert.equal(after["ig-Long"].in, false); assert.match(after["ig-Long"].why, new RegExp(`already in the ${r.batch_id} batch for this offer`));
    chooseVideo(dir, { offer, id: "ig-Long", choice: "in" });
    const again = await addInstagramBatch({ brandDir: dir, offer, locations: ["信義區"], ask: async () => { throw new Error("no call expected"); }, finish: false, rows: [], now: NOW, log: () => {} });
    assert.notEqual(again.batch_id, r.batch_id);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("IV6 a long video is heard in pieces split at pauses, each put back in place; one read before is heard again with what was seen kept", async () => {
  // pure: pieces end in the middle of the last pause before they would run over
  assert.deepEqual(piecesFor(30, []), [[0, 30]]);
  assert.deepEqual(piecesFor(100, [{ start: 25, end: 26 }, { start: 37, end: 38 }, { start: 70, end: 71 }]), [[0, 37.5], [37.5, 70.5], [70.5, 100]]);
  assert.deepEqual(piecesFor(90, []), [[0, 40], [40, 80], [80, 90]], "no pause: cut at the most a piece runs");
  assert.deepEqual(piecesFor(60, [{ start: 30, end: 31, db: -20 }, { start: 35, end: 36, db: -26 }, { start: 38, end: 38.6, db: -20 }]), [[0, 35.5], [35.5, 60]], "the deepest pause, not the latest shallow one");
  const { root, dir } = gym();
  try {
    const f = join(root, "long.mp4");
    // 90 s: a tone with a silent gap at 30–31 s and 62–63 s
    execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=320x568:rate=5:duration=90", "-f", "lavfi", "-i", "sine=frequency=300:duration=90",
      "-af", "volume=enable='between(t,30,31)+between(t,62,63)':volume=0", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", f]);
    const pauses = pausesOf(f);
    assert.ok(pauses.some((p) => p.start > 29.5 && p.end < 31.5), JSON.stringify(pauses));
    // the listener is sent the piece's own stretch, not the whole video (a first build sent the whole video for every piece)
    const tmp3 = join(root, "piece.mp3"); writeFileSync(tmp3, soundOf(f, { from: 40, to: 70 }));
    const secs = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", tmp3]).toString());
    assert.ok(Math.abs(secs - 30) < 0.3, `a piece of 30 s, not ${secs}`);
    const windows = [];
    const models = { listen: async (file, w) => { windows.push(w); return { phrases: [{ text: "一句話", start: 2, end: 5, kind: "speech" }, { text: "drift", start: 999, end: 1000, kind: "speech" }], music: false, sounds: "" }; }, look: async () => { throw new Error("no look expected"); } };
    const keep = { frames: "x.jpg", frame_times: [1], shows: "a class", screen: [{ text: "hi", start: 1, end: 2 }], to_camera: true, people: 2, who: "women", before_after: false };
    const read = await readVideo(f, { models, framesDir: join(root, "frames"), key: "k", keep });
    assert.equal(windows.length, 3); assert.ok(windows.every((w) => w && w.to - w.from <= LISTEN_PIECE + LISTEN_OVERLAP));
    assert.ok(Math.abs(windows[0].to - (30.5 + LISTEN_OVERLAP)) < 0.3, JSON.stringify(windows));
    assert.ok(Math.abs(windows[1].from - 30.5) < 0.3, "each piece is heard past its cut, the next starts at the cut");
    assert.deepEqual(read.phrases.map((p) => p.text), ["一句話", "一句話", "一句話"], "a phrase timed outside its piece is dropped");
    assert.ok(read.phrases.every((p) => p.end <= 90 && p.start >= 0 && p.end > p.start), "nothing outside the video");
    assert.equal(read.phrases[0].start, 2); assert.ok(Math.abs(read.phrases[1].start - (windows[1].from + 2)) < 0.01, "each piece put back in place");
    assert.equal(read.listen_v, 4);
    const across = await readVideo(f, { framesDir: join(root, "frames"), key: "k2", keep, models: { look: async () => ({}), listen: async (file, w) => ({ phrases: w.from === 0 ? [{ text: "across the cut", start: 29, end: 33, kind: "speech" }] : w.from < 40 ? [{ text: "the cut", start: 0.2, end: 2.5, kind: "speech" }, { text: "next", start: 5, end: 7, kind: "speech" }] : [], music: true, sounds: "" }) } });
    assert.deepEqual(across.phrases.map((p) => [p.text, p.start, p.end]), [["across the cut", 29, 33], ["next", windows[1].from + 5, windows[1].from + 7]].map(([t, a, b]) => [t, Math.round(a * 100) / 100, Math.round(b * 100) / 100]), "a sentence across the cut is taken whole from the piece it starts in"); assert.equal(read.shows, "a class", "what was seen is kept, no second look");
    // a long video read before pieces is heard again; a short one is not; one too long to read is not
    writeLibrary(dir, { videos: [{ id: "a", file: "f", seconds: 95, read: { phrases: [] } }, { id: "b", file: "f", seconds: 30, read: { phrases: [] } }, { id: "c", file: "f", seconds: 95, read: { phrases: [], listen_v: 4 } }, { id: "d", file: "f", seconds: 2000, read: { phrases: [] } }] });
    assert.deepEqual(toRead(readLibrary(dir)).map((v) => v.id), ["a"]);
    assert.match(readiness({ file: "f", w: 720, h: 1280, seconds: 2000, read: {} }).why, /too long to be read/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("IV7 Stage C, finished as an advert: the title in the speaker's own words, the tag clear of faces and words, a year card redrawn, 1080 wide, the end card; the rules alone", async () => {
  const { titleProblems, placeLayout, coversFrom, withoutYear, cardWindow, lookTimes, boxesFrom, canvasOf, tagColour, linkLine } = await import("./finish-video.mjs");
  // the title: words said, in order, short, never a year
  assert.equal(titleProblems("每次訓練，都當最後一次", ["我每次訓練都當最後一次來訓練"]), null);
  assert.match(titleProblems("每次都當最後一次的訓練", ["我每次訓練都當最後一次來訓練"]), /not words the speaker says/);
  assert.match(titleProblems("一二三四五六七八九十一二三", ["一二三四五六七八九十一二三"]), /longer than 12/);
  assert.match(titleProblems("Train like 2026 is yours", ["train like 2026 is yours today"]), /year/);
  assert.equal(titleProblems("Every session counts", ["Honestly, every session counts here."]), null);
  // where things go: the opening looked at closely; a face at the top left sends the tag right; words on every place for the title leave it out
  assert.deepEqual(lookTimes(26).slice(0, 4), [0.3, 1.5, 3, 4.5]); assert.equal(lookTimes(26).length, 24);
  const { W, H } = canvasOf(720, 1280); assert.deepEqual([W, H], [1080, 1920]); assert.equal(canvasOf(720, 900).H, 1350);
  const face = { y0: 0.24, y1: 0.3, x0: 0.05, x1: 0.2 };
  const L = placeLayout({ boxes: [{ t: 1, faces: [face], text: [] }], W, H, area: "信義區", title: "每次訓練都當最後一次" });
  assert.ok(L.title && L.title.y0 < 0.2, "the title at the top, clear of the face below it");
  assert.ok(L.tag.x0 > 0.5 && L.tag.y0 < 0.3, `the tag top right: ${JSON.stringify(L.tag)}`);
  const busy = placeLayout({ boxes: [{ t: 1, faces: [], text: [{ words: "x", x0: 0, x1: 1, y0: 0.1, y1: 0.7 }] }], W, H, area: "Bishan", title: "Hello there" });
  assert.equal(busy.title, null); assert.match(busy.notes[0], /no title/);
  // a year on a card nobody says: redrawn without it; said, it is left alone; without its year a card that does not read → cannot
  assert.equal(withoutYear("2026年有什麼"), "有什麼"); assert.equal(withoutYear("Q4 (2026)"), null); assert.equal(withoutYear("新的目標"), null);
  const boxes = boxesFrom({ frames: [{ image: 2, faces: [], text: [{ words: "2026年有什麼", box: [500, 150, 560, 850], ink: "dark" }] }, { image: 3, faces: [], text: [{ words: "2026年有什麼", box: [505, 150, 560, 850], ink: "dark" }, { words: "2025", box: [100, 100, 150, 300], ink: "light" }] }] }, [1, 2, 3]);
  const cv = coversFrom(boxes, ["我們今年一起練"]);
  assert.deepEqual(cv.covers.map((c) => [c.to, c.from, c.until, c.ink]), [["有什麼", 2, 3, "dark"]]);
  assert.deepEqual(cv.cannot.map((c) => c.words), ["2025"]);
  assert.deepEqual(coversFrom(boxes, ["2026年有什麼新的目標"]).covers, [], "a year that is said is not a card to redraw (its sentence is cut out instead)");
  // the window: as long as the box looks as it does when read, at most 1.5 s either way
  const grey = (v) => Array(128).fill(v), series = [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9].map((t, i) => ({ t: 1 + t, g: grey(i >= 2 && i <= 7 ? 200 : 60) }));
  const win = cardWindow(series, { at: 1.5, from: 1.4, until: 1.6 }); assert.deepEqual([win.from, win.until], [1.2, 1.8]);
  assert.equal(tagColour({ brand_lock: { colors: { primary: { hex: "#211551" }, accent: { hex: "#D6001C" } } } }), "#D6001C");
  assert.equal(linkLine("zh"), "點進連結"); assert.equal(linkLine("en"), "Click the link below");

  // a real finished video: ffmpeg and Chrome, the models faked
  const { root, dir } = gym();
  try {
    writeFileSync(join(dir, "gym-profile.json"), JSON.stringify({ display_name: "Test Gym", locale: { meta_locale: "zh_TW", languages: ["zh_TW"] }, brand_lock: { colors: { accent: { hex: "#D6001C" } } } }));
    const igd = join(dir, IGV_DIR, "files"); mkdirSync(igd, { recursive: true });
    clip(join(igd, "ig-Fin.mp4"), { seconds: 8 });
    const offer = "六週精實體態計畫";
    writeLibrary(dir, { handle: "testgym", videos: [{ id: "ig-Fin", file: "files/ig-Fin.mp4", seconds: 8, w: 720, h: 1280, sound: true,
      read: { phrases: [said("每次訓練都當最後一次", 0.5, 3), said("快來參加", 4, 6)], screen: [{ text: "2026年有什麼", start: 2, end: 4 }] } }] });
    const looks = [], asks = [];
    const look = async (images, q, schema) => { looks.push(images.length); return { frames: images.map((_, i) => ({ image: i + 1, faces: [[240, 50, 300, 200]], text: i >= 1 && i <= 3 ? [{ words: "2026年有什麼", box: [500, 150, 560, 850], ink: "dark" }] : [] })) }; };
    const ask = async (prompt) => { asks.push(prompt); return { title: "每次訓練都當最後一次" }; };
    const r = await addInstagramBatch({ brandDir: dir, offer, locations: ["信義區", "BISHAN"], ask, look, rows: [], now: NOW, log: () => {} });
    assert.equal(r.ads, 2); assert.deepEqual(looks, [7], "one look at the frames (the opening closely, the rest half a second apart), shared by every area"); assert.equal(asks.length, 1, "one title call for a video not cut");
    const out = join(dir, "outputs", r.batch_id), batch = JSON.parse(readFileSync(join(out, "batch.json"), "utf8"));
    const [a1, a2] = batch.ads;
    assert.deepEqual([a1.video.finish.title, a1.video.finish.tag, a2.video.finish.tag], ["每次訓練都當最後一次", "信義區", "Bishan"]);
    assert.deepEqual(a1.video.finish.covers.map((c) => c.to), ["有什麼"]);
    assert.equal(a1.video.decide, undefined, "the year card is redrawn, so it is no longer for the owner to decide");
    const probe = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=width,height,codec_type", "-of", "json", join(out, a1.video_file)]).toString());
    const vs = probe.streams.find((x) => x.codec_type === "video");
    assert.deepEqual([vs.width, vs.height], [1080, 1920]); assert.ok(probe.streams.some((x) => x.codec_type === "audio"));
    assert.ok(Math.abs(Number(probe.format.duration) - 11.5) < 0.3, `8 s and the 3.5 s end card: ${probe.format.duration}`);
    assert.equal(a1.video.seconds, 11.5);
    // the tag is in the picture: the red of the gym's colour where the layout put it (top right, the face being top left)
    const px = execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-ss", "2", "-i", join(out, a1.video_file), "-frames:v", "1", "-vf", "crop=1080:1920:0:0,scale=108:192", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
    const red = (x, y) => { const i = (y * 108 + x) * 3; return px[i] > 170 && px[i + 1] < 70 && px[i + 2] < 80; };
    let right = 0, left = 0; for (let y = 25; y < 60; y++) for (let x = 0; x < 108; x++) if (red(x, y)) (x > 54 ? right++ : left++);
    assert.ok(right > 20 && right > left * 3, `the tag's red is top right (${right} vs ${left})`);
    // a second batch reuses the look and the title: no call
    chooseVideo(dir, { offer, id: "ig-Fin", choice: "in" });
    await addInstagramBatch({ brandDir: dir, offer, locations: ["信義區"], ask: async () => { throw new Error("no call expected"); }, look: async () => { throw new Error("no look expected"); }, rows: [], now: NOW, log: () => {} });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
