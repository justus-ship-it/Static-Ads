// video-music.test.mjs — the music under white-paper videos (VM1–VM4). No model call: the listening passes are fakes;
// the tracks are made here with ffmpeg, and finding the upbeat stretch, the loudness and the cut are real.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { CLIP, DROP_DIRS, PICKS_FILE, musicDir, namesFrom, adoptMusic, syncMusic, readLibrary, usable, liveTracks, unreadTracks, trackName, pickStarts, startsOf, loudnessOf, gainFor, readMusic, switchTrack, setStart, musicUsed, pickTrack, musicFor, setPick, layMusic, beatTimes, onBeatCut, beatsFor, bedMusic, BED } from "./video-music.mjs";

const ffmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
const ffm = (args) => execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args]);
/** A track: `quiet` seconds of a soft tone, then a loud beat (a kick twice a second) up to `seconds`. `hz` tells two tracks apart. */
const track = (out, { quiet = 8, seconds = 60, hz = 440 } = {}) => ffm(["-f", "lavfi", "-i", `aevalsrc='if(lt(t,${quiet}),0.02*sin(2*PI*${hz}*t),0.7*sin(2*PI*70*t)*exp(-9*mod(t-${quiet},0.5))+0.25*sin(2*PI*${hz}*t))':s=44100:d=${seconds}`, "-ac", "2", "-c:a", "libmp3lame", "-b:a", "128k", out]);
const lib = () => mkdtempSync(join(tmpdir(), "vm-lib-"));
const heardClean = { upbeat: 8, mood: "bright driving", vocals: "none", lyrics: "", explicit: [], clean_start: true, watermark: false, note: "" };

test("VM1 the library: the tracks are the audio files in one shared folder, told by their content; files dropped at the repo's root are moved in, never twice; a track is used only once it is read and while it is on; switched off with a reason, never deleted", (t) => {
  if (!ffmpeg) return t.skip("ffmpeg is not installed");
  const L = lib(), drop = mkdtempSync(join(tmpdir(), "vm-drop-"));
  try {
    assert.deepEqual(DROP_DIRS, ["White-Paper Music", "White Paper Music"]);
    assert.deepEqual([namesFrom("Rex Banner - New Money.mp3"), namesFrom("untitled.wav")], [{ artist: "Rex Banner", title: "New Money" }, { artist: "", title: "untitled" }]);
    assert.deepEqual(syncMusic(L).tracks, [], "no folder yet: no track, nothing written");
    track(join(drop, "Some Band - Fast One.mp3"), { hz: 440 }); track(join(drop, "Other - Slow One.mp3"), { hz: 520 }); writeFileSync(join(drop, "notes.txt"), "x");
    // A test library never reaches for the real drop folders by itself.
    assert.deepEqual(adoptMusic(L), []);
    assert.deepEqual(adoptMusic(L, [drop]).sort(), ["Other - Slow One.mp3", "Some Band - Fast One.mp3"]);
    assert.deepEqual(readdirSync(drop), ["notes.txt"], "the tracks left the drop folder; what is not music stays");
    track(join(drop, "copy.mp3"), { hz: 440 }); assert.deepEqual(adoptMusic(L, [drop]), [], "the same content is not there twice"); assert.equal(existsSync(join(drop, "copy.mp3")), false);
    const tracks = syncMusic(L).tracks;
    assert.deepEqual(tracks.map((x) => [/^m-[0-9a-f]{10}$/.test(x.id), x.title, x.artist, x.seconds > 59 && x.seconds < 61]), [[true, "Slow One", "Other", true], [true, "Fast One", "Some Band", true]]);
    assert.equal(trackName(tracks[0]), "Slow One — Other");
    assert.deepEqual([unreadTracks(L).length, liveTracks(L).length], [2, 0], "not read yet: no video uses it");
    // Read by hand here: a cut makes it usable.
    const data = readLibrary(L); data.tracks[0].clip = { start: 8, gain: -3 }; data.tracks[1].clip = { start: 8, gain: -3 }; writeFileSync(join(musicDir(L), "music.json"), JSON.stringify(data));
    assert.deepEqual(liveTracks(L).map((x) => x.title), ["Slow One", "Fast One"]);
    assert.throws(() => switchTrack(L, tracks[0].id, { on: false }), /say why/);
    switchTrack(L, tracks[0].id, { on: false, reason: "too slow" });
    assert.deepEqual([liveTracks(L).map((x) => x.title), readLibrary(L).tracks[0].off.by, usable(readLibrary(L).tracks[0])], [["Fast One"], "owner", false]);
    switchTrack(L, tracks[0].id, { on: true }); assert.deepEqual([liveTracks(L).length, readLibrary(L).tracks[0].allowed], [2, true]);
    // A file taken out of the folder: kept on record, never used.
    rmSync(join(musicDir(L), "Other - Slow One.mp3"));
    assert.deepEqual([syncMusic(L).tracks.map((x) => !!x.missing), liveTracks(L).map((x) => x.title)], [[true, false], ["Fast One"]]);
    assert.throws(() => switchTrack(L, "m-0000000000", { on: true }), /no track/);
  } finally { rmSync(L, { recursive: true, force: true }); rmSync(drop, { recursive: true, force: true }); }
});

test("VM2 where the upbeat stretch begins, by rule: the loudest stretch that never drops away, starting where the energy steps up, on a beat; a start always leaves a whole video's worth of track; the gain brings every track to one loudness", (t) => {
  // Pure: a soft intro for 20 s, a loud beat to 60 s, a breakdown to 70 s, then the beat again, a little softer, to 120 s. 100 frames a second.
  const fps = 100, env = new Float64Array(120 * fps), at = (s) => Math.round(s * fps);
  for (let i = 0; i < env.length; i++) { const s = i / fps, k = s >= 20 && s < 60 ? 1 : s >= 70 ? 0.5 : 0; env[i] = k ? k * (i % 50 < 6 ? 0.5 : 0.08) : 0.0008; }
  const starts = pickStarts({ env, fps });
  assert.equal(starts.length, 3);
  assert.ok(Math.abs(starts[0].start - (20 - 0.01 - CLIP.lead)) < 0.03, `the best start is where the beat comes in (20 s): ${starts[0].start}`);
  assert.ok(starts[0].rise > 6 && starts[0].floor > -3, "the energy steps up there and never drops away over the stretch");
  assert.ok(starts.every((s) => s.start <= 120 - CLIP.seconds), "every start leaves a whole video's worth of track");
  assert.ok(starts.slice(1).every((s) => Math.abs(s.start - starts[0].start) >= 7.5), "the others are other stretches");
  // A stretch that runs into the breakdown scores under one that does not.
  const into = pickStarts({ env, fps, count: 200, apart: 0.4 }).find((s) => Math.abs(s.start - 44) < 0.6), clear = pickStarts({ env, fps, count: 200, apart: 0.4 }).find((s) => Math.abs(s.start - 72) < 0.6);
  assert.ok(into && clear && into.score < clear.score && into.floor < -10, "a stretch that drops away mid-video is passed over");
  // A track shorter than a video: nothing to cut.
  assert.deepEqual(pickStarts({ env: env.slice(0, at(20)), fps }), []);
  assert.deepEqual([gainFor({ lufs: -8 }), gainFor({ lufs: -20.4 }), gainFor({ lufs: null })], [-6, 6.4, 0]);
  if (!ffmpeg) return;
  const d = mkdtempSync(join(tmpdir(), "vm-")), f = join(d, "t.mp3");
  try {
    track(f, { quiet: 8, seconds: 60 });
    const s = startsOf(f)[0]; assert.ok(s.start > 7.5 && s.start < 8.1, `a real file: the cut begins as the beat comes in at 8 s (${s.start})`);
    const loud = loudnessOf(f, s.start, 20), soft = loudnessOf(f, 0, 6);
    assert.ok(Number.isFinite(loud.lufs) && Number.isFinite(loud.peak) && loud.lufs > soft.lufs + 15, "the loudness of a stretch, measured");
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("VM3 reading a track: the starts by rule, then the check model's ear — a preview file with a spoken watermark is switched off with the reason, a cut with a swear word is passed over for the next stretch, a track with none clean is switched off; the owner's Switch on and the owner's own start stand over the check", async (t) => {
  if (!ffmpeg) return t.skip("ffmpeg is not installed");
  const L = lib(), dir = musicDir(L); mkdirSync(dir, { recursive: true });
  try {
    for (const [n, hz] of [["A - Clean.mp3", 440], ["B - Marked.mp3", 520], ["C - Rude Once.mp3", 600], ["D - Rude Always.mp3", 680]]) track(join(dir, n), { hz });
    const cands = [{ start: 8, score: 1 }, { start: 30, score: 0.5 }, { start: 20, score: 0.2 }], cuts = [], heard = [], wholes = [];
    const starts = () => cands, loudness = () => ({ lufs: -9, peak: -0.2 }), cut = (file, out, o) => { cuts.push({ file, start: o.start, gain: o.gain }); mkdirSync(join(dir, "clips"), { recursive: true }); writeFileSync(out, "x"); };
    const title = () => { const c = cuts[cuts.length - 1]; return /Clean/.test(c.file) ? "A" : /Marked/.test(c.file) ? "B" : /Once/.test(c.file) ? "C" : "D"; };
    const listen = async () => { const k = title(), c = cuts[cuts.length - 1]; heard.push([k, c.start]); return { ...heardClean, explicit: k === "D" || (k === "C" && c.start === 8) ? ["damn"] : [] }; };
    const whole = async (file) => { wholes.push(file); return /Marked/.test(file) ? { watermark: true, says: "Somesite dot com", times: [5, 25] } : { watermark: false }; };
    const logs = [], r = await readMusic({ libDir: L, listen, whole, starts, loudness, cut, log: (m) => logs.push(m) });
    const by = Object.fromEntries(readLibrary(L).tracks.map((x) => [x.title, x]));
    assert.deepEqual([r.read.length, r.calls, r.off.length, wholes.length], [4, 4 + 1 + 1 + 2 + 3, 2, 4], "the whole file heard once a track; the cut once, and once more for each stretch passed over");
    assert.deepEqual([by.Clean.clip.start, by.Clean.clip.gain, by.Clean.clip.by, by.Clean.clip.others, by.Clean.off, by.Clean.heard.upbeat, by.Clean.heard.watermark], [8, -5, "rule", [30, 20], undefined, 8, null]);
    assert.deepEqual([by.Marked.off.kind, by.Marked.off.by, /a spoken watermark is over the music \("Somesite dot com"\): this is a music site's preview file, not the licensed download/.test(by.Marked.off.reason), by.Marked.heard.watermark], ["watermark", "check", true, "Somesite dot com"]);
    assert.deepEqual([by["Rude Once"].clip.start, by["Rude Once"].off, by["Rude Once"].heard.explicit], [30, undefined, []], "the first stretch had a swear word: the next one is the cut");
    assert.deepEqual([by["Rude Always"].off.kind, /swear words in every stretch tried \(damn\)/.test(by["Rude Always"].off.reason), by["Rude Always"].heard.explicit], ["explicit", true, ["damn"]]);
    assert.deepEqual(liveTracks(L).map((x) => x.title), ["Clean", "Rude Once"]);
    assert.ok(logs.some((m) => /Rude Once — C: the stretch from 0:08 has damn in its lyrics: passed over/.test(m)));
    // Nothing unread: a second read does nothing.
    assert.deepEqual((await readMusic({ libDir: L, listen, whole, starts, loudness, cut })).read, []);
    // His Switch on stands over the check, also when everything is read again; his own start is never moved.
    switchTrack(L, by.Marked.id, { on: true });
    assert.throws(() => setStart(L, by.Clean.id, 55, { loudness, cut }), /must leave at least 10 seconds/);
    assert.throws(() => setStart(L, by.Clean.id, "soon", { loudness, cut }), /a number of seconds/);
    setStart(L, by.Clean.id, 12.5, { loudness, cut });
    const again = await readMusic({ libDir: L, again: true, listen, whole, starts, loudness, cut });
    const now = Object.fromEntries(readLibrary(L).tracks.map((x) => [x.title, x]));
    assert.deepEqual([again.read.map((x) => x.title).sort(), now.Clean.clip.start, now.Clean.clip.by, now.Marked.off, now["Rude Always"].off.kind], [["Marked — B", "Rude Always — D", "Rude Once — C"], 12.5, "owner", undefined, "explicit"]);
    // No listening (the model cannot be reached, or --no-listen): the rule's cut alone, nothing switched off.
    track(join(dir, "E - Unheard.mp3"), { hz: 760 });
    const quiet = await readMusic({ libDir: L, listen: null, starts, loudness, cut });
    assert.deepEqual([quiet.calls, quiet.read.map((x) => [x.title, x.start, x.heard, x.off])], [0, [["Unheard — E", 8, null, false]]]);
  } finally { rmSync(L, { recursive: true, force: true }); }
});

test("VM4 rotation and the cut: a video takes the track this gym has used least, then the library's order; the batch keeps its choice, so a re-run sounds the same; a track switched off is replaced; the track is laid under the video from its start, at one loudness, faded out, the picture not encoded again", (t) => {
  if (!ffmpeg) return t.skip("ffmpeg is not installed");
  const L = lib(), dir = musicDir(L), d = mkdtempSync(join(tmpdir(), "vm-gym-")), g = join(d, "brands", "g"), out = (b) => join(g, "outputs", b); mkdirSync(dir, { recursive: true });
  try {
    assert.equal(musicFor({ gymDir: g, outDir: out("b1"), key: "p-1", libDir: L }), null, "no track ready: no music, and nothing written");
    assert.equal(existsSync(join(out("b1"), PICKS_FILE)), false);
    for (const [n, hz] of [["A - One.mp3", 440], ["B - Two.mp3", 520], ["C - Three.mp3", 600]]) track(join(dir, n), { hz, quiet: 4, seconds: 50 });
    const data = syncMusic(L); for (const x of data.tracks) x.clip = { start: 4, gain: gainFor(loudnessOf(join(dir, x.file), 4, 30)) }; writeFileSync(join(dir, "music.json"), JSON.stringify(data));
    const ids = Object.fromEntries(data.tracks.map((x) => [x.title, x.id]));
    assert.equal(pickTrack(data.tracks, { [ids.One]: 2, [ids.Two]: 1, [ids.Three]: 1 }).title, "Two", "the least used, then the library's order");
    // A batch of three white-paper videos: three different tracks; the fourth comes round again.
    const first = ["p-1", "p-2", "p-3", "p-4"].map((key) => musicFor({ gymDir: g, outDir: out("b1"), key, libDir: L }));
    assert.deepEqual(first.map((m) => m.title), ["One", "Two", "Three", "One"]);
    assert.deepEqual([first[0].file, first[0].start, typeof first[0].gain], [join(dir, "A - One.mp3"), 4, "number"]);
    assert.ok(first[0].beats.length > 50 && first[0].beats.every((x, i) => Math.abs(x - (0.03 + i * 0.5)) < 0.04), "the track's beats come with it (a kick twice a second), worked out once and kept");
    assert.deepEqual(readLibrary(L).tracks[0].clip.beats, first[0].beats);
    assert.deepEqual(["p-1", "p-2"].map((key) => musicFor({ gymDir: g, outDir: out("b1"), key, libDir: L }).title), ["One", "Two"], "a re-run keeps the batch's choice");
    assert.deepEqual(musicUsed(g), { [ids.One]: 2, [ids.Two]: 1, [ids.Three]: 1 });
    // The next batch starts with what the gym has used least; a folder set aside is not counted.
    mkdirSync(out("_discarded/x"), { recursive: true }); writeFileSync(join(out("_discarded"), PICKS_FILE), JSON.stringify({ picks: { z: { id: ids.Two } } }));
    assert.deepEqual(["p-9", "p-8"].map((key) => musicFor({ gymDir: g, outDir: out("b2"), key, libDir: L }).title), ["Two", "Three"]);
    // A track switched off: the video that had it gets the next one; the others keep theirs.
    switchTrack(L, ids.One, { on: false, reason: "tired of it" });
    assert.deepEqual(["p-1", "p-2"].map((key) => musicFor({ gymDir: g, outDir: out("b1"), key, libDir: L }).title), ["Two", "Two"]);
    // The owner's own choice for one video.
    assert.throws(() => setPick({ outDir: out("b1"), key: "p-2", id: ids.One, libDir: L }), /switched off/);
    setPick({ outDir: out("b1"), key: "p-2", id: ids.Three, libDir: L });
    assert.equal(musicFor({ gymDir: g, outDir: out("b1"), key: "p-2", libDir: L }).title, "Three");
    // The cut: a 12 s video with a hum for its sound.
    const video = join(d, "v.mp4"); ffm(["-f", "lavfi", "-i", "color=c=gray:s=180x320:r=24:d=12", "-f", "lavfi", "-i", "sine=frequency=200:duration=12", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", video]);
    const probe = (f, e) => execFileSync("ffprobe", ["-v", "error", "-show_entries", e, "-of", "csv=p=0", f], { encoding: "utf-8" }).trim();
    const frames = probe(video, "stream=nb_frames").split("\n")[0], m = first[1], laid = layMusic({ video, music: m });
    assert.deepEqual(laid, { id: m.id, title: "Two", artist: "B", from: 4 });
    assert.equal(probe(video, "stream=nb_frames").split("\n")[0], frames, "the picture is the same frames");
    assert.ok(Math.abs(Number(probe(video, "format=duration")) - 12) < 0.15, "as long as the video was");
    assert.equal(existsSync(video.replace(/\.mp4$/, ".music.mp4")), false);
    const body = loudnessOf(video, 1, 9), tail = loudnessOf(video, 11.8, 0.2);
    assert.ok(Math.abs(body.lufs - CLIP.lufs) < 2 && body.peak <= CLIP.peak + 0.6, `every track plays at one loudness (${body.lufs} LUFS, peak ${body.peak})`);
    assert.ok(!Number.isFinite(tail.lufs) || tail.lufs < body.lufs - 12, "faded out at the end");
  } finally { rmSync(L, { recursive: true, force: true }); rmSync(d, { recursive: true, force: true }); }
});

test("VM5 the sheets change on the beat (2026-12-01): the beats of a track's cut are found — the tempo, made fine enough not to drift over a video, each beat pulled onto the real hit; a sheet's clip is kept a little shorter or longer so the next sheet comes up on a beat, never before its own sheet has gone and never past the clip's end; no beat in reach: the cut is as it was", (t) => {
  // A beat every 0.48 s (125 a minute) for 40 s, after 3 s of quiet: not a whole number of frames, so a coarse tempo would drift.
  const fps = 105, env = new Float64Array(43 * fps).fill(0.0005), period = 0.48;
  for (let b = 3; b < 43; b += period) { const i = Math.round(b * fps); for (let k = 0; k < 5 && i + k < env.length; k++) env[i + k] = 0.6 - 0.1 * k; }
  const got = beatTimes({ env, fps, from: 3 - 0.03, seconds: 34 });
  assert.ok(Math.abs(got.bpm - 125) < 1, `the tempo: ${got.bpm}`);
  assert.ok(got.beats.length >= 68 && got.beats.length <= 72, `a beat for each hit: ${got.beats.length}`);
  assert.ok(got.beats.every((x, i) => Math.abs(x - (0.03 + i * period)) < 0.03), "no drift from the first beat to the last");
  assert.deepEqual(beatTimes({ env: env.slice(0, 2 * fps), fps }), { bpm: null, beats: [] }, "too short to have a beat");
  // The cut: the change is seen at the middle of the fade; the nearest beat the clip can be kept to is taken.
  const beats = [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5, 5.5, 6, 6.5, 7];
  assert.deepEqual(onBeatCut({ at: 0, to: 3.3, lo: 3.0, hi: 3.9, fade: 0.25, beats }), { to: 3.125, beat: 3 }, "kept a little shorter: the change lands on the beat at 3 s");
  assert.deepEqual(onBeatCut({ at: 2.875, to: 3.3, lo: 3.0, hi: 3.9, fade: 0.25, beats }), { to: 3.25, beat: 6 }, "the next clip starts where the last ended, less the fade");
  assert.deepEqual(onBeatCut({ at: 0, to: 3.3, lo: 3.2, hi: 3.3, fade: 0.25, beats }), { to: 3.3, beat: null }, "no beat the clip can be kept to: as it was");
  assert.deepEqual(onBeatCut({ at: 0, to: 3.3, lo: 3.0, hi: 3.9, fade: 0.25, beats: [] }), { to: 3.3, beat: null });
});

test("VM6 music under a voice (2026-12-01): on a spoken video the track plays quietly beneath the video's own sound — heard where nobody speaks, pressed down while someone does, the voice as loud as it was; the picture is not encoded again", (t) => {
  if (!ffmpeg) return t.skip("ffmpeg is not installed");
  const d = mkdtempSync(join(tmpdir(), "vm-bed-"));
  try {
    const tr = join(d, "t.mp3"); track(tr, { quiet: 0, seconds: 40 });
    const music = { id: "m-0123456789", title: "Fast One", artist: "Some Band", file: tr, start: 2, gain: gainFor(loudnessOf(tr, 2, 20)) };
    // A 12 s video: a "voice" (a steady tone) from 4 s to 9 s, silence before and after.
    const video = join(d, "v.mp4"); ffm(["-f", "lavfi", "-i", "color=c=gray:s=180x320:r=24:d=12", "-f", "lavfi", "-i", "aevalsrc='if(between(t,4,9),0.25*sin(2*PI*300*t),0)':s=48000:d=12", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", video]);
    const probe = (f, e) => execFileSync("ffprobe", ["-v", "error", "-show_entries", e, "-of", "csv=p=0", f], { encoding: "utf-8" }).trim();
    const frames = probe(video, "stream=nb_frames").split("\n")[0], voice0 = loudnessOf(video, 5, 3).lufs;
    assert.deepEqual(bedMusic({ video, music }), { id: "m-0123456789", title: "Fast One", artist: "Some Band", from: 2, under: true });
    assert.equal(probe(video, "stream=nb_frames").split("\n")[0], frames, "the picture is the same frames");
    const quiet = loudnessOf(video, 0.5, 3).lufs, voice = loudnessOf(video, 5, 3).lufs;
    assert.ok(Math.abs(quiet - (CLIP.lufs - BED.under)) < 4, `where nobody speaks the track is heard, ${BED.under} dB under its full loudness (${quiet} LUFS)`);
    assert.ok(Math.abs(voice - voice0) < 1.5, `the voice is as loud as it was (${voice0} → ${voice} LUFS): the track is pressed down under it`);
    assert.ok(voice0 > quiet + 5, "and the voice sits well above the bed");
  } finally { rmSync(d, { recursive: true, force: true }); }
});
