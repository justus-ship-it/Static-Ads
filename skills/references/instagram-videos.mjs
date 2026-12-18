/**
 * instagram-videos.mjs — a gym's own Instagram videos, read so they can run as ads for an offer the owner names
 * (2026-12-18, the owner after F45 Xinyi's 43 Instagram videos were made into ads by hand: "the video should be
 * tied to the offer that is given to the agent").
 *
 *   node --env-file=.env skills/references/instagram-videos.mjs --brand-dir brands/{gym} [--handle x] [--posts 100]   read and download
 *   node --env-file=.env skills/references/instagram-videos.mjs --brand-dir brands/{gym} --listen [--max 40]            listen and look
 *   node skills/references/instagram-videos.mjs --brand-dir brands/{gym} --fit "六週精實體態計畫"                       which fit an offer (no call)
 *
 * Stage A of the plan (plans/2026-12-18-instagram-videos-by-offer.md, approved 2026-12-18):
 *   1. Read: the latest posts through Business Discovery (read-instagram.mjs's own route), every video post and every
 *      video of a carousel, with its caption, date and likes; each downloaded. A post Business Discovery gives no
 *      download for (licensed music) is asked for once more as the gym's own media (a read of the media id: free,
 *      and it recovers some), else it is listed for the owner to drop the file in. Read-only on Meta; no model call.
 *   2. Listen and look: the sound heard (every phrase said, with its times; music or not) and up to 24 frames read
 *      (what is written on screen in each, what the video shows, before-and-after). Two small calls a video (about
 *      US$0.01), automatic: a read listens to every new video at its end, and a file the owner drops is listened to
 *      at once (his word, 2026-12-18: no approval needed for this).
 *   3. Fit, by rule, for the offer the owner gives: names this offer → in; names another programme, another length
 *      or the other sex → out, with why; names none → general (in). The owner moves any with one click (kept per offer).
 *   4. Flags, by rule, each with the second it happens: a year, a season or holiday, a price, a free trial,
 *      before-and-after, a weight number, the whole country. Never cut by rule: the owner decides.
 * Everything lives in brands/{gym}/instagram-videos/ (gitignored with the rest of brands/). A re-read adds what is new
 * and keeps every file, reading and decision already made.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, rmSync, readdirSync, statSync, copyFileSync } from "fs";
import { createHash } from "crypto";
import { join, resolve, basename, dirname } from "path";
import { execFileSync, spawnSync } from "child_process";
import { parseArgs } from "util";
import { fileURLToPath } from "url";
import { cleanHandle, discoveryAccount, discoverPosts, DEFAULT_POSTS, MAX_POSTS } from "./read-instagram.mjs";
import { probeMedia } from "./footage-editor.mjs";
import { videoContainer } from "./footage-video.mjs";
import { ALWAYS_NEVER, PRICE_RE, WEIGHT_RE, SEASON_WORDS, seasonsIn, yearsIn } from "./draft-copy.mjs";
import { cached, sameFootage, stillIn, distance, FP } from "./video-match.mjs";
import { allRows, readHistory, PICTURES_DIR } from "./meta-results.mjs";
import { medianCpl, isActive } from "./what-wins.mjs";
import { lookBoxes, coversFrom, finishVideo, titleProblems, buildTitlePrompt, TITLE_SCHEMA, tagColour, FINISH_V, USD_PER_FINISH } from "./finish-video.mjs";
import { gymLanguage } from "./draft-copy.mjs";
import { titleCase } from "./client-config.mjs";

export const IGV_DIR = "instagram-videos";
export const IGV_FILE = "videos.json";
export const USD_PER_VIDEO = 0.01;                       // two small calls a video: said before a run, as an estimate
export const MAX_LISTEN = 200;                           // videos listened to in one run
export const LOOK_FRAMES = 24;                           // frames read for what is written on screen
export const MAX_VIDEO_BYTES = 600 * 1024 * 1024;
export const MAX_READ_SECONDS = 900;                    // longer (a live, a class filmed whole) is not read: too long to be an ad, and its sound too large for one call
const TOO_LONG = "longer than 15 minutes (a live or a class filmed whole): not read, too long to make an ad from";
const VIDEO_FIELDS = "id,media_type,media_product_type,media_url,thumbnail_url,permalink,timestamp,caption,like_count,comments_count,children{id,media_type,media_url,thumbnail_url}";

const dirOf = (gymDir) => join(resolve(gymDir), IGV_DIR);
const today = () => new Date().toISOString().slice(0, 10);
const readJson = (p) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } };
const writeWhole = (p, s) => { const t = `${p}.tmp-${process.pid}`; writeFileSync(t, s); renameSync(t, p); };
const norm = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

/** The gym's Instagram videos on file: { handle, account, read_at, videos[] } (an empty one when never read). */
export function readLibrary(gymDir) {
  const j = readJson(join(dirOf(gymDir), IGV_FILE));
  return j && Array.isArray(j.videos) ? j : { schema: 1, handle: null, account: null, read_at: null, videos: [], choices: {} };
}
export function writeLibrary(gymDir, lib) {
  mkdirSync(dirOf(gymDir), { recursive: true });
  writeWhole(join(dirOf(gymDir), IGV_FILE), JSON.stringify({ schema: 1, choices: {}, ...lib }, null, 2) + "\n");
}

// ── 1. read ──────────────────────────────────────────────────────────────────
const codeOf = (permalink) => String(permalink || "").match(/\/(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/)?.[1] || null;
/** Every video in a list of posts: a video post, and each video of a carousel. Photos are left out (read-instagram.mjs reads them). */
export function videosOf(posts) {
  const out = [];
  for (const m of posts || []) {
    const kids = m.media_type === "VIDEO" ? [m] : m.media_type === "CAROUSEL_ALBUM" ? (m.children?.data || []).filter((c) => c.media_type === "VIDEO") : [];
    const all = m.media_type === "CAROUSEL_ALBUM" ? (m.children?.data || []) : [m];
    const code = codeOf(m.permalink) || m.id;
    kids.forEach((k, j) => out.push({
      id: `ig-${code}${kids.length > 1 ? `-${j + 1}` : ""}`.replace(/[^A-Za-z0-9_-]/g, ""), code, media_id: k.id, post_id: m.id, post: m.permalink || null,
      taken: m.timestamp || null, caption: m.caption || "", likes: m.like_count ?? null, comments: m.comments_count ?? null, product: m.media_product_type || null,
      in_post: all.indexOf(k) + 1, of: all.length, url: k.media_url || null, thumb_url: k.thumbnail_url || m.thumbnail_url || null,
    }));
  }
  return out;
}

const NO_FILE = "Instagram gives no download for this post (it most likely carries licensed music): drop the video file here";
async function fetchTo(url, file, fetchImpl, max = MAX_VIDEO_BYTES) {
  const r = await fetchImpl(url, { redirect: "follow" });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > max) throw new Error(`over ${Math.round(max / 1048576)} MB`);
  writeFileSync(file, buf);
  return buf;
}
/** What a video file is: seconds, size, sound (the editor's own probe). */
export function factsOf(file) { const f = probeMedia(file); return { seconds: f.seconds, w: f.video?.w ?? null, h: f.video?.h ?? null, sound: f.sound, bytes: statSync(file).size }; }

/**
 * Read @handle's latest `posts` posts and keep every video: new ones added, ones on file updated (caption, likes)
 * with their file, reading and decisions kept. `client` and `fetchImpl` are injectable.
 */
export async function readInstagramVideos({ gymDir, handle, posts = DEFAULT_POSTS, client = null, fetchImpl = fetch, log = console.log, now = new Date() } = {}) {
  const h = cleanHandle(handle);
  if (!h) throw new Error(`"${handle}" is not an Instagram handle`);
  const n = Math.max(1, Math.min(MAX_POSTS, posts | 0 || DEFAULT_POSTS));
  let c = client;
  if (!c) { const { metaConfig, graphClient } = await import("./meta-api.mjs"); c = graphClient(metaConfig({ gym: basename(resolve(gymDir)) })); }
  const asker = await discoveryAccount(c);
  log(`Reading @${h}'s latest ${n} posts for videos, through @${asker.username}`);
  const { account, posts: list, calls } = await discoverPosts(c, asker, h, { posts: n, fields: VIDEO_FIELDS });
  const found = videosOf(list);
  log(`  ${list.length} posts: ${found.length} video${found.length === 1 ? "" : "s"}`);
  const dir = dirOf(gymDir);
  mkdirSync(join(dir, "files"), { recursive: true }); mkdirSync(join(dir, "thumbs"), { recursive: true });
  const lib = readLibrary(gymDir);
  if (lib.handle && lib.handle !== h) log(`  (the videos on file were read from @${lib.handle}; @${h}'s are added beside them)`);
  const byId = new Map(lib.videos.map((v) => [v.id, v]));
  let added = 0, fetched = 0, owned = 0, missing = 0, metaCalls = calls;
  for (const f of found) {
    const was = byId.get(f.id);
    const v = was ? Object.assign(was, { caption: f.caption, likes: f.likes, comments: f.comments, post: f.post, taken: f.taken, product: f.product, media_id: f.media_id, handle: was.handle || h })
                  : { ...f, handle: h, url: undefined, thumb_url: undefined, found: now.toISOString(), file: null, thumb: null };
    if (!was) { lib.videos.push(v); byId.set(v.id, v); added++; }
    const file = join(dir, "files", `${v.id}.mp4`);
    if (!v.file || !existsSync(join(dir, v.file))) {
      let url = f.url, how = "discovery";
      if (!url) { // the gym's own media: some posts Business Discovery gives no download for come back this way
        try { const m = await c.get(f.media_id, { fields: "media_url" }); metaCalls++; if (m?.media_url) { url = m.media_url; how = "owned"; } } catch { metaCalls++; }
      }
      if (url) {
        try { const buf = await fetchTo(url, file, fetchImpl); if (videoContainer(buf) !== "mp4") throw new Error("not an MP4"); Object.assign(v, { file: `files/${v.id}.mp4`, from: how, ...factsOf(file) }); delete v.no_file; fetched++; if (how === "owned") owned++; }
        catch (e) { rmSync(file, { force: true }); v.no_file = `the download failed (${String(e.message).slice(0, 80)}): read again, or drop the video file here`; missing++; }
      } else { v.no_file = NO_FILE; missing++; }
    }
    if (!v.thumb && f.thumb_url) {
      try { await fetchTo(f.thumb_url, join(dir, "thumbs", `${v.id}.jpg`), fetchImpl, 20 * 1024 * 1024); v.thumb = `thumbs/${v.id}.jpg`; } catch {}
    }
    if (!v.thumb && v.file) posterOf(dir, v);
  }
  lib.videos.sort((a, b) => String(b.taken).localeCompare(String(a.taken)) || a.in_post - b.in_post);
  Object.assign(lib, { handle: lib.handle || h, account: account || lib.account, read_at: now.toISOString(), asked_via: asker.username, posts_read: list.length, meta_calls: metaCalls });
  writeLibrary(gymDir, lib);
  log(`Done: ${found.length} videos (${added} new), ${fetched} downloaded${owned ? ` (${owned} as the gym's own media)` : ""}, ${missing} with no download — ${lib.videos.filter((v) => v.no_file).length} on file waiting for their file; ${metaCalls} Meta call${metaCalls === 1 ? "" : "s"}, no model call.`);
  return { lib, added, fetched, owned, missing, calls: metaCalls };
}

function posterOf(dir, v) {
  const out = join(dir, "thumbs", `${v.id}.jpg`);
  try { execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-ss", String(Math.min(1, (v.seconds || 2) / 2)), "-i", join(dir, v.file), "-frames:v", "1", "-vf", "scale=360:-2", "-q:v", "4", out]); v.thumb = `thumbs/${v.id}.jpg`; } catch {}
}

/**
 * The owner's file for a video Instagram gave no download for (or one he would rather use: the gym's original).
 * An MP4 is kept as it is; a MOV is re-wrapped as an MP4 with nothing re-encoded. A reading made of an earlier file
 * is dropped (it would be of another file).
 */
export function dropVideoFile(gymDir, id, bytes, { name = "" } = {}) {
  const lib = readLibrary(gymDir), v = lib.videos.find((x) => x.id === id);
  if (!v) throw new Error("no such Instagram video on file");
  const kind = videoContainer(bytes);
  if (!kind) throw new Error("a video here is an MP4 or a MOV file: this file is neither");
  if (bytes.length > MAX_VIDEO_BYTES) throw new Error(`the file is over ${Math.round(MAX_VIDEO_BYTES / 1048576)} MB`);
  const dir = dirOf(gymDir), out = join(dir, "files", `${id}.mp4`), src = join(dir, "files", `${id}.drop.${kind}`), next = join(dir, "files", `${id}.next.mp4`);
  mkdirSync(join(dir, "files"), { recursive: true });
  writeFileSync(src, bytes);
  try {
    if (kind === "mov") {
      try { execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", src, "-map", "0:v:0", "-map", "0:a:0?", "-c", "copy", "-tag:v:0", "hvc1", "-movflags", "+faststart", next], { stdio: ["ignore", "ignore", "pipe"] }); }
      catch { try { execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", src, "-map", "0:v:0", "-map", "0:a:0?", "-c", "copy", "-movflags", "+faststart", next], { stdio: ["ignore", "ignore", "pipe"] }); } catch { throw new Error("this MOV cannot be kept as an MP4 without re-encoding it: export it as an MP4 (H.264) and drop that file"); } }
    } else renameSync(src, next);
    const facts = factsOf(next);
    if (!facts.w) throw new Error("the file has no picture");
    if (existsSync(out)) { mkdirSync(join(dir, "_replaced"), { recursive: true }); renameSync(out, join(dir, "_replaced", `${id}-${Date.now()}.mp4`)); }
    renameSync(next, out);
    Object.assign(v, { file: `files/${id}.mp4`, from: "owner", dropped_as: String(name).slice(0, 160) || null, ...facts });
    delete v.no_file; delete v.read; delete v.flags; delete v.skip; delete v.read_error;
    if (!v.thumb) posterOf(dir, v);
    writeLibrary(gymDir, lib);
    return v;
  } finally { rmSync(src, { force: true }); rmSync(next, { force: true }); }
}

// ── 2. listen and look ───────────────────────────────────────────────────────
export const LISTEN_Q = "This is the sound of a short video a gym posted on Instagram. List EVERY spoken phrase in order, each a few words to one sentence long, with the second it starts and the second it ends (decimals), and its kind: speech (someone talking: to the camera, a voice-over, an interview) or lyrics (sung words of a song). Write the words exactly as spoken, in the language spoken, numbers as heard; do not tidy or translate. Say whether there is music, and in a few words what other sounds there are.";
const LISTEN_SCHEMA = { type: "OBJECT", properties: { phrases: { type: "ARRAY", items: { type: "OBJECT", properties: { text: { type: "STRING" }, start: { type: "NUMBER" }, end: { type: "NUMBER" }, kind: { type: "STRING", enum: ["speech", "lyrics"] } }, required: ["text", "start", "end", "kind"] } }, music: { type: "BOOLEAN" }, sounds: { type: "STRING" } }, required: ["phrases", "music", "sounds"] };
export const LOOK_Q = (n) => `This sheet holds ${n} frames of one short video a gym posted on Instagram, in order, four to a row: frame 1 is the top left, frames 1 to 4 are the first row, 5 to 8 the second, and so on. Do not name or guess who anybody is. For EVERY frame that has words written on it (a title, a caption or subtitle, a sticker, a sign held up), list the frame's number and the words exactly as written, in their language; leave out the frame numbers and words on clothes, equipment or the walls of the gym. shows: in ten words or fewer, what the video shows. to_camera: someone faces the camera and talks to it for much of the video. people: how many people are clearly in it at most. who: women, men, both, or nobody. before_after: the video shows a body before and after (side by side, or one then the other) — true only if clearly so.`;
const LOOK_SCHEMA = { type: "OBJECT", properties: { text: { type: "ARRAY", items: { type: "OBJECT", properties: { frame: { type: "INTEGER" }, words: { type: "STRING" } }, required: ["frame", "words"] } }, shows: { type: "STRING" }, to_camera: { type: "BOOLEAN" }, people: { type: "INTEGER" }, who: { type: "STRING", enum: ["women", "men", "both", "nobody"] }, before_after: { type: "BOOLEAN" } }, required: ["text", "shows", "to_camera", "people", "who", "before_after"] };

/** The times of the frames read: up to LOOK_FRAMES, one every 1.5 s, spread over the whole video. */
export function frameTimes(seconds, max = LOOK_FRAMES) {
  const s = Math.max(0.5, Number(seconds) || 0), n = Math.max(1, Math.min(max, Math.ceil(s / 1.5)));
  return Array.from({ length: n }, (_, i) => Math.round(((i + 0.5) * s / n) * 100) / 100);
}

/** The real calls (the tests pass their own). */
export async function videoModels() {
  const [{ callVision, CHECK_MODEL }, { whenGeminiFree }, { loadGeminiKey }] = await Promise.all([import("./check-visual.mjs"), import("./gemini-busy.mjs"), import("./generate_ads_gemini.mjs")]);
  return {
    async listen(file, { from = null, to = null } = {}) {
      // Compressed (32 kbit/s mono): a 15-minute video is about 3.6 MB, well inside one call's limit; a WAV of it would not be.
      // A piece of a long video: only its own stretch is sent (-ss / -t before the input).
      const wav = soundOf(file, { from, to });
      const out = await whenGeminiFree(async () => {
        const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${CHECK_MODEL}:generateContent`, { method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": loadGeminiKey() }, signal: AbortSignal.timeout(180000),
          body: JSON.stringify({ contents: [{ parts: [{ text: LISTEN_Q }, { inline_data: { mime_type: "audio/mp3", data: wav.toString("base64") } }] }], generationConfig: { temperature: 0, responseMimeType: "application/json", responseSchema: LISTEN_SCHEMA } }) });
        if (!res.ok) throw new Error(`the video could not be listened to (${res.status}): ${(await res.text()).slice(0, 300)}`);
        return res.json();
      }, { label: "listening to a video" });
      return JSON.parse(out.candidates?.[0]?.content?.parts?.find((p) => p.text)?.text || "{}");
    },
    look: (sheet, n) => callVision(sheet, LOOK_Q(n), LOOK_SCHEMA),
  };
}

/** A sheet of the frames at `times`, in order, 4 across (one image for one call; this ffmpeg has no text filter, so the order is said in the question). */
export function frameSheet(file, times, out) {
  const dir = `${out}.parts`; mkdirSync(dir, { recursive: true });
  try {
    times.forEach((t, i) => execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-ss", String(t), "-i", file, "-frames:v", "1",
      "-vf", `scale=270:480:force_original_aspect_ratio=decrease,pad=270:480:(ow-iw)/2:(oh-ih)/2`, "-q:v", "4", join(dir, `${String(i + 1).padStart(2, "0")}.jpg`)]));
    const cols = 4, rows = Math.ceil(times.length / cols);
    execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-framerate", "1", "-i", join(dir, "%02d.jpg"), "-vf", `tile=${cols}x${rows}:padding=4:color=white`, "-frames:v", "1", "-q:v", "3", out]);
    return out;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** One video listened to and looked at: phrases with times, music, what is written on screen and when, what it shows. */
/** The sound sent to the listener: 32 kbit/s mono MP3 of the whole video, or of one piece (-ss / -t before the input). */
export const soundOf = (file, { from = null, to = null } = {}) => execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", ...(from != null ? ["-ss", String(from), "-t", String(to - from)] : []), "-i", file, "-vn", "-ac", "1", "-ar", "16000", "-b:a", "32k", "-f", "mp3", "pipe:1"], { maxBuffer: 512 * 1024 * 1024 });
export const LISTEN_PIECE = 40, LISTEN_OVERLAP = 4, LISTEN_V = 4;   // seconds a piece of a long video is heard in · the listening's version (a long video read before pieces is heard again)
/**
 * The pauses in a video's sound: ffmpeg silencedetect at -32 dB, and where music keeps it from ever going that quiet,
 * at -26 and -20 dB as well (0.25 s or more). [{ start, end, db }], the deepest first where two overlap.
 */
export function pausesOf(file) {
  const out = [];
  for (const db of [-32, -26, -20]) {
    const r = spawnSync("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-vn", "-af", `silencedetect=noise=${db}dB:d=0.25`, "-f", "null", "-"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    let open = null;
    for (const m of (r.stderr || "").matchAll(/silence_(start|end): (-?[\d.]+)/g)) {
      if (m[1] === "start") open = Number(m[2]);
      else if (open != null) { const p = { start: Math.max(0, open), end: Number(m[2]), db }; if (!out.some((q) => q.start < p.end && p.start < q.end)) out.push(p); open = null; }
    }
  }
  return out.sort((a, b) => a.start - b.start);
}
/**
 * Pieces of about `max` seconds, each ended in the middle of a pause before it would run over (never under half of
 * `max`): the deepest pause there, the latest of those; with none, at `max`.
 */
export function piecesFor(seconds, pauses = [], max = LISTEN_PIECE) {
  const out = []; let at = 0;
  while (seconds - at > max) {
    const near = pauses.map((p) => ({ mid: (p.start + p.end) / 2, db: p.db ?? -32 })).filter((p) => p.mid > at + max / 2 && p.mid <= at + max);
    const deepest = near.length ? Math.min(...near.map((p) => p.db)) : null, pick = near.filter((p) => p.db === deepest).pop();
    const cut = Math.round((pick ? pick.mid : at + max) * 100) / 100;
    out.push([at, cut]); at = cut;
  }
  out.push([at, Math.round(seconds * 100) / 100]);
  return out;
}
export async function readVideo(file, { models, framesDir, key, keep = null }) {
  const facts = probeMedia(file), read = { phrases: [], music: false, sounds: "", screen: [], read_on: today() };
  if (facts.sound) {
    // A long video is listened to in pieces (2026-12-18: on a 110-second interview the times drifted, phrases "starting"
    // after the video ended): pieces of about LISTEN_PIECE seconds, split at a pause, each heard alone and put back in place.
    const pieces = (facts.seconds || 0) > LISTEN_PIECE ? piecesFor(facts.seconds, pausesOf(file)) : [[0, facts.seconds || 0]];
    // Each piece but the last is heard LISTEN_OVERLAP seconds past its end, so a sentence across the cut (music that never
    // goes quiet leaves no pause to cut at) is heard whole where it starts; the next piece's start of it is then dropped.
    let last = 0;
    for (const [k, [from, to]] of pieces.entries()) {
      const end = k < pieces.length - 1 ? Math.round(Math.min(facts.seconds, to + LISTEN_OVERLAP) * 100) / 100 : to;
      const heard = pieces.length > 1 ? await models.listen(file, { from, to: end }) : await models.listen(file), off = pieces.length > 1 ? from : 0;
      const got = (heard.phrases || []).filter((p) => norm(p.text) && Number.isFinite(p.start) && Number.isFinite(p.end))
        .map((p) => ({ text: norm(p.text), start: Math.round(Math.min(end, Math.max(from, off + p.start)) * 100) / 100, end: Math.round(Math.min(end, Math.max(from, off + p.end)) * 100) / 100, kind: p.kind === "lyrics" ? "lyrics" : "speech" }))
        .filter((p) => p.end > p.start && (k === pieces.length - 1 || p.start < to) && (k === 0 || p.end - Math.max(p.start, last) > (p.end - p.start) / 2));   // a later piece's phrase is kept when most of it is new
      read.phrases.push(...got); if (got.length) last = Math.max(last, ...got.map((p) => p.end));
      read.music ||= heard.music === true; if (!read.sounds) read.sounds = norm(heard.sounds).slice(0, 200);
    }
    read.phrases.sort((a, b) => a.start - b.start);
    read.listen_v = LISTEN_V; if (pieces.length > 1) read.pieces = pieces;
  }
  // Heard again only (a long video read before it was heard in pieces): what was seen is kept, no second look.
  if (keep && keep.frames) { for (const k of ["screen", "frames", "frame_times", "shows", "to_camera", "people", "who", "before_after"]) if (keep[k] !== undefined) read[k] = keep[k]; }
  else if (facts.video) {
    mkdirSync(framesDir, { recursive: true });
    const times = frameTimes(facts.seconds), sheet = frameSheet(file, times, join(framesDir, `${key}.jpg`));
    const l = await models.look(sheet, times.length);
    const gap = times.length > 1 ? times[1] - times[0] : facts.seconds;
    read.screen = (l.text || []).filter((x) => Number.isInteger(x.frame) && x.frame >= 1 && x.frame <= times.length && norm(x.words)).map((x) => ({ text: norm(x.words), start: Math.max(0, Math.round((times[x.frame - 1] - gap / 2) * 100) / 100), end: Math.min(facts.seconds, Math.round((times[x.frame - 1] + gap / 2) * 100) / 100), frame: x.frame }));
    Object.assign(read, { frames: basename(sheet), frame_times: times, shows: norm(l.shows).slice(0, 140), to_camera: l.to_camera === true, people: Number.isInteger(l.people) ? l.people : null, who: l.who || null, before_after: l.before_after === true });
  }
  return read;
}

/** The videos a listening run reads: a file, no reading, not skipped as too long. */
export const relisten = (v) => !!(v.read && (v.seconds || 0) > LISTEN_PIECE && (v.read.listen_v || 1) < LISTEN_V);
export const toRead = (lib) => lib.videos.filter((v) => v.file && (!v.read || relisten(v)) && !v.skip && !((v.seconds || 0) > MAX_READ_SECONDS));
/** Every video with a file and no reading yet: saved after each, so a Stop keeps what is read. */
export async function listenVideos({ gymDir, models = null, max = MAX_LISTEN, ids = null, log = console.log }) {
  const m = models || (await videoModels()), dir = dirOf(gymDir);
  const lib0 = readLibrary(gymDir), long = lib0.videos.filter((v) => v.file && !v.read && !v.skip && (v.seconds || 0) > MAX_READ_SECONDS);
  if (long.length) { for (const v of long) { v.skip = TOO_LONG; delete v.read_error; } writeLibrary(gymDir, lib0); log(`${long.length} video${long.length === 1 ? "" : "s"} longer than 15 minutes left unread`); }
  const todo = toRead(lib0).filter((v) => !ids || ids.includes(v.id)).slice(0, max);
  log(`${todo.length} video${todo.length === 1 ? "" : "s"} to listen to and look at (about US$${(todo.length * USD_PER_VIDEO).toFixed(2)})`);
  let done = 0;
  for (const t of todo) {
    log(`reading ${t.id} …`);
    let read = null, error = null;
    try { read = await readVideo(join(dir, t.file), { models: m, framesDir: join(dir, "frames"), key: t.id, keep: relisten(t) ? t.read : null }); }
    catch (e) { error = String(e.message).slice(0, 300); }
    const lib = readLibrary(gymDir), v = lib.videos.find((x) => x.id === t.id);
    if (v) { if (read) { v.read = read; delete v.read_error; done++; } else v.read_error = error; }
    writeLibrary(gymDir, lib);
    log(read ? `  ${read.phrases.length} phrase(s)${read.music ? " · music" : ""}${read.screen.length ? ` · ${read.screen.length} frame(s) with words` : ""}${read.shows ? ` · ${read.shows}` : ""}` : `  could not be read: ${error}`);
  }
  log(`Done: ${done} read${todo.length - done ? `, ${todo.length - done} could not be read` : ""}.`);
  return { read: done, failed: todo.length - done };
}

// ── 3. the offer, by rule ────────────────────────────────────────────────────
const CN = { 一: "1", 二: "2", 兩: "2", 三: "3", 四: "4", 五: "5", 六: "6", 七: "7", 八: "8", 九: "9", 十: "10" };
/** Text as it is compared: no spaces or punctuation, lower case, one form of the words that come two ways (計劃/計畫, 周/週, 星期/週), small numbers as digits. */
export function squash(s) {
  return String(s ?? "").toLowerCase().replace(/計劃/g, "計畫").replace(/星期/g, "週").replace(/周/g, "週").replace(/臺/g, "台")
    .replace(/([一二兩三四五六七八九]|十)(?=[週天日個月])/g, (d) => CN[d] || d)
    .replace(/\b(one|two|three|four|five|six|seven|eight|nine|ten|twelve)\b/g, (w) => ({ one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", ten: "10", twelve: "12" })[w])
    .replace(/[\s\p{P}\p{S}]+/gu, "");
}
/** The length a text names, as "6w" / "40d" / "3m", or null. */
export function durationIn(text) {
  const s = squash(text), out = new Set();
  for (const m of s.matchAll(/(\d{1,3})(週|天|日|個月|weeks?|days?|months?)/g)) out.add(`${m[1]}${/週|week/.test(m[2]) ? "w" : /月|month/.test(m[2]) ? "m" : "d"}`);
  return [...out];
}
const MEN = /男性|男生|男士|男人|型男|爸爸|\bmen\b|\bmens\b|\bguys\b|\bdads?\b/i, WOMEN = /女性|女生|女士|女人|媽媽|姐妹|\bwomen\b|\bwomens\b|\bladies\b|\bmums?\b|\bmoms?\b/i;
const sexOf = (text) => { const m = MEN.test(text), w = WOMEN.test(text); return m && !w ? "men" : w && !m ? "women" : null; };
/** A programme a text names, by its shape: a length, a few words, then 計畫 / 挑戰 / 課程 / challenge / programme. */
const PROGRAMME_ZH = /((?:\d{1,3}|[一二兩三四五六七八九十])\s?(?:週|周|星期|天|日|個月)[^\s，。！？,.!?、]{0,14}?(?:計畫|計劃|挑戰|課程|營))/g;
const PROGRAMME_EN = /\b((?:\d{1,3}|one|two|three|four|five|six|eight|ten|twelve)[- ](?:weeks?|days?)(?:\s+[A-Za-z&'-]+){0,5}\s+(?:challenge|program(?:me)?|bootcamp|transformation|reset|kickstart))\b/gi;
export function programmesIn(text) { const t = String(text || ""); return [...new Set([...t.matchAll(PROGRAMME_ZH), ...t.matchAll(PROGRAMME_EN)].map((m) => norm(m[1])))]; }

/** The offers this gym has used: its wordings and every batch's offer (the names a video may call "another offer"). */
export function knownOffers(gymDir) {
  const out = new Set();
  for (const w of readJson(join(gymDir, "ad-wordings.json"))?.wordings || []) if (w.text && !w.deleted) out.add(norm(w.text));
  const bd = join(gymDir, "batches");
  if (existsSync(bd)) for (const b of readdirSync(bd)) { const o = readJson(join(bd, b, "brief.json"))?.offer; if (o) out.add(norm(o)); }
  return [...out];
}
const allText = (v) => [...(v.read?.phrases || []).filter((p) => p.kind !== "lyrics"), ...(v.read?.screen || [])].map((x) => x.text).join(" ");

/**
 * Does this video fit `offer`? By rule, from what it says and shows (the caption counts only as a hint: it is not in the ad).
 * { fit: this | general | other, why, named[] }.
 */
export function fitFor(v, { offer, audience = "", offers = [] } = {}) {
  if (!v.read) return { fit: "unread", why: "not listened to yet", named: [] };
  const text = allText(v), s = squash(text), want = squash(offer), wantName = squash(String(offer || "").replace(/^\s*(?:\d+|[一二兩三四五六七八九十]+)\s?(?:週|周|星期|天|日|個月|-?weeks?|-?days?)\s*/i, ""));
  const named = [...new Set([...offers.filter((o) => squash(o) && s.includes(squash(o))), ...programmesIn(text)])];
  if (want && s.includes(want)) return { fit: "this", why: "names this offer", named };
  if (wantName.length >= 3 && s.includes(wantName)) return { fit: "this", why: "names this offer's programme", named };
  const others = named.filter((o) => { const q = squash(o); return q && q !== want && !want.includes(q) && !q.includes(wantName); });
  if (others.length) return { fit: "other", why: `names another offer: ${others.slice(0, 2).join(", ")}`, named };
  const mine = durationIn(offer), theirs = durationIn(text);
  if (mine.length && theirs.length && !theirs.some((d) => mine.includes(d))) return { fit: "other", why: `names another length (${theirs.join(", ").replace(/w/g, " weeks").replace(/d\b/g, " days")})`, named };
  const sexA = sexOf(`${audience} ${offer}`), sexV = sexOf(text);
  if (sexA && sexV && sexA !== sexV) return { fit: "other", why: `speaks to ${sexV}, the offer is for ${sexA}`, named };
  const hint = named.length ? "" : programmesIn(v.caption).length ? ` (the post's caption names ${programmesIn(v.caption)[0]})` : "";
  return { fit: "general", why: `names no offer${hint}`, named };
}

/** The owner's moves for one offer: { id: "in" | "out" } (one click each, kept per offer). */
export const offerKey = (offer) => squash(offer);
export function chooseVideo(gymDir, { offer, id, choice }) {
  if (!norm(offer)) throw new Error("say which offer");
  if (!["in", "out", null].includes(choice)) throw new Error("a video is in or out (or back to what the agent said)");
  const lib = readLibrary(gymDir);
  if (!lib.videos.some((v) => v.id === id)) throw new Error("no such Instagram video on file");
  const k = offerKey(offer), c = (lib.choices ||= {})[k] ||= { offer: norm(offer), videos: {} };
  if (choice) c.videos[id] = choice; else delete c.videos[id];
  writeLibrary(gymDir, lib);
  return c;
}
// ── used before (2026-12-18, the owner: "have we used any of these videos before in previous ad sets/ads for this gym?") ──
/**
 * Every place a video of the gym's Instagram has already been used, found three ways, all free (no model call), and kept
 * on each video as `uses` (`findUses`, run at the end of a read or a listening run):
 *   1. this app's batches — exact by `video.instagram` for an ad added from here; else by content: the ad's video and the
 *      Instagram video share footage (video-match.mjs: a cut, a re-encode, an end card or a tag added still match); a post
 *      with no download is matched by Instagram's own cover picture against the ad's frames;
 *   2. the ad account's ads made from the Instagram post itself in Ads Manager (Meta records the post on the creative);
 *   3. the account's other video ads: their poster picture (pulled with the account) against the Instagram video's frames.
 * A use: { how: "batch" | "content" | "post" | "poster", batch?, folder?, ad_id?, offer?, seconds? }.
 */
export function findUses(gymDir, { log = () => {} } = {}) {
  const dir = dirOf(gymDir), lib = readLibrary(gymDir), cache = cached(join(dir, "fingerprints.json"));
  const ig = lib.videos.map((v) => ({ v, fp: v.file ? cache.get(join(dir, v.file)) : null, thumb: !v.file && v.thumb ? cache.get(join(dir, v.thumb), true) : null }));
  const uses = new Map(lib.videos.map((v) => [v.id, []]));
  const add = (id, u) => { const l = uses.get(id); if (l && !l.some((x) => x.how === u.how && x.batch === u.batch && x.folder === u.folder && x.ad_id === u.ad_id)) l.push(u); };
  // 1. this app's batches
  const od = join(gymDir, "outputs");
  let adVideos = 0;
  if (existsSync(od)) for (const b of readdirSync(od)) {
    if (b.startsWith("_")) continue;
    const bj = readJson(join(od, b, "batch.json")); if (!bj) continue;
    for (const a of bj.ads || []) {
      if (!a.video_file) continue;
      const offer = a.words?.offer || a.offer || bj.offer || null, base = { batch: b, folder: a.folder, offer };
      if (a.video?.instagram) { add(a.video.instagram, { how: "batch", ...base }); continue; }
      const fp = cache.get(join(od, b, a.video_file)); if (!fp) continue; adVideos++;
      for (const x of ig) {
        if (x.fp) { const m = sameFootage(fp, x.fp); if (m.same) add(x.v.id, { how: "content", ...base, seconds: m.seconds }); }
        else if (x.thumb && stillIn(x.thumb, fp).same) add(x.v.id, { how: "content", ...base, cover: true });
      }
    }
  }
  // 2 and 3: the ad account (the app's own ads are counted above, by their batches)
  const h = readHistory(gymDir), ours = new Set(allRows(gymDir).filter((r) => r.source === "app").map((r) => r.ad_id));
  let posters = 0;
  for (const a of h?.ads || []) {
    if (ours.has(a.id) || a.origin === "export") continue;
    if (a.ig_media) for (const x of ig) if (a.ig_media === x.v.media_id || a.ig_media === x.v.post_id) add(x.v.id, { how: "post", ad_id: a.id });
    if (a.media !== "video" || !a.poster) continue;
    const pic = ["jpg", "png", "webp"].map((e) => join(gymDir, PICTURES_DIR, `${a.poster}.${e}`)).find(existsSync); if (!pic) continue;
    const still = cache.get(pic, true); if (!still) continue; posters++;
    for (const x of ig) {
      if (x.fp ? stillIn(still, x.fp).same : x.thumb && distance(still, x.thumb) <= FP.still) add(x.v.id, { how: "poster", ad_id: a.id });
    }
  }
  cache.save();
  const fresh = readLibrary(gymDir);
  for (const v of fresh.videos) { v.uses = uses.get(v.id) || []; }
  fresh.uses_checked = new Date().toISOString();
  writeLibrary(gymDir, fresh);
  const n = fresh.videos.filter((v) => v.uses.length).length;
  log(`Used before: ${n} of ${fresh.videos.length} video${fresh.videos.length === 1 ? "" : "s"} found in this gym's ads (${adVideos} video ad${adVideos === 1 ? "" : "s"} of the app's batches and ${posters} of the account's compared; no model call).`);
  return { used: n, compared: adVideos + posters };
}

/**
 * Each of a video's uses with what it did on Meta: its ad set, whether it runs now, its leads and cost per lead, and its
 * offer (the batch's; for the account's ad, the campaign, ad set or ad name naming it). `rows` = allRows(gymDir).
 */
export function usesWithResults(v, rows) {
  const byAd = new Map(rows.map((r) => [r.ad_id, r])), byFolder = new Map(rows.filter((r) => r.batch && !r.superseded).map((r) => [`${r.batch}|${r.folder}`, r]));
  return (v.uses || []).map((u) => {
    const r = u.ad_id ? byAd.get(u.ad_id) : byFolder.get(`${u.batch}|${u.folder}`);
    return { ...u, ad_id: u.ad_id || r?.ad_id || null, on_meta: !!r, adset: r?.adset_name || r?.callout || null, campaign: r?.campaign || null, name: r?.ad_name || null,
      running: r ? isActive(r) : false, status: r?.status || null, leads: r?.leads ?? null, spend: r?.spend ?? null, cost_per_lead: r?.cost_per_lead ?? null,
      offer: u.offer || r?.offer || null, names: [r?.campaign, r?.adset_name, r?.ad_name].filter(Boolean).join(" · ") };
  });
}
const usedForOffer = (u, offer) => { const k = squash(offer), name = squash(String(offer || "").replace(/^\s*(?:\d+|[一二兩三四五六七八九十]+)\s?(?:週|周|星期|天|日|個月|-?weeks?|-?days?)\s*/i, "")); const o = squash(u.offer); if (o) return o === k; const n = squash(u.names); return !!k && (n.includes(k) || (name.length >= 3 && n.includes(name))); };
const money = (x) => (x == null ? "" : Number(x).toLocaleString("en", { maximumFractionDigits: 2 }));
const whereOf = (u) => u.batch ? `the ${u.batch} batch${u.adset ? ` (ad set ${u.adset})` : ""}` : `the ad ${u.name || u.ad_id}${u.adset ? ` (ad set ${u.adset})` : ""}`;

/**
 * The batches each Instagram video has gone into, by its id: [{ batch, offer }] (a batch's ads carry `video.instagram`).
 * A set-aside folder (`_…`) does not count.
 */
export function usedIn(gymDir) {
  const out = {}, od = join(gymDir, "outputs");
  if (!existsSync(od)) return out;
  for (const b of readdirSync(od)) {
    if (b.startsWith("_")) continue;
    const bj = readJson(join(od, b, "batch.json")); if (!bj) continue;
    for (const a of bj.ads || []) { const id = a.video?.instagram; if (!id) continue; const list = (out[id] ||= []); if (!list.some((x) => x.batch === b)) list.push({ batch: b, folder: a.folder, offer: a.words?.offer || a.offer || bj.offer || null }); }
  }
  return out;
}
/**
 * Every video sorted for `offer`: the rule's fit, the owner's move, and whether it is in. A general video already used
 * for another offer is shown, not ticked, and said (the owner, 2026-12-18: "usable for other batches too, so it's just
 * re-wrapped into a new offer, but indicate that it's been used before").
 */
export function videosForOffer(gymDir, { offer, audience = "", now = new Date(), batch = null, rows = null } = {}) {
  const lib = readLibrary(gymDir), offers = knownOffers(gymDir), chosen = lib.choices?.[offerKey(offer)]?.videos || {}, used = usedIn(gymDir);
  const all = rows || (() => { try { return allRows(gymDir); } catch { return []; } })(), median = medianCpl(all);
  return lib.videos.filter((v) => !v.hidden).map((v) => {
    const f = fitFor(v, { offer, audience, offers }), flags = flagsOf(v, { now });
    // Where it was used before: the app's batches by record, then every use the three checks found (this batch's own aside).
    const recorded = (used[v.id] || []).map((u) => ({ how: "batch", ...u })), found = usesWithResults({ uses: [...recorded, ...(v.uses || []).filter((u) => !recorded.some((r) => r.batch === u.batch && r.folder === u.folder))] }, all);
    const before = found.filter((u) => !batch || u.batch !== batch), mine = before.filter((u) => usedForOffer(u, offer)), elsewhere = before.filter((u) => !usedForOffer(u, offer));
    let agent = f.fit === "unread" ? null : f.fit === "this" || f.fit === "general" ? "in" : "out", why = f.why;
    // The owner's four defaults (2026-12-18), for a video that would otherwise be used:
    if (agent === "in") {
      const running = mine.find((u) => u.running), good = mine.filter((u) => u.on_meta && (u.leads || 0) >= 5 && median != null && u.cost_per_lead != null && u.cost_per_lead <= median), ran = mine.filter((u) => u.on_meta);
      if (running) { agent = "out"; why = `already running in ${whereOf(running)}`; }
      else if (good.length) { const g = good[0]; why = `ran before for this offer: ${g.leads} leads at ${money(g.cost_per_lead)} (the account's usual ${money(median)})`; }
      else if (mine.some((u) => u.batch && !u.on_meta)) { const u = mine.find((x) => x.batch && !x.on_meta); agent = "out"; why = `already in the ${u.batch} batch for this offer, not on Facebook yet`; }
      else if (ran.length) { const r = ran[0]; agent = "out"; why = `ran before for this offer: ${r.leads ? `${r.leads} lead${r.leads === 1 ? "" : "s"} at ${money(r.cost_per_lead)}` : `no lead for ${money(r.spend || 0)}`}${median != null ? ` (the account's usual ${money(median)})` : ""}`; }
      else if (f.fit === "general" && elsewhere.length) { agent = "out"; why = `${f.why}; already in ${whereOf(elsewhere[0])}${elsewhere[0].offer ? ` for ${elsewhere[0].offer}` : ""}`; }
    }
    // Not ready to be an ad (2026-12-18, the owner: low resolution is left out; a long one is cut, which is said).
    const ready = readiness(v);
    if (agent === "in" && !ready.ok && v.file) { agent = "out"; why = ready.why; }
    const choice = chosen[v.id] || null;
    return { id: v.id, ...f, why, agent, choice, in: !!v.file && ready.ok && (choice ? choice === "in" : agent === "in"), used: before, flags, ready };
  });
}

// ── 4. flags, by rule ────────────────────────────────────────────────────────
const COUNTRY_RE = /全台灣|全台|全臺|全國|islandwide|island-wide|nationwide|all (?:of|over|across) (?:singapore|taiwan|malaysia)|across (?:singapore|taiwan|malaysia)/gi;
const NEVER_RE = new RegExp(ALWAYS_NEVER.filter((w) => !/^(trial|guarantee|guaranteed)$/.test(w)).map((w) => /^[a-z]/i.test(w) ? `(?<![a-z])${w.replace(/[.*+?^${}()|[\]\\/&]/g, "\\$&")}(?![a-z])` : w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") + "|(?<![a-z])free trial(?![a-z])|(?<![a-z])trial class(?![a-z])", "gi");
export { SEASON_WORDS, seasonsIn, yearsIn };
export const FLAG_KINDS = { year: "a year", season: "a season or holiday", price: "a price", trial: "a free trial or a guarantee", before_after: "before-and-after", weight: "a weight number", country: "the whole country" };

/** What should not run without the owner's word, each with where (said | on screen) and the seconds. Never cut by rule. */
export function flagsOf(v, { now = new Date() } = {}) {
  if (!v.read) return [];
  const out = [], year = now.getFullYear();
  const items = [...(v.read.phrases || []).filter((p) => p.kind !== "lyrics").map((p) => ({ ...p, where: "said" })), ...(v.read.screen || []).map((p) => ({ ...p, where: "on screen" }))];
  const add = (kind, words, x, note = null) => out.push({ kind, label: FLAG_KINDS[kind], words, where: x.where, start: x.start, end: x.end, text: x.text.slice(0, 160), ...(note ? { note } : {}) });
  for (const x of items) {
    for (const y of yearsIn(x.text)) add("year", y, x, Number(y) < year ? "a past year" : Number(y) > year ? "a year to come" : "this year");
    for (const w of seasonsIn(x.text)) add("season", w, x);
    { const m = x.text.match(PRICE_RE); if (m) add("price", (m[0] + x.text.slice(m.index + m[0].length).match(/^[\d,.]*/)[0]).replace(/[,.]$/, ""), x); }  // the whole number, not its first digit
    for (const m of x.text.matchAll(NEVER_RE)) add(/前後|對比|before/i.test(m[0]) ? "before_after" : "trial", m[0], x);
    if (WEIGHT_RE.test(x.text)) add("weight", x.text.match(WEIGHT_RE)[0], x);
    for (const m of x.text.matchAll(COUNTRY_RE)) add("country", m[0], x);
  }
  if (v.read.before_after) out.push({ kind: "before_after", label: FLAG_KINDS.before_after, words: "a body shown before and after", where: "on screen", start: 0, end: v.seconds || 0, text: v.read.shows || "" });
  // The same words on the same frames read once (a subtitle seen in two frames of one line).
  const seen = new Set();
  return out.filter((f) => { const k = `${f.kind}|${f.words}|${f.where}|${Math.round(f.start)}`; if (seen.has(k)) return false; seen.add(k); return true; }).sort((a, b) => a.start - b.start);
}

// ── Stage B: the videos for an offer, added as a batch of ads (2026-12-18) ──────────────────────────────────────────
// The owner's rulings: a video too long to run as it is has its relevant parts cut out so it can still be used; a
// low-resolution one is left out; any shape is used as it is. Nothing is generated: the video is the gym's own, cut by
// ffmpeg where it is long, and its ads go through Pick Ads and Publish Ads like any video (one campaign per offer).
export const INSTAGRAM = "instagram";                     // brief.imported / batch.imported / ad.video.kind
export const IG_READY = { short_side: 540, long: 60, cut: [15, 45], min: 3, videos: 40, stretch: 1 };
export const INSTAGRAM_NO_RUN = "this batch holds the gym's own Instagram videos, added as they are or cut by the agent: there is nothing to make or run again. Pick them on Pick Ads and publish them on Publish Ads";
export const USD_PER_CUT = 0.002;                         // one small text call a long video

/** Whether a video can be an ad: { ok, cut, why }. Low resolution is left out; over IG_READY.long seconds it is cut (it must have been listened to). */
export function readiness(v) {
  if (!v?.file) return { ok: false, cut: false, why: "waiting for its file" };
  const short = Math.min(v.w || 0, v.h || 0), secs = Math.round(v.seconds || 0);
  if (short && short < IG_READY.short_side) return { ok: false, cut: false, why: `low resolution (${v.w}×${v.h}): left out` };
  if (v.seconds != null && v.seconds < IG_READY.min) return { ok: false, cut: false, why: `only ${v.seconds} s long` };
  if ((v.seconds || 0) > MAX_READ_SECONDS) return { ok: false, cut: false, why: `runs ${Math.round(v.seconds / 60)} minutes: too long to be read, so the parts that matter cannot be found` };
  if ((v.seconds || 0) > IG_READY.long) {
    if (!v.read) return { ok: false, cut: false, why: `runs ${secs} s and has not been listened to yet, so the parts that matter cannot be found` };
    return { ok: true, cut: true, why: `runs ${secs} s: the agent cuts the parts that matter, ${IG_READY.cut[1]} s at most` };
  }
  return { ok: true, cut: false, why: null };
}

/** A video's shape as a ratio name: 9x16, 4x5, 3x4, 1x1, else its size. */
export function shapeOf(w, h) {
  if (!w || !h) return null;
  const r = w / h, named = [["9x16", 9 / 16], ["4x5", 4 / 5], ["3x4", 3 / 4], ["1x1", 1], ["16x9", 16 / 9]].find(([, x]) => Math.abs(r - x) < 0.02);
  return named ? named[0] : `${w}x${h}`;
}

const CUT_SCHEMA = { type: "OBJECT", properties: {
  stretches: { type: "ARRAY", items: { type: "OBJECT", properties: { from: { type: "NUMBER" }, to: { type: "NUMBER" }, why: { type: "STRING" } }, required: ["from", "to", "why"] } },
  note: { type: "STRING" }, title: { type: "STRING" } }, required: ["stretches", "note", "title"] };
const clock = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;

/** The question for one long video: what it says and shows, with the seconds, and what must be left out. */
export function buildCutPrompt(v, { offer, audience = "", flags = [] }) {
  const r = v.read || {}, ph = (r.phrases || []).filter((p) => p.kind !== "lyrics");
  return [
    `A gym posted this ${Math.round(v.seconds)}-second video on Instagram. It will run as a short video advert for the gym's programme "${offer}"${audience ? ` for ${audience}` : ""}.`,
    `It is too long to run as it is. Choose the parts of it to keep, so that the advert is between ${IG_READY.cut[0]} and ${IG_READY.cut[1]} seconds and makes sense on its own.`,
    "", "RULES:",
    "- 1 to 6 stretches, listed in the order they will play (usually the order of the video; move one only when it makes a better opening).",
    "- The first stretch is the strongest opening: a line or a moment that makes someone stop scrolling.",
    "- Each stretch begins where a sentence begins and ends where a sentence ends: never cut a sentence in half. Use the seconds given.",
    "- Keep what speaks to the people this programme is for: what changes for them, what the training is like, the coaches, the people.",
    "- Leave out everything listed under LEAVE OUT, any other programme or offer, a price, a date or a season, a past event, a call to action that names something else.",
    "- Only seconds from the lists below. Never invent words.",
    "", ph.length ? "WHAT IS SAID (seconds):" : "NOTHING IS SAID (music only): choose by what is on screen.",
    ...ph.map((p) => `[${p.start.toFixed(1)}–${p.end.toFixed(1)}] ${p.text}`),
    ...(r.screen?.length ? ["", "WORDS ON SCREEN (seconds):", ...r.screen.map((x) => `[${x.start.toFixed(1)}–${x.end.toFixed(1)}] ${x.text}`)] : []),
    ...(r.shows ? ["", `WHAT IT SHOWS: ${r.shows}`] : []),
    ...(flags.length ? ["", "LEAVE OUT (seconds):", ...flags.map((f) => `[${f.start.toFixed(1)}–${f.end.toFixed(1)}] ${f.label}: ${f.words}`)] : []),
    "", "Answer with the stretches (from, to in seconds, and why each is kept), a one-line note on what the cut keeps, and a title for its opening seconds: the strongest few words the speaker really says in the stretches kept, copied exactly (at most 12 Chinese characters, or 6 words), never a year, a price or a promise of a result.",
  ].join("\n");
}

/**
 * The agent's stretches made safe: inside the video, a stretch's ends moved to the nearer end of the sentence they
 * fall in (never half a sentence), anything that touches a flag dropped, overlaps merged, a little room before and after the voice, and the
 * whole held to IG_READY.cut. Returns { ranges, seconds } or { error }.
 */
export function settleCut(stretches, v, flags = []) {
  const end = v.seconds || 0, ph = (v.read?.phrases || []).filter((p) => p.kind !== "lyrics").sort((a, b) => a.start - b.start);
  const inside = (t) => ph.find((p) => t > p.start && t < p.end);
  const before = (t) => [...ph].reverse().find((p) => p.end <= t), after = (t) => ph.find((p) => p.start >= t);
  let out = [];
  for (const x of stretches || []) {
    let a = Math.max(0, Number(x.from) || 0), b = Math.min(end, Number(x.to) || 0);
    if (!(b > a)) continue;
    // inside a sentence: to the nearer of its ends (an end that falls just into the next question must not take it whole)
    const pa = inside(a); if (pa) a = a - pa.start <= pa.end - a ? pa.start : pa.end;
    const pb = inside(b); if (pb) b = b - pb.start < pb.end - b ? pb.start : pb.end;
    if (!(b > a)) continue;
    // room before the first word and after the last, never into the sentence next to it
    a = Math.max(0, a - 0.15, before(a)?.end ?? 0); b = Math.min(end, b + 0.3, after(b)?.start ?? end);
    if (flags.some((f) => f.start < b && a < f.end)) continue;
    if (b - a < IG_READY.stretch) continue;
    out.push({ a: Math.round(a * 100) / 100, b: Math.round(b * 100) / 100, why: String(x.why || "").slice(0, 160) });
  }
  // overlapping stretches are one
  const merged = [];
  for (const r of out) { const o = merged.find((m) => r.a < m.b && m.a < r.b); if (o) { o.a = Math.min(o.a, r.a); o.b = Math.max(o.b, r.b); } else merged.push({ ...r }); }
  const total = (l) => l.reduce((t, r) => t + (r.b - r.a), 0);
  while (merged.length > 1 && total(merged) > IG_READY.cut[1]) merged.pop();
  if (merged.length === 1 && total(merged) > IG_READY.cut[1]) merged[0].b = merged[0].a + IG_READY.cut[1];
  const seconds = Math.round(total(merged) * 10) / 10;
  if (!merged.length) return { error: "the agent's cut left nothing once the flagged parts were taken out" };
  if (seconds < IG_READY.cut[0]) return { error: `the agent's cut came to ${seconds} s, under ${IG_READY.cut[0]} s` };
  return { ranges: merged.map((r) => [r.a, r.b]), why: merged.map((r) => r.why), seconds };
}

/** ffmpeg: the stretches of `file` joined in order, each with short sound fades; the picture's size and shape kept. */
export function makeCut(file, ranges, out, { sound = true } = {}) {
  const g = [], ins = [];
  ranges.forEach(([a, b], i) => {
    const d = b - a;
    g.push(`[0:v]trim=${a}:${b},setpts=PTS-STARTPTS,fps=30,setsar=1[v${i}]`);
    if (sound) g.push(`[0:a]atrim=${a}:${b},asetpts=PTS-STARTPTS,aresample=48000,afade=t=in:d=0.03,afade=t=out:st=${Math.max(0, d - 0.04).toFixed(3)}:d=0.04[a${i}]`);
    ins.push(sound ? `[v${i}][a${i}]` : `[v${i}]`);
  });
  g.push(`${ins.join("")}concat=n=${ranges.length}:v=1:a=${sound ? 1 : 0}[vo]${sound ? "[ao]" : ""}`);
  if (sound) g.push(`[ao]loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000[aout]`);
  g.push(`[vo]format=yuv420p[vout]`);
  mkdirSync(dirname(out), { recursive: true });
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", file, "-filter_complex", g.join(";"), "-map", "[vout]", ...(sound ? ["-map", "[aout]", "-c:a", "aac", "-b:a", "160k"] : []), "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-movflags", "+faststart", out]);
  return out;
}

/**
 * A year written on the picture that nobody says in the video (Stage C): its card is redrawn without the year when the
 * video is finished, so it is no reason to leave a stretch out. Every other flag is.
 */
export function redrawable(f, v) {
  if (f.kind !== "year" || f.where !== "on screen") return false;
  return !(v.read?.phrases || []).some((p) => p.kind !== "lyrics" && yearsIn(p.text).includes(f.words));
}
/** The cut of one long video, planned by the agent (one text call) and made by ffmpeg; kept on the video and reused while its plan stands. `strict`: every flag leaves its stretch out (a year card that could not be redrawn). */
export async function cutVideo(gymDir, id, { offer, audience = "", ask = null, now = new Date(), log = () => {}, strict = false }) {
  const dir = dirOf(gymDir), lib = readLibrary(gymDir), v = lib.videos.find((x) => x.id === id);
  if (!v) throw new Error(`no video ${id}`);
  const all = flagsOf(v, { now }), flags = strict ? all : all.filter((f) => !redrawable(f, v)), key = offerKey(offer);
  if (v.cut?.offer === key && v.cut.file && existsSync(join(dir, v.cut.file)) && (!strict || v.cut.strict)) return { ...v.cut, reused: true };
  // a cut made again strictly re-settles the agent's own stretches: no second call
  const answer = strict && v.cut?.offer === key && v.cut.asked ? { stretches: v.cut.asked, note: v.cut.note, title: v.cut.title } : await (ask || (async (prompt) => { const { callVision } = await import("./check-visual.mjs"); return callVision(null, prompt, CUT_SCHEMA); }))(buildCutPrompt(v, { offer, audience, flags }));
  const settled = settleCut(answer?.stretches, v, flags);
  if (settled.error) throw new Error(settled.error);
  const tag = createHash("sha256").update(JSON.stringify(settled.ranges)).digest("hex").slice(0, 6), file = `cuts/${id}-${tag}.mp4`;
  if (!existsSync(join(dir, file))) makeCut(join(dir, v.file), settled.ranges, join(dir, file), { sound: v.sound !== false });
  const cut = { offer: key, ranges: settled.ranges, why: settled.why, note: String(answer?.note || "").slice(0, 200), title: String(answer?.title || "").trim().slice(0, 60) || null, asked: (answer?.stretches || []).map((x) => ({ from: x.from, to: x.to, why: String(x.why || "").slice(0, 160) })), ...(strict ? { strict: true } : {}), seconds: settled.seconds, file, by: "agent", made: now.toISOString() };
  const fresh = readLibrary(gymDir), fv = fresh.videos.find((x) => x.id === id); if (fv) { fv.cut = cut; writeLibrary(gymDir, fresh); }
  log(`${id}: cut to ${settled.seconds} s from ${Math.round(v.seconds)} s (${settled.ranges.map(([a, b]) => `${clock(a)}–${clock(b)}`).join(", ")})`);
  return cut;
}

/** What adding the offer's ticked videos would come to, nothing written: { add[], cut[], left[{ id, why }] }. */
export function batchPlan(gymDir, { offer, audience = "", rows = null, now = new Date() }) {
  const lib = readLibrary(gymDir), byId = new Map(lib.videos.map((v) => [v.id, v])), add = [], cut = [], left = [];
  for (const r of videosForOffer(gymDir, { offer, audience, rows, now })) {
    if (!r.in) continue;
    const v = byId.get(r.id), ready = readiness(v);
    if (!ready.ok) { left.push({ id: r.id, why: ready.why }); continue; }
    if (add.length >= IG_READY.videos) { left.push({ id: r.id, why: `a batch takes ${IG_READY.videos} videos at most` }); continue; }
    add.push(r.id); if (ready.cut && !(v.cut?.offer === offerKey(offer) && v.cut.file && existsSync(join(dirOf(gymDir), v.cut.file)))) cut.push(r.id);
  }
  return { add, cut, left, usd: Math.round((cut.length * USD_PER_CUT + add.length * USD_PER_FINISH) * 1000) / 1000 };
}

/**
 * The offer's ticked videos as ONE new batch: one ad a video and location, a long one cut first; a video whose cut
 * fails is left out and said. Nothing that exists is written over. Returns { batch_id, ads, videos, left }.
 */
/**
 * What finishing a video needs (Stage C), kept on the video by the file it is made from: where faces and laid-over words
 * are (one look at its frames), the title (the cut's, else one small text call; always words said in what is kept),
 * the year cards to redraw and the ones that cannot be. A look that fails finishes the video with the tag in its usual
 * place and no title, and says so (the ad is looked at on Pick Ads like any).
 */
export async function finishInputs(gymDir, id, { cut = null, offer, ask = null, look = null, log = () => {} }) {
  const dir = dirOf(gymDir), lib = readLibrary(gymDir), v = lib.videos.find((x) => x.id === id);
  const rel = cut?.file || v.file, abs = join(dir, rel), seconds = cut?.seconds || v.seconds, notes = [];
  const said = (v.read?.phrases || []).filter((p) => p.kind !== "lyrics" && (!cut || cut.ranges.some(([a, b]) => p.start < b && a < p.end))).map((p) => p.text);
  const cache = v.finish?.[rel]?.v === FINISH_V ? { ...v.finish[rel] } : { v: FINISH_V, titles: {} };
  if (!cache.boxes) {
    try {
      const lookFn = look || (async (images, q, schema) => { const { callVision } = await import("./check-visual.mjs"); return callVision(images, q, schema); });
      cache.boxes = await lookBoxes(abs, seconds, { look: lookFn, tmp: join(dir, ".finish-look", id) });
    } catch (e) { notes.push(`the frames could not be looked at (${e.message.slice(0, 120)}): the area tag is in its usual place without checking faces, and there is no title`); log(`${id}: ${notes.at(-1)}`); }
    finally { rmSync(join(dir, ".finish-look"), { recursive: true, force: true }); }
  }
  const key = offerKey(offer);
  let title = null;
  if (cache.boxes && said.length) {
    if (cut?.title && !titleProblems(cut.title, said)) title = cut.title;
    else if (cache.titles?.[key] !== undefined) title = cache.titles[key];
    else {
      try {
        const a = await (ask || (async (prompt, schema) => { const { callVision } = await import("./check-visual.mjs"); return callVision(null, prompt, schema); }))(buildTitlePrompt({ said, offer, lang: /[\u3400-\u9fff]/.test(said.join("")) ? "zh" : "en" }), TITLE_SCHEMA);
        const why = titleProblems(a?.title, said); title = why ? null : String(a.title).trim();
        if (why) notes.push(`no title: the one proposed was ${why}`);
      } catch (e) { notes.push(`no title: ${e.message.slice(0, 120)}`); }
      cache.titles = { ...(cache.titles || {}), [key]: title };
    }
  }
  if (cache.boxes) { const fresh = readLibrary(gymDir), fv = fresh.videos.find((x) => x.id === id); if (fv) { fv.finish = { ...(fv.finish || {}), [rel]: cache }; writeLibrary(gymDir, fresh); } }
  const { covers, cannot } = cache.boxes ? coversFrom(cache.boxes, said) : { covers: [], cannot: [] };
  return { boxes: cache.boxes || [], title, covers, cannot, notes, said };
}

export async function addInstagramBatch({ brandDir, batchId = null, offer, locations, audience = null, ask = null, look = null, finish = true, rows = null, now = new Date(), log = console.log }) {
  const gymDir = resolve(brandDir), dir = dirOf(gymDir);
  const { validateInputs } = await import("./render-composites.mjs");
  const errs = [];
  if (!String(offer || "").trim()) errs.push("type the offer the videos are for");
  if (!Array.isArray(locations) || !locations.length) errs.push("name at least one location: the area around the gym, never the whole country");
  for (const location of locations || []) for (const e of validateInputs({ location, audience, offer })) if (!errs.includes(e)) errs.push(e);
  if (errs.length) throw new Error(`these videos cannot be added:\n- ${errs.join("\n- ")}`);
  const plan = batchPlan(gymDir, { offer, audience: audience || "", rows, now });
  if (!plan.add.length) throw new Error(`no video is ticked for ${offer} and ready to be an ad${plan.left.length ? `: ${plan.left.map((l) => `${l.id} ${l.why}`).join("; ")}` : ""}`);
  const day = now.toISOString().slice(0, 10), base = `${day}-instagram-videos`;
  let id = batchId || base; for (let n = 2; !batchId && (existsSync(join(gymDir, "batches", id)) || existsSync(join(gymDir, "outputs", id))); n++) id = `${base}-${n}`;
  const briefDir = join(gymDir, "batches", id), out = join(gymDir, "outputs", id);
  if (existsSync(briefDir) || existsSync(out)) throw new Error(`a batch called ${id} is already there: nothing is written over it`);
  const lib = readLibrary(gymDir), byId = new Map(lib.videos.map((v) => [v.id, v])), left = [...plan.left], made = [];
  const profile = readJson(join(gymDir, "gym-profile.json")) || {}, lang = gymLanguage(profile), colour = tagColour(profile);
  for (const vid of plan.add) {
    const v = byId.get(vid), ready = readiness(v);
    let file = join(dir, v.file), seconds = v.seconds, cut = null, fin = null;
    if (ready.cut) {
      try { cut = await cutVideo(gymDir, vid, { offer, audience: audience || "", ask, now, log }); file = join(dir, cut.file); seconds = cut.seconds; }
      catch (e) { left.push({ id: vid, why: `could not be cut: ${e.message}` }); log(`${vid}: left out — could not be cut (${e.message})`); continue; }
    }
    if (finish) {
      fin = await finishInputs(gymDir, vid, { cut, offer, ask, look, log });
      // a year card that cannot be redrawn: the cut is made again without its stretch (no second call)
      if (fin.cannot.length && cut) {
        try { cut = await cutVideo(gymDir, vid, { offer, audience: audience || "", ask, now, log, strict: true }); file = join(dir, cut.file); seconds = cut.seconds; fin = await finishInputs(gymDir, vid, { cut, offer, ask, look, log }); log(`${vid}: cut again without the year card that could not be redrawn`); }
        catch (e) { left.push({ id: vid, why: `a year on the picture could not be redrawn or cut out: ${e.message}` }); continue; }
      }
    }
    made.push({ v, file, seconds, cut, fin });
  }
  if (!made.length) throw new Error(`no video could be added: ${left.map((l) => `${l.id} ${l.why}`).join("; ")}`);
  mkdirSync(briefDir, { recursive: true }); mkdirSync(out, { recursive: true });
  const slug = (x) => String(x).toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "area";
  const ads = []; let no = 101, vi = 0;
  const tmp = join(out, ".finish");
  for (const { v, file, seconds: plain, cut, fin } of made) {
    const cand = `v${String(++vi).padStart(2, "0")}`, mine = [];
    try {
      for (const [li, location] of locations.entries()) {
        const name = `${cand}-${slug(location)}`, folder = `${no + mine.length}-${name}-instagram-video`, stem = `${folder}/video/${name}_v1`;
        mkdirSync(join(out, folder, "video"), { recursive: true }); mine.push(folder);
        let seconds = plain, done = null;
        // Stage C: the area tag, the title, the redrawn year cards, 1080 wide, the end card
        if (fin) { done = await finishVideo({ src: file, out: join(out, `${stem}.mp4`), area: titleCase(location), offer, lang, colour, title: fin.title, boxes: fin.boxes, covers: fin.covers, tmp }); seconds = done.seconds; }
        else copyFileSync(file, join(out, `${stem}.mp4`));
        execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-ss", String(Math.min(1, Math.max(0, seconds - 0.3))), "-i", join(out, `${stem}.mp4`), "-frames:v", "1", "-q:v", "2", join(out, `${stem}.jpg`)]);
        ads.push(adFor({ v, cut, fin, done, seconds, cand, folder, stem, location, li }));
      }
      no += mine.length;
    } catch (e) {
      for (const f of mine) rmSync(join(out, f), { recursive: true, force: true });
      while (ads.length && mine.includes(ads.at(-1).folder)) ads.pop();
      left.push({ id: v.id, why: `could not be finished: ${e.message}` }); log(`${v.id}: left out — could not be finished (${e.message})`);
    }
  }
  rmSync(tmp, { recursive: true, force: true });
  function adFor({ v, cut, fin, done, seconds, cand, folder, stem, location, li }) {
    // a year card redrawn without its year is no longer a flag; one that could not be redrawn still is
    const covered = new Set((fin?.covers || []).flatMap((c) => c.years));
    const flags = flagsOf(v, { now }).filter((f) => !cut || cut.ranges.some(([a, b]) => f.start < b && a < f.end)).filter((f) => !(f.kind === "year" && f.where === "on screen" && covered.has(f.words)));
    const said = (v.read?.phrases || []).filter((p) => p.kind !== "lyrics" && (!cut || cut.ranges.some(([a, b]) => p.start < b && a < p.end))).map((p) => p.text);
    return { folder, file: `${stem}.jpg`, video_file: `${stem}.mp4`, candidate: cand, location, location_index: li, photos: [], photo_files: [], treatment: "video-instagram", style: "video", palette: null, ratio: shapeOf(v.w, v.h) || "9x16", format: "presenter-video",
      video: { kind: INSTAGRAM, instagram: v.id, post: v.post || null, title: v.read?.shows || null, seconds, words: said, notes: [...(fin?.notes || []), ...(done?.notes || [])],
        ...(cut ? { cut: { from: Math.round(v.seconds), ranges: cut.ranges, why: cut.why, note: cut.note } } : {}),
        ...(done ? { finish: { v: FINISH_V, title: done.title, tag: titleCase(location), end_card: true, width: done.w, covers: done.covers } } : {}),
        ...(flags.length ? { decide: flags.map((f) => `${f.label}: “${f.words}” (${f.where}, ${clock(f.start)})`) } : {}) },
      crop: [], words: { location, audience, offer, free: false }, replaced: null };
  }
  if (!ads.length) { rmSync(out, { recursive: true, force: true }); rmSync(briefDir, { recursive: true, force: true }); throw new Error(`no video could be added: ${left.map((l) => `${l.id} ${l.why}`).join("; ")}`); }
  const kept = made.filter((m) => ads.some((a) => a.video.instagram === m.v.id));
  const at = now.toISOString(), secs = Math.round(ads.filter((a) => a.location_index === 0).reduce((t, a) => t + a.video.seconds, 0));
  writeFileSync(join(briefDir, "brief.json"), JSON.stringify({ batch_id: id, offer, locations, audience, free: false, generated: 0, real: [], imported: INSTAGRAM, instagram: kept.map((m) => m.v.id) }, null, 2) + "\n");
  writeFileSync(join(out, "batch.json"), JSON.stringify({ batch_id: id, made: at, imported: INSTAGRAM, ratio: "4x5", image_calls: 0, image_calls_this_run: 0, photos: [], videos: { instagram: kept.length }, video_seconds: secs, failed: left.map((l) => ({ candidate: l.id, failures: [l.why] })), ads }, null, 2) + "\n");
  writeFileSync(join(out, "progress.json"), JSON.stringify({ batch_id: id, run: "import", started: at, stage: "done", calls: 0, ads: ads.length, failed: left.length, error: null, photos: {}, updated: at, image_calls: 0 }, null, 2) + "\n");
  log(`${id}: ${kept.length} video${kept.length === 1 ? "" : "s"} as ${ads.length} ad${ads.length === 1 ? "" : "s"} (${kept.filter((m) => m.cut).length} cut by the agent${finish ? ", each finished with the area tag and an end card" : ""})${left.length ? `; left out: ${left.map((l) => `${l.id} (${l.why})`).join("; ")}` : ""}.`);
  return { batch_id: id, ads: ads.length, videos: kept.length, cut: kept.filter((m) => m.cut).length, left, dir: out };
}

// ── CLI ─────────────────────────────────────────────────────────────────────
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { "brand-dir": { type: "string" }, handle: { type: "string" }, posts: { type: "string" }, listen: { type: "boolean", default: false }, max: { type: "string" }, ids: { type: "string" }, fit: { type: "string" }, audience: { type: "string" }, "no-listen": { type: "boolean", default: false }, uses: { type: "boolean", default: false }, "add-batch": { type: "boolean", default: false }, offer: { type: "string" }, locations: { type: "string" }, batch: { type: "string" } } });
  const gymDir = resolve(values["brand-dir"] || "");
  if (!values["brand-dir"] || !existsSync(join(gymDir, "gym-profile.json"))) { console.error("--brand-dir brands/{gym} is required"); process.exit(2); }
  const fail = (e) => { console.error(e.message); process.exit(1); };
  if (values.fit) {
    for (const r of videosForOffer(gymDir, { offer: values.fit, audience: values.audience || "" })) console.log(`${r.in ? "IN " : "out"} ${r.id.padEnd(24)} ${r.fit.padEnd(8)} ${r.why}${r.flags.length ? ` · flags: ${r.flags.map((f) => `${f.words} (${f.where} ${f.start}s)`).join(", ")}` : ""}`);
    process.exit(0);
  }
  if (values.uses) { findUses(gymDir, { log: console.log }); process.exit(0); }
  if (values["add-batch"]) {
    addInstagramBatch({ brandDir: gymDir, batchId: values.batch || null, offer: values.offer || "", locations: (values.locations || "").split(",").map((x) => x.trim()).filter(Boolean), audience: values.audience || null })
      .then((r) => { console.log(`BATCH ${r.batch_id}`); process.exit(0); }).catch(fail);
  } else
  if (values.listen) listenVideos({ gymDir, max: Math.min(MAX_LISTEN, parseInt(values.max || String(MAX_LISTEN), 10) || MAX_LISTEN), ids: values.ids ? values.ids.split(",") : null }).then(() => findUses(gymDir, { log: console.log })).then(() => process.exit(0)).catch(fail);
  else {
    const profile = readJson(join(gymDir, "gym-profile.json")) || {};
    const handle = values.handle || profile.social?.instagram;
    if (!handle) { console.error("no --handle and the profile has no Instagram account (social.instagram)"); process.exit(2); }
    // A read listens to every new video at its end, by itself (the owner, 2026-12-18: "listen automatically … you do not need my approval").
    readInstagramVideos({ gymDir, handle, posts: parseInt(values.posts || String(DEFAULT_POSTS), 10) || DEFAULT_POSTS })
      .then(() => values["no-listen"] ? null : listenVideos({ gymDir }))
      .then(() => findUses(gymDir, { log: console.log }))
      .then(() => process.exit(0)).catch(fail);
  }
}
