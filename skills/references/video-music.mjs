#!/usr/bin/env node
/**
 * Music under the white-paper videos (2026-12-01, the owner: "listen to the songs and clip the songs appropriately to
 * make the white paper videos more upbeat. Rotate among these music whenever we create white paper videos").
 *
 * A white-paper video has no voice, so it carried only the room's hum. Now the owner's own tracks play under it: ONE
 * shared library for every gym, `library/music/white-paper/` (the `library/` folder is never committed — the tracks are
 * licensed to the owner, and the repo is public), with `music.json` beside the files. The owner supplies the tracks:
 * nothing here looks for music.
 *
 *   • The tracks are whatever audio files are in that folder (`syncMusic`); files dropped in a "White-Paper Music"
 *     folder at the repo's root are moved in (`adoptMusic`). A track is told by its content, never twice.
 *   • Each track is READ once (`readMusic`, the owner's click or the CLI): by rule, where its most upbeat stretch
 *     begins (`pickStarts`, pure: the loudest, busiest stretch that never drops away, starting where the energy steps
 *     up, snapped onto a beat) and how loud it is (`loudnessOf`); then the check model LISTENS to that cut (one small
 *     call a track): upbeat from its first second or not, a clean start, and any swear word in the lyrics — Meta
 *     refuses profanity in an ad, so a cut with one is passed over for the next-best stretch, and a track with no clean
 *     stretch is switched off with the reason (the owner's Switch on stands over it).
 *   • The sheets change ON the beat: the track's beats are worked out once (`beatTimes`, `beatsFor`) and each sheet's
 *     clip is kept a little shorter or longer so the next sheet comes up on one (`onBeatCut`, in the white-paper cut).
 *   • The cut of a video takes the track from its start for as long as the video runs, at one loudness for every track
 *     (`CLIP.lufs`), faded out over the last moment (`layMusic`: the picture is not re-encoded). The clips' own room
 *     sound is dropped.
 *   • Rotation (`musicFor`): a video gets the track this gym has used least, then the library's order; the choice is
 *     kept in the batch (`outputs/{batch}/video-music.json`), so a re-run keeps the same track and every location of
 *     one script sounds the same. A track switched off later is replaced by the next.
 *
 * CLI
 *   node skills/references/video-music.mjs --list
 *   node skills/references/video-music.mjs --read [--again]        (a small check call a track)
 *   node skills/references/video-music.mjs --off <id> --reason "…" | --on <id> | --start <id> --at 42.5
 */
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { CHECK_MODEL } from "./check-visual.mjs";
import { loadGeminiKey } from "./generate_ads_gemini.mjs";
import { whenGeminiFree } from "./gemini-busy.mjs";

const HERE = dirname(fileURLToPath(import.meta.url)), REPO_ROOT = resolve(HERE, "../..");
export const MUSIC_FILE = "music.json", PICKS_FILE = "video-music.json";
export const AUDIO_EXT = [".mp3", ".m4a", ".wav", ".aac", ".flac", ".ogg"];
/** Folders at the repo's root the owner may drop tracks into: moved into the library, never left where git could add them. */
export const DROP_DIRS = ["White-Paper Music", "White Paper Music"];
/**
 * The cut. `seconds`: the longest a white-paper video runs, so a start always leaves that much of the track. `lufs` /
 * `peak`: one loudness for every track. `lead`: how far before the beat the cut begins (the beat's own attack is kept).
 */
export const CLIP = { seconds: 34, lufs: -14, peak: -1.5, lead: 0.03, fade_in: 0.02, fade_out: 0.9 };
const RATE = 11025, HOP = 105, FPS = RATE / HOP;   // 105 samples a frame: 105 frames a second
const round = (n, p = 100) => Math.round(n * p) / p;
const readJson = (p) => { try { return JSON.parse(readFileSync(p, "utf-8")); } catch { return null; } };
const sha = (buf) => createHash("sha256").update(buf).digest("hex");
const today = () => new Date().toISOString().slice(0, 10);
const libraryDir = () => resolve(process.env.VIDEO_LIBRARY_DIR || process.env.COPY_LIBRARY_DIR || join(REPO_ROOT, "library"));
export const musicDir = (libDir = libraryDir()) => join(libDir, "music", "white-paper");
const isAudio = (name) => AUDIO_EXT.includes(extname(name).toLowerCase()) && !name.startsWith(".");

// ── the library ──────────────────────────────────────────────────────────────
export function readLibrary(libDir = libraryDir()) { const j = readJson(join(musicDir(libDir), MUSIC_FILE)); return { schema: 1, tracks: Array.isArray(j?.tracks) ? j.tracks : [] }; }
function writeLibrary(libDir, data) { mkdirSync(musicDir(libDir), { recursive: true }); writeFileSync(join(musicDir(libDir), MUSIC_FILE), JSON.stringify(data, null, 2) + "\n"); return data; }
const tagsOf = (file) => { try { const j = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration:format_tags=title,artist", "-of", "json", file], { encoding: "utf-8" })); const t = Object.fromEntries(Object.entries(j.format?.tags || {}).map(([k, v]) => [k.toLowerCase(), String(v).trim()])); return { seconds: round(Number(j.format?.duration) || 0, 10), title: t.title || "", artist: t.artist || "" }; } catch { return { seconds: 0, title: "", artist: "" }; } };
/** "Artist - Title.mp3" → the two names, where the file's own tags give none. */
export function namesFrom(name) { const stem = basename(name, extname(name)).trim(), m = stem.match(/^(.+?)\s+-\s+(.+)$/); return m ? { artist: m[1].trim(), title: m[2].trim() } : { artist: "", title: stem }; }
/** Tracks dropped in a folder at the repo's root are moved into the library (the same content is never there twice). */
export function adoptMusic(libDir = libraryDir(), fromDirs = resolve(libDir) === resolve(join(REPO_ROOT, "library")) ? DROP_DIRS.map((d) => join(REPO_ROOT, d)) : []) {
  const dir = musicDir(libDir), moved = [];
  for (const from of fromDirs) {
    if (!existsSync(from) || resolve(from) === resolve(dir)) continue;
    for (const name of readdirSync(from).filter(isAudio)) {
      mkdirSync(dir, { recursive: true });
      const src = join(from, name), have = new Set(readdirSync(dir).filter(isAudio).map((n) => sha(readFileSync(join(dir, n)))));
      if (have.has(sha(readFileSync(src)))) { rmSync(src); continue; }
      let to = join(dir, name); for (let i = 2; existsSync(to); i++) to = join(dir, `${basename(name, extname(name))}-${i}${extname(name)}`);
      try { renameSync(src, to); } catch { copyFileSync(src, to); rmSync(src); }
      moved.push(basename(to));
    }
    try { if (!readdirSync(from).filter((n) => n !== ".DS_Store").length) rmSync(from, { recursive: true }); } catch { /* left as it is */ }
  }
  return moved;
}
/** Every audio file in the folder is a track; one whose file is gone is marked so (and kept on record). */
export function syncMusic(libDir = libraryDir()) {
  const dir = musicDir(libDir), data = readLibrary(libDir); if (!existsSync(dir)) return data;
  const byId = new Map(data.tracks.map((t) => [t.id, t])), seen = new Set(); let changed = false;
  for (const name of readdirSync(dir).filter(isAudio).sort()) {
    const id = `m-${sha(readFileSync(join(dir, name))).slice(0, 10)}`; seen.add(id);
    const had = byId.get(id);
    if (had) { if (had.file !== name || had.missing) { had.file = name; delete had.missing; changed = true; } continue; }
    const tags = tagsOf(join(dir, name)), names = namesFrom(name);
    data.tracks.push({ id, file: name, title: tags.title || names.title, artist: tags.artist || names.artist, seconds: tags.seconds, added: today() }); changed = true;
  }
  for (const t of data.tracks) if (!seen.has(t.id) && !t.missing) { t.missing = true; changed = true; }
  return changed ? writeLibrary(libDir, data) : data;
}
/** A track a video may use: its file is there, it has been read, and it is not switched off. */
export const usable = (t) => !!t && !t.missing && !t.off && !!t.clip && typeof t.clip.start === "number";
export const liveTracks = (libDir = libraryDir()) => syncMusic(libDir).tracks.filter(usable);
export const unreadTracks = (libDir = libraryDir()) => syncMusic(libDir).tracks.filter((t) => !t.missing && !t.clip);
const fmt = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
export const trackName = (t) => (t.artist ? `${t.title} — ${t.artist}` : t.title);

// ── listening by rule: where the upbeat stretch begins ───────────────────────
const pcmOf = (file, filter = null) => { const b = execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", file, "-vn", ...(filter ? ["-af", filter] : []), "-ac", "1", "-ar", String(RATE), "-f", "f32le", "pipe:1"], { maxBuffer: 512 * 1024 * 1024 }); return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength - (b.byteLength % 4))); };
/** The mean square of the sound in each frame of `HOP` samples. */
export function envelope(pcm, hop = HOP) { const n = Math.floor(pcm.length / hop), out = new Float64Array(n); for (let i = 0; i < n; i++) { let s = 0; for (let j = i * hop, e = j + hop; j < e; j++) s += pcm[j] * pcm[j]; out[i] = s / hop; } return out; }
const dbOf = (ms) => 10 * Math.log10(ms + 1e-10);
/**
 * Where a track's most upbeat stretch begins (pure). `env` and `low` are the frame energies of the whole sound and of
 * its low end (the kick), `fps` frames a second. Every half second is tried as a start: a stretch scores by how loud
 * it is over `body` seconds against the track's own loud parts, by its QUIETEST two seconds (a stretch that drops away
 * mid-video is no good), and by how much the energy steps up where it begins (the moment a chorus or a drop comes in);
 * a start must leave `length` seconds of track. The best start is then moved onto the strongest beat within `snap`
 * seconds. Returns up to `count` starts at least `apart` seconds from one another, the best first:
 * [{ start, score, loud, floor, rise }].
 */
export function pickStarts({ env, low = env, fps = FPS, length = CLIP.seconds, body = 24, count = 3, apart = 8, snap = 0.4, lead = CLIP.lead }) {
  const dur = env.length / fps; if (dur < length) return [];   // shorter than a video: nothing to cut
  const cum = new Float64Array(env.length + 1); for (let i = 0; i < env.length; i++) cum[i + 1] = cum[i] + env[i];
  const ms = (a, b) => { const i = Math.max(0, Math.round(a * fps)), j = Math.min(env.length, Math.round(b * fps)); return j > i ? (cum[j] - cum[i]) / (j - i) : 0; }, db = (a, b) => dbOf(ms(a, b));
  const halves = []; for (let t = 0; t + 0.5 <= dur; t += 0.5) halves.push(db(t, t + 0.5));
  const ref = [...halves].sort((a, b) => a - b)[Math.floor(halves.length * 0.9)] ?? 0;
  const last = Math.max(0, dur - length - 0.5), tries = [];
  for (let t = 0; t <= last + 1e-9; t += 0.5) {
    const loud = db(t, t + body) - ref; let floor = Infinity; for (let u = t; u + 2 <= t + body + 1e-9; u += 0.5) floor = Math.min(floor, db(u, u + 2) - ref);
    const rise = t < 2 ? 0 : Math.max(0, Math.min(10, db(t, t + 2) - db(t - 2, t)));   // the two seconds after against the two before: sharpest at the very moment a section comes in
    tries.push({ t, loud, floor, rise, score: loud + 0.5 * floor + 0.25 * rise });
  }
  // The beat: where the low end's energy jumps most (a kick), else the whole sound's.
  const jump = (arr, i) => (i > 0 ? Math.max(0, Math.log(1 + 1e4 * arr[i]) - Math.log(1 + 1e4 * arr[i - 1])) : 0);
  const onBeat = (t) => { let best = Math.round(t * fps), top = -1; for (let i = Math.max(1, Math.round((t - snap) * fps)); i <= Math.min(env.length - 1, Math.round((t + snap) * fps)); i++) { const s = jump(low, i) + 0.5 * jump(env, i); if (s > top) { top = s; best = i; } } return Math.max(0, Math.min(last + snap, (best - 1) / fps - lead)); };
  const out = [];
  for (const c of tries.sort((a, b) => b.score - a.score)) { if (out.length >= count) break; if (out.some((o) => Math.abs(o.at - c.t) < apart)) continue; out.push({ at: c.t, start: round(onBeat(c.t)), score: round(c.score), loud: round(c.loud, 10), floor: round(c.floor, 10), rise: round(c.rise, 10) }); }
  return out.map(({ at, ...r }) => r);
}
/** The starts of a file, by rule (no model). */
export function startsOf(file, opts = {}) { return pickStarts({ env: envelope(pcmOf(file)), low: envelope(pcmOf(file, "lowpass=f=160")), ...opts }); }
/** How loud a stretch of a file is: { lufs, peak } (EBU R128, through ffmpeg). */
export function loudnessOf(file, start = 0, seconds = CLIP.seconds) {
  // ffmpeg prints loudnorm's figures on stderr, also when it succeeds.
  const r = spawnSync("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-vn", "-af", `atrim=start=${start}:duration=${seconds},loudnorm=print_format=json`, "-f", "null", "-"], { encoding: "utf-8" });
  const m = String(r.stderr || "").match(/\{[^{}]*"input_i"[^{}]*\}/); if (!m) return { lufs: null, peak: null };
  const j = JSON.parse(m[0]); return { lufs: Number(j.input_i), peak: Number(j.input_tp) };
}
/** The gain, in dB, that brings a stretch to the one loudness every track plays at (its peaks are held by a limiter in the cut). */
export const gainFor = ({ lufs }) => (lufs == null || !Number.isFinite(lufs) ? 0 : round(CLIP.lufs - lufs, 10));
const musicFilter = (start, seconds, gain, pad = false) => `atrim=start=${start}:duration=${round(seconds + 0.05)},asetpts=PTS-STARTPTS,volume=${gain}dB,alimiter=limit=${round(10 ** (CLIP.peak / 20), 1000)}:level=false,afade=t=in:st=0:d=${CLIP.fade_in},afade=t=out:st=${round(Math.max(0, seconds - CLIP.fade_out))}:d=${CLIP.fade_out},aresample=48000,aformat=channel_layouts=stereo${pad ? ",apad" : ""}`;
/** The cut of a track as a video would carry it, as a small file to listen to. */
export function cutClip(file, out, { start, gain = 0, seconds = CLIP.seconds }) {
  mkdirSync(dirname(out), { recursive: true });
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", file, "-vn", "-af", musicFilter(start, seconds, gain), "-c:a", "aac", "-b:a", "128k", out]);
  return out;
}

// ── listening by ear: the check model hears the cut ──────────────────────────
const LISTEN_SCHEMA = { type: "OBJECT", properties: {
  upbeat: { type: "INTEGER" }, mood: { type: "STRING" }, vocals: { type: "STRING", enum: ["none", "some", "throughout"] },
  lyrics: { type: "STRING" }, explicit: { type: "ARRAY", items: { type: "STRING" } }, clean_start: { type: "BOOLEAN" }, watermark: { type: "BOOLEAN" }, watermark_says: { type: "STRING" }, note: { type: "STRING" },
}, required: ["upbeat", "mood", "vocals", "explicit", "clean_start", "watermark"] };
const MARK_SCHEMA = { type: "OBJECT", properties: { watermark: { type: "BOOLEAN" }, says: { type: "STRING" }, times: { type: "ARRAY", items: { type: "NUMBER" } } }, required: ["watermark"] };
const MARK_QUESTION = "This is a whole music track. Music sites put an AUDIO WATERMARK on their preview files: a spoken voice, not part of the song, that says the site's name or a tagline over the music, usually several times. Listen to all of it. watermark: true only when such a spoken voice-over is there (a singer or rapper is not one). says: the words of the watermark as heard, else empty. times: the seconds at which it is heard.";
const LISTEN_QUESTION = "This is a short cut of a music track, to play under a fitness advert that has no voice. Listen to all of it. upbeat: 1 to 10, how energetic and upbeat it is FROM ITS FIRST SECOND (10: driving and lively throughout; 5: pleasant but laid back; 1: slow or sad). mood: three or four plain words. vocals: none, some, or throughout. lyrics: the words that are sung or rapped, as far as they can be made out (empty when there are none). explicit: every swear word, slur, or sexually explicit or drug word you hear in the lyrics, each as heard (an empty list when there is none; be strict, an advert may carry none). clean_start: true when the cut begins on a beat or the start of a phrase, false when it begins in the middle of a word or a note. watermark: true when a spoken voice that is NOT part of the song says a music site's name or tagline over the music (the audio watermark of a preview file), and watermark_says its words; else false and empty. note: one short sentence on anything else that would make it a poor fit under an advert, else empty.";
/** One small call: the check model listens to a cut. */
export async function listenClip(file, { model = CHECK_MODEL, key = loadGeminiKey(), fetchImpl = fetch, question = LISTEN_QUESTION, schema = LISTEN_SCHEMA } = {}) {
  if (!key) throw new Error("GEMINI_KEY not found (.env or environment)");
  const mime = { ".mp3": "audio/mp3", ".m4a": "audio/aac", ".aac": "audio/aac", ".wav": "audio/wav", ".flac": "audio/flac", ".ogg": "audio/ogg" }[extname(file).toLowerCase()] || "audio/mp3";
  const body = { contents: [{ parts: [{ text: question }, { inline_data: { mime_type: mime, data: readFileSync(file).toString("base64") } }] }], generationConfig: { responseMimeType: "application/json", responseSchema: schema, temperature: 0 } };
  const out = await whenGeminiFree(async () => {
    const res = await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, { method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": key }, body: JSON.stringify(body), signal: AbortSignal.timeout(120000) });
    if (!res.ok) throw new Error(`listening to the track failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
    return res.json();
  }, { label: "music listen" });
  const txt = out.candidates?.[0]?.content?.parts?.find((p) => p.text)?.text; if (!txt) throw new Error("listening to the track gave no answer");
  return JSON.parse(txt);
}
/** One small call: is the whole file a watermarked preview? { watermark, says, times }. */
export const listenWhole = (file, opts = {}) => listenClip(file, { ...opts, question: MARK_QUESTION, schema: MARK_SCHEMA });
const clipPath = (libDir, id) => join(musicDir(libDir), "clips", `${id}.m4a`);
/**
 * Read the tracks not read yet (`again`: every one that the owner has not set the start of). For each: the starts by
 * rule, the loudness, the cut written beside the library to listen to, and — with `listen` / `whole` — the check
 * model's ear. The WHOLE file is heard once for a music site's spoken watermark (a preview file, not the licensed
 * download: switched off with the reason until the licensed file takes its place); the CUT is heard for how upbeat
 * it is and for swear words — a cut with one is passed over for the next-best stretch (one more call each), and a
 * track with no clean stretch is switched off. The owner's Switch on stands over either. Returns
 * { read[{ id, title, start, heard, off }], calls, off[] }.
 */
export async function readMusic({ libDir = libraryDir(), again = false, only = null, listen = listenClip, whole = listen ? listenWhole : null, starts = startsOf, loudness = loudnessOf, cut = cutClip, log = () => {} } = {}) {
  adoptMusic(libDir);
  const data = syncMusic(libDir), dir = musicDir(libDir), read = [], off = []; let calls = 0;
  for (const t of data.tracks) {
    if (t.missing || (only && !only.includes(t.id)) || (t.clip && (!again || t.clip.by === "owner"))) continue;
    const file = join(dir, t.file), cands = starts(file);
    if (!cands.length) { log(`  ${trackName(t)}: too short to use (${t.seconds} s; a video can run ${CLIP.seconds} s)`); continue; }
    if (t.off?.by === "check" && whole && listen) delete t.off;   // the check's own verdict is given again only when the check runs
    let mark = null; if (whole) { calls++; mark = await whole(file); }
    let chosen = null, heard = null; const dirty = [];
    for (const c of cands) {
      const loud = loudness(file, c.start, CLIP.seconds), gain = gainFor(loud);
      cut(file, clipPath(libDir, t.id), { start: c.start, gain });
      if (listen) { calls++; heard = await listen(clipPath(libDir, t.id)); }
      const words = (heard?.explicit || []).map((w) => String(w).trim()).filter(Boolean);
      if (!words.length) { chosen = { ...c, ...loud, gain }; break; }
      dirty.push({ start: c.start, words }); log(`  ${trackName(t)}: the stretch from ${fmt(c.start)} has ${words.join(", ")} in its lyrics: passed over`);
      chosen = chosen || { ...c, ...loud, gain, explicit: words };
    }
    const clean = !chosen.explicit, marked = mark?.watermark === true || heard?.watermark === true, says = String(mark?.says || heard?.watermark_says || "").trim().slice(0, 120);
    if (!clean) cut(file, clipPath(libDir, t.id), { start: chosen.start, gain: chosen.gain });
    t.clip = { start: chosen.start, seconds: CLIP.seconds, lufs: chosen.lufs, peak: chosen.peak, gain: chosen.gain, score: chosen.score, by: "rule", read: today(), others: cands.filter((c) => c.start !== chosen.start).map((c) => c.start) };
    if (heard || mark) t.heard = { upbeat: heard?.upbeat ?? null, mood: heard?.mood || "", vocals: heard?.vocals || "", lyrics: String(heard?.lyrics || "").slice(0, 400), clean_start: heard?.clean_start !== false, note: heard?.note || "", explicit: clean ? [] : chosen.explicit, watermark: marked ? says || "a spoken voice over the music" : null };
    if (!t.allowed) {
      if (marked) t.off = { reason: `a spoken watermark is over the music${says ? ` ("${says}")` : ""}: this is a music site's preview file, not the licensed download. Put the licensed file in the folder in its place`, by: "check", kind: "watermark", on: today() };
      else if (!clean) t.off = { reason: `swear words in every stretch tried (${[...new Set(dirty.flatMap((d) => d.words))].join(", ")}): an advert may carry none`, by: "check", kind: "explicit", on: today() };
      if (t.off) off.push(t.id);
    }
    writeLibrary(libDir, data);
    read.push({ id: t.id, title: trackName(t), start: t.clip.start, heard: t.heard || null, off: !!t.off });
    log(`  ${trackName(t)}: from ${fmt(t.clip.start)} (${t.clip.lufs ?? "?"} LUFS, ${t.clip.gain} dB)${heard ? ` · upbeat ${t.heard.upbeat}/10 · ${t.heard.mood} · vocals ${t.heard.vocals}` : ""}${t.off ? ` · switched off: ${t.off.reason}` : ""}`);
  }
  return { read, calls, off };
}
/** The owner's word on a track: switched off with a reason (never deleted), or on again (standing over the check). */
export function switchTrack(libDir, id, { on, reason = "" }) {
  const data = syncMusic(libDir), t = data.tracks.find((x) => x.id === id); if (!t) throw new Error(`no track "${id}"`);
  if (on) { delete t.off; t.allowed = true; } else { if (!String(reason).trim()) throw new Error("say why this track is switched off"); t.off = { reason: String(reason).trim().slice(0, 200), by: "owner", on: today() }; }
  writeLibrary(libDir, data); return t;
}
/** The owner's own start for a track's cut, in seconds: kept over the rule's, and the cut to listen to is made again. */
export function setStart(libDir, id, at, { loudness = loudnessOf, cut = cutClip } = {}) {
  const data = syncMusic(libDir), t = data.tracks.find((x) => x.id === id); if (!t) throw new Error(`no track "${id}"`);
  if (t.missing) throw new Error(`${trackName(t)}: its file is gone`);
  const start = Number(at); if (!Number.isFinite(start) || start < 0) throw new Error("the start is a number of seconds from the track's beginning");
  if (start > Math.max(0, t.seconds - 10)) throw new Error(`the start must leave at least 10 seconds of the track (it is ${fmt(t.seconds)} long)`);
  const file = join(musicDir(libDir), t.file), loud = loudness(file, start, CLIP.seconds), gain = gainFor(loud);
  cut(file, clipPath(libDir, id), { start: round(start), gain });
  t.clip = { ...(t.clip || {}), start: round(start), seconds: CLIP.seconds, ...loud, gain, by: "owner", read: today() };
  writeLibrary(libDir, data); return t;
}

// ── the beat ─────────────────────────────────────────────────────────────────
/**
 * The beats of a stretch of a track (pure), so a white-paper video's sheets can change ON the beat (2026-12-01).
 * `env` / `low`: frame energies of the whole sound and of its low end; `from`: where the stretch begins, in seconds;
 * the answer's times count from there. The tempo is the lag at which the beat's own pattern repeats best (70 to 180
 * beats a minute, a little weight toward 120), made finer over two, four and eight beats — one frame's error in one
 * beat is a quarter of a second of drift by the end of a video. Then each beat is stepped from the one before and
 * pulled half-way onto the nearest real hit, so a track that breathes is followed. { bpm, beats[] }.
 */
export function beatTimes({ env, low = env, fps = FPS, from = 0, seconds = CLIP.seconds }) {
  const i0 = Math.max(1, Math.round(from * fps)), i1 = Math.min(env.length, Math.round((from + seconds) * fps)), n = i1 - i0; if (n < fps * 4) return { bpm: null, beats: [] };
  const jump = (arr, i) => Math.max(0, Math.log(1 + 1e4 * arr[i]) - Math.log(1 + 1e4 * arr[i - 1])), o = new Float64Array(n); let mean = 0;
  for (let k = 0; k < n; k++) { o[k] = jump(low, i0 + k) + 0.5 * jump(env, i0 + k); mean += o[k] / n; }
  const ac = (L) => { let s = 0; const m = n - L; if (m < 8) return -1; for (let k = 0; k < m; k++) s += o[k] * o[k + L]; return s / m; };
  let lag = 0, top = -1; for (let L = Math.round(fps * 60 / 180); L <= Math.round(fps * 60 / 70); L++) { const bpm = 60 * fps / L, s = ac(L) * Math.exp(-0.5 * (Math.log2(bpm / 120) / 0.7) ** 2); if (s > top) { top = s; lag = L; } }
  let period = lag; for (const mult of [2, 4, 8]) { const c = Math.round(period * mult); let bt = c, tp = -1; for (let L = c - 2; L <= c + 2; L++) { const s = ac(L); if (s > tp) { tp = s; bt = L; } } if (tp > 0) period = bt / mult; }
  const near = (p, w) => { let m = -1, v = 0; for (let k = Math.max(0, Math.round(p - w)); k <= Math.min(n - 1, Math.round(p + w)); k++) if (o[k] > v) { v = o[k]; m = k; } return v > 2 * mean ? m : -1; };
  const beats = []; let t = Math.max(0, near(0.08 * fps, 0.1 * fps));
  while (t < n) { beats.push(round(t / fps, 1000)); const p = t + period, hit = near(p, 0.06 * fps); t = hit < 0 ? p : 0.5 * p + 0.5 * hit; }
  return { bpm: round(60 * fps / period, 10), beats };
}
/** The beats of a track's own cut, worked out once and kept with the track (again when its start is moved). */
export function beatsFor(libDir, track) {
  const data = readLibrary(libDir), t = data.tracks.find((x) => x.id === track.id); if (!t?.clip) return [];
  if (Array.isArray(t.clip.beats) && t.clip.beats_from === t.clip.start) return t.clip.beats;
  try { const file = join(musicDir(libDir), t.file), b = beatTimes({ env: envelope(pcmOf(file)), low: envelope(pcmOf(file, "lowpass=f=160")), from: t.clip.start }); t.clip.beats = b.beats; t.clip.bpm = b.bpm; t.clip.beats_from = t.clip.start; writeLibrary(libDir, data); return b.beats; } catch { return []; }
}
/**
 * Where one sheet's clip is cut so the change to the next lands on a beat (pure). `at`: where the clip starts in the
 * video; `to`: how long it would be kept; `lo` / `hi`: the shortest and longest it may be kept (the sheet has gone,
 * the clip has not run out); the change is seen at the middle of the fade, `fade / 2` before the clip ends. The beat
 * nearest the change as it stands is taken when the clip can be kept to it: { to, beat } — else { to, beat: null }.
 */
export function onBeatCut({ at, to, lo, hi, fade = 0, beats = [] }) {
  const want = at + to - fade / 2; let best = null;
  for (const b of beats) { const len = b - at + fade / 2; if (len < lo - 1e-6 || len > hi + 1e-6) continue; if (best == null || Math.abs(b - want) < Math.abs(best - want)) best = b; }
  return best == null ? { to, beat: null } : { to: round(best - at + fade / 2, 1000), beat: best };
}

// ── rotation ─────────────────────────────────────────────────────────────────
const picksOf = (outDir) => { const j = readJson(join(outDir, PICKS_FILE)); return j && typeof j.picks === "object" && j.picks ? j.picks : {}; };
/** How often each track has gone under this gym's videos: every batch's picks (never a folder set aside). */
export function musicUsed(gymDir, { except = null } = {}) {
  const root = join(gymDir, "outputs"), used = {}; if (!existsSync(root)) return used;
  for (const name of readdirSync(root)) { if (name.startsWith("_") || name.startsWith(".")) continue; const dir = join(root, name); if (except && resolve(dir) === resolve(except)) continue; try { if (!statSync(dir).isDirectory()) continue; } catch { continue; } for (const p of Object.values(picksOf(dir))) if (p?.id) used[p.id] = (used[p.id] || 0) + 1; }
  return used;
}
/** The next track: the one used least, then the library's order (pure). */
export function pickTrack(tracks, used = {}) { return tracks.map((t, i) => ({ t, i, n: used[t.id] || 0 })).sort((a, b) => a.n - b.n || a.i - b.i)[0]?.t || null; }
/**
 * The track of one video of a batch (`key`: its script, and its coach when a coach fronts it): the batch's own choice
 * while that track can still be used, else the track this gym has used least — kept in the batch at once. Null when
 * the library has no track ready (the video then keeps the room's own sound, as before).
 */
export function musicFor({ gymDir, outDir, key, libDir = libraryDir() }) {
  const tracks = liveTracks(libDir); if (!tracks.length) return null;
  const picks = picksOf(outDir), had = picks[key] && tracks.find((t) => t.id === picks[key].id);
  let t = had;
  if (!t) {
    const used = musicUsed(gymDir, { except: outDir }); for (const [k, p] of Object.entries(picks)) if (k !== key && p?.id) used[p.id] = (used[p.id] || 0) + 1;
    t = pickTrack(tracks, used); picks[key] = { id: t.id, title: t.title, artist: t.artist, at: new Date().toISOString() };
    mkdirSync(outDir, { recursive: true }); writeFileSync(join(outDir, PICKS_FILE), JSON.stringify({ picks }, null, 2) + "\n");
  }
  return { id: t.id, title: t.title, artist: t.artist, file: join(musicDir(libDir), t.file), start: t.clip.start, gain: t.clip.gain ?? 0, beats: beatsFor(libDir, t) };
}
/** The owner's own choice of track for one video of a batch (a later run cuts it in). */
export function setPick({ outDir, key, id, libDir = libraryDir() }) {
  const t = liveTracks(libDir).find((x) => x.id === id); if (!t) throw new Error("that track is not in the library, or is switched off");
  const picks = picksOf(outDir); picks[key] = { id: t.id, title: t.title, artist: t.artist, at: new Date().toISOString(), by: "owner" };
  mkdirSync(outDir, { recursive: true }); writeFileSync(join(outDir, PICKS_FILE), JSON.stringify({ picks }, null, 2) + "\n"); return picks[key];
}

// ── the cut ──────────────────────────────────────────────────────────────────
const durationOf = (file) => Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], { encoding: "utf-8" }).trim()) || 0;
/**
 * The track laid under a finished video, in place of its own sound: from the track's start for as long as the video
 * runs, at the one loudness, faded out at the end. The picture is copied, not encoded again. `video` is replaced.
 */
export function layMusic({ video, music }) {
  const seconds = durationOf(video), tmp = video.replace(/\.mp4$/, ".music.mp4");
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", video, "-i", music.file, "-filter_complex", `[1:a]${musicFilter(music.start, seconds, music.gain ?? 0, true)}[a]`, "-map", "0:v", "-map", "[a]", "-c:v", "copy", "-c:a", "aac", "-b:a", "160k", "-t", String(round(seconds, 1000)), "-movflags", "+faststart", tmp]);
  renameSync(tmp, video);
  return { id: music.id, title: music.title, artist: music.artist, from: music.start };
}

// ── under a voice ────────────────────────────────────────────────────────────
/**
 * Music UNDER a spoken video (2026-12-01, the owner's "go for all": talking and exercise videos): the track plays
 * quietly beneath the voice — `BED.under` dB below its white-paper loudness when nobody speaks (a move done in
 * silence, the gap between two lines) and pressed down further while someone does (`sidechaincompress`, keyed by the
 * video's own sound), so the words stay clear. The video's sound is kept; the picture is copied. `video` is replaced.
 */
export const BED = { under: 12, threshold: 0.02, ratio: 6, attack: 20, release: 350 };
export function bedMusic({ video, music }) {
  const seconds = durationOf(video), tmp = video.replace(/\.mp4$/, ".music.mp4");
  const chain = `[1:a]${musicFilter(music.start, seconds, round((music.gain ?? 0) - BED.under, 10), true)}[m];[0:a]aresample=48000,aformat=channel_layouts=stereo,asplit[v][k];[m][k]sidechaincompress=threshold=${BED.threshold}:ratio=${BED.ratio}:attack=${BED.attack}:release=${BED.release}[d];[v][d]amix=inputs=2:duration=first:normalize=0,alimiter=limit=${round(10 ** (CLIP.peak / 20), 1000)}:level=false[a]`;
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", video, "-i", music.file, "-filter_complex", chain, "-map", "0:v", "-map", "[a]", "-c:v", "copy", "-c:a", "aac", "-b:a", "160k", "-t", String(round(seconds, 1000)), "-movflags", "+faststart", tmp]);
  renameSync(tmp, video);
  return { id: music.id, title: music.title, artist: music.artist, from: music.start, under: true };
}

// ── CLI ──────────────────────────────────────────────────────────────────────
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values: a } = parseArgs({ options: { list: { type: "boolean" }, read: { type: "boolean" }, again: { type: "boolean" }, "no-listen": { type: "boolean" }, off: { type: "string" }, on: { type: "string" }, reason: { type: "string" }, start: { type: "string" }, at: { type: "string" } } });
  const lib = libraryDir();
  try {
    if (a.read) { const moved = adoptMusic(lib); if (moved.length) console.log(`moved into the library: ${moved.join(", ")}`); const r = await readMusic({ libDir: lib, again: !!a.again, listen: a["no-listen"] ? null : listenClip, log: console.log }); console.log(`${r.read.length} track(s) read · ${r.calls} check call(s)${r.off.length ? ` · ${r.off.length} switched off` : ""}`); }
    else if (a.off) { switchTrack(lib, a.off, { on: false, reason: a.reason }); console.log("switched off"); }
    else if (a.on) { switchTrack(lib, a.on, { on: true }); console.log("switched on"); }
    else if (a.start) { const t = setStart(lib, a.start, a.at); console.log(`${trackName(t)}: from ${fmt(t.clip.start)}`); }
    else { adoptMusic(lib); for (const t of syncMusic(lib).tracks) console.log(`${t.id}  ${trackName(t)}  ${fmt(t.seconds)}  ${t.missing ? "file gone" : t.off ? `off (${t.off.reason})` : t.clip ? `from ${fmt(t.clip.start)}${t.clip.by === "owner" ? " (yours)" : ""}${t.heard ? ` · upbeat ${t.heard.upbeat}/10 · ${t.heard.mood}` : ""}` : "not read yet"}`); }
  } catch (e) { console.error(e.message); process.exit(1); }
}
