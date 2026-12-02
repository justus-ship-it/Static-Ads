// The raw-footage editor's cut with effects (footage-effects.mjs): the plan's rules, the agent's draft shaped in code,
// and one shoot planned and cut end to end with no model (a stand-in planner, a stand-in face finder; ffmpeg and Chrome are real).
//   node --test skills/references/footage-effects.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, statSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { FX, SHOW, SHOWN_NEVER, clockOf, timeAt, saidIn, settleGraphics, settleCutaways, startFor, zoomFor, videoSegments, closerCrop, touches, steadyFaces, falseStarts, holdFills, gathered, planFromDraft, buildEffectsPrompt,
  draftEffects, effectsView, effectsKey, setEffect, readEffects, effectsRun, cutWithEffects } from "./footage-effects.mjs";
import { buildSheet } from "./footage-editor.mjs";

// A video of four lines on one clock: [line, from, to, "word@time …"].
const planOf = (rows) => {
  const pieces = [], words = [];
  for (const [line, from, to, said] of rows) { pieces.push({ line, v: ["talk.mov", from, to], a: ["talk.mov", from, to], take: `t${line}` }); const ws = said.split(" ").map((x) => x.split("@")); ws.forEach(([text, at], i) => words.push({ text, from: Number(at), to: ws[i + 1] ? Number(ws[i + 1][1]) : to - 0.2, line, take: `t${line}` })); }
  return { pieces, words, seconds: rows.at(-1)[2], notes: [] };
};
const PLAN = planOf([
  [1, 0, 4, "If@0.2 you're@0.5 out@0.8 of@1 shape@1.2 avoid@1.8 these@2.2 three@2.6 mistakes.@3"],
  [2, 4, 9, "Number@4.2 one,@4.6 starting@5 an@5.5 intense@5.8 diet@6.3 you@6.8 can't@7.1 maintain.@7.6"],
  [3, 9, 14, "Number@9.2 two,@9.6 doing@10 intense@10.5 cardio.@11 It@11.8 burns@12.2 muscle.@12.8"],
  [4, 14, 18, "Click@14.3 the@14.7 link@15 below@15.4 and@16 let's@16.3 get@16.7 started.@17"],
]);
const CLOCK = clockOf(PLAN);

test("FX1 the clock and the words on screen: a moment is a number or an anchor on a line's own words; a graphic shows the speaker's words, in order, shortened only by leaving words out — one reworded, one judging the viewer or one an ad may not show is left out and said; one graphic at a time", () => {
  assert.deepEqual([timeAt(1.5, CLOCK), timeAt({ line: 2 }, CLOCK), timeAt({ line: 2, end: true, plus: -0.1 }, CLOCK), timeAt({ end: true }, CLOCK)], [1.5, 4, 8.9, 18]);
  assert.equal(timeAt({ line: 1, at: "these 3 mistakes" }, CLOCK), 2.2 - FX.lead, "just before the words; a number is its word");
  assert.equal(timeAt({ line: 3, after: "intense cardio" }, CLOCK), 11.8, "as the words finish");
  assert.throws(() => timeAt({ line: 2, at: "burns muscle" }, CLOCK), /line 2 does not say "burns muscle"/);
  assert.throws(() => timeAt({ line: 9 }, CLOCK), /line 9 is not in this cut/);
  // in order, leaving words out — never another word, never another order
  const said = "starting an intense diet you cant maintain".split(" ");
  assert.deepEqual([saidIn("Intense *diet*", said), saidIn("An intense diet you can't maintain", said), saidIn("Diet intense", said), saidIn("A strict diet", said)], [true, true, false, false]);
  for (const w of ["Never be overweight again", "Not happy with how you look", "A free trial", "Results guaranteed", "Out of shape?", "Tired of feeling fat"]) assert.ok(SHOWN_NEVER.test(w), w);
  for (const w of ["Drop body fat", "Burn fat fast", "Healthy, happy and toned", "Fat loss made simple", "The best shape of your life"]) assert.ok(!SHOWN_NEVER.test(w), w);
  const { graphics, notes } = settleGraphics([
    { kind: "headline", text: "Avoid these *3 mistakes*", from: 0.15, to: { line: 1, end: true, plus: -0.1 } },
    { kind: "headline", text: "Out of shape", from: { line: 1, at: "out of shape" }, hold: 1 },                                         // a judgement of the viewer
    { kind: "list", mark: "cross", from: { line: 2, at: "starting" }, to: { line: 3, end: true, plus: -0.1 }, items: [
      { text: "Intense diet", from: { line: 2, at: "intense diet" } }, { text: "Intense cardio", from: { line: 3, at: "intense cardio" } }, { text: "No sleep", from: { line: 3, at: "it burns" } }] },   // the third is not said
    { kind: "pop", text: "Burn fat fast", from: { line: 3, at: "burns" }, hold: 1.5 },                                                  // reworded
    { kind: "pop", text: "Lose 5kg", from: { line: 4 }, hold: 1.5 },                                                                    // refused by the ad rules
    { kind: "headline", text: "Get started", from: { line: 4, at: "get started" }, to: { end: true }, off: true },                         // left out by the owner
    { kind: "cta", text: "Click the link below", from: { line: 4, at: "click the link" } },
    { kind: "headline", text: "Somewhere else", from: { line: 7 }, hold: 2 },                                                           // a line that is not in the cut
  ], CLOCK, { onAd: (t) => (/\d\s*kg/i.test(t) ? ["a weight number"] : []) });
  assert.deepEqual(graphics.map((g) => [g.kind, g.text || g.items.map((x) => x.text).join(" / "), g.from, g.to]), [
    ["headline", "Avoid these *3 mistakes*", 0.15, 3.9], ["list", "Intense diet / Intense cardio", 5.72, 13.9], ["cta", "Click the link below", 14.22, 18]]);
  assert.equal(graphics[1].mark, "cross"); assert.equal(graphics[2].id, "g6", "a graphic keeps its place in the plan as its id");
  const why = (re) => notes.find((n) => re.test(n)) || "";
  assert.match(why(/Out of shape/), /is never put on screen/); assert.match(why(/No sleep/), /left out: those are not the words said there/);
  assert.match(why(/Burn fat fast/), /not the words said there, in that order/); assert.match(why(/Lose 5kg/), /an ad may not show it \(a weight number\)/); assert.match(why(/Somewhere else/), /line 7 is not in this cut/);
  assert.equal(notes.length, 5, notes.join(" | "));
  // one at a time: the earlier graphic ends as the next begins; one left too brief to read is not shown
  const two = settleGraphics([{ kind: "headline", text: "Avoid these three mistakes", from: 0.15, to: { line: 2, end: true } }, { kind: "pop", text: "Intense diet", from: { line: 2, at: "intense diet" }, hold: 2 }], CLOCK);
  assert.deepEqual(two.graphics.map((g) => [g.kind, g.from, g.to]), [["headline", 0.15, 5.6], ["pop", 5.72, 7.72]]);
  const brief = settleGraphics([{ kind: "pop", text: "Number one", from: { line: 2 }, hold: 3 }, { kind: "pop", text: "Starting an intense diet", from: { line: 2, at: "starting" }, hold: 2 }], CLOCK);
  assert.deepEqual(brief.graphics.map((g) => g.text), ["Starting an intense diet"]); assert.match(brief.notes[0], /"Number one" is not shown: .* follows too soon/);
  // a tracker: its stages are said in the video, each line of it under a stage
  const tr = settleGraphics([{ kind: "tracker", steps: ["Number one", "Number two"], from: { line: 2 }, to: { line: 3, end: true }, items: [{ step: 0, text: "", from: { line: 2 } }, { step: 0, text: "Intense diet", from: { line: 2, at: "intense diet" } }, { step: 1, text: "Intense cardio", from: { line: 3, at: "intense cardio" } }] }], CLOCK);
  assert.deepEqual(tr.graphics[0].items.map((x) => [x.step, x.text]), [[0, ""], [0, "Intense diet"], [1, "Intense cardio"]]);
  assert.match(settleGraphics([{ kind: "tracker", steps: ["Week 1", "Week 2"], from: { line: 2 }, to: { line: 3, end: true }, items: [{ step: 0, text: "Intense diet", from: { line: 2 } }] }], CLOCK).notes[0], /"Week 1" is not said in the video/);
});

test("FX2 the picture: segments on a frame grid with the closer stretches and cutaways; a closer framing placed between the graphics and the captions, or not made; a cutaway's start and length by rule; a line said twice in a row is a false start; what touches a face", () => {
  const segs = videoSegments(PLAN, { closer: [{ from: 9, to: 14, zoom: 1.1 }], cutaways: [{ from: 5, to: 7, clip: "roll.mov", ss: 3 }], lengths: { "roll.mov": 6 } });
  assert.deepEqual(segs.map((s) => [s.file, s.ss, s.from, s.to, !!s.closer, !!s.cutaway]), [["talk.mov", 0, 0, 5, false, false], ["roll.mov", 3, 5, 7, false, true], ["talk.mov", 7, 7, 9, false, false], ["talk.mov", 9, 9, 14, true, false], ["talk.mov", 14, 14, 18, false, false]]);
  assert.equal(segs.reduce((n, s) => n + s.frames, 0), 18 * 30, "every frame of the video, once");
  // a face in the middle of the frame: closer as asked; one already high: a little closer still, taken from the top, so the hair stays under the graphics
  const face = (y, h = 0.14) => ({ x: 0.4, y, w: 0.2, h }), band = 0.208, caps = 0.587;
  const mid = closerCrop([face(0.3)], 1.1, { clearTop: band, clearBottom: caps }); assert.equal(mid.z, 1.1); assert.ok(mid.hair >= band && mid.chin <= caps, JSON.stringify(mid));
  const high = closerCrop([face(0.235)], 1, { clearTop: band, clearBottom: caps }); assert.ok(high.z > 1.1 && high.z <= 1.2 && high.hair >= band - 1e-6, JSON.stringify(high));
  assert.match(closerCrop([face(0.1, 0.5)], 1.1, { clearTop: band, clearBottom: caps }).why, /no room to come closer/);
  assert.match(closerCrop([], 1.1, { clearTop: band, clearBottom: caps }).why, /no face was found/); assert.equal(closerCrop([], 1.1, { clearTop: band, clearBottom: 1, footage: true }).z, 1.1, "footage with nobody in it is simply shown closer");
  assert.deepEqual([zoomFor([face(0.3, 0.2)]), zoomFor([face(0.3, 0.1)]), zoomFor([])], [1.1, 1.15, 1.1]);
  // a cutaway: a little into its clip, never the stretch the video already shows of it
  assert.deepEqual([startFor(2, 10), startFor(2, 10, [[1.5, 3.5]]), startFor(2, 3), startFor(2, undefined)], [1.5, 3.8, 0.45, 0.3]);
  const cw = settleCutaways([
    { from: { line: 3, at: "doing" }, to: { line: 3, at: "it burns" }, clip: "roll.mov" }, { from: { line: 2, at: "you can't" }, to: { line: 2, at: "maintain" }, clip: "roll.mov" },      // the second is half a second
    { from: { line: 2 }, to: { line: 3, end: true }, clip: "long.mov", off: true }, { from: { line: 4 }, to: { line: 4, end: true }, clip: "gone.mov" }, { from: { line: 1 }, to: { line: 2, at: "you can't" }, clip: "long.mov" }], CLOCK, { lengths: { "roll.mov": 10, "long.mov": 40 } });
  assert.deepEqual(cw.cutaways, [{ from: 0, to: SHOW.cut_max, clip: "long.mov", ss: 6 }, { from: 9.92, to: 11.72, clip: "roll.mov", ss: 1.5 }]);
  assert.match(cw.notes.find((n) => /gone\.mov/.test(n)), /not among this shoot's files/); assert.match(cw.notes.find((n) => /too short/.test(n)), /roll\.mov at 6\.72 s is left out/);
  // footage that runs out before its line ends: another clip from there, never a held frame; a stretch a cutaway covers is left alone
  const held = { pieces: [{ line: 1, v: ["talk.mov", 0, 4], a: ["talk.mov", 0, 4] }, { line: 2, footage: true, v: ["short.mov", 0, 5], a: ["voice.m4a", 4, 9] }], words: [], seconds: 9, notes: [] }, pool = [{ key: "short.mov", seconds: 3 }, { key: "roll.mov", seconds: 10 }];
  const fill = holdFills(held, { lengths: { "talk.mov": 4, "short.mov": 3, "roll.mov": 10 }, pool });
  assert.deepEqual(fill.cutaways, [{ from: 6.9, to: 9, clip: "roll.mov", ss: 1.5, fill: true }]); assert.match(fill.notes[0], /line 2: short\.mov runs out 2 s before the line ends, so roll\.mov is shown from there instead of a held frame/);
  assert.deepEqual(holdFills(held, { lengths: { "short.mov": 3, "roll.mov": 10 }, pool, cutaways: [{ from: 6, to: 9, clip: "roll.mov", ss: 2 }] }).cutaways, []);
  assert.deepEqual(holdFills(held, { lengths: { "short.mov": 3, "roll.mov": 1.5 }, pool: [{ key: "roll.mov", seconds: 1.5 }] }).cutaways, [], "no clip long enough: the frame holds, as the plain cut has it");
  // a false start: the next line begins with the same words and goes on
  assert.deepEqual(falseStarts([{ n: 1, said: "Give us six weeks." }, { n: 5, said: "We will do a full body scan" }, { n: 6, said: "We will do a full body scan and a training program for you." }, { n: 7, said: "We will not waste your time." }]), [5]);
  // a "face" in one frame only, with nothing like it just before or after, is the finder's slip; a face that moves is the same face
  const real = (y) => ({ x: 0.43, y, w: 0.13, h: 0.07 }), slip = { x: 0.55, y: 0.575, w: 0.11, h: 0.06 };
  assert.deepEqual(steadyFaces([{ t: 0, faces: [real(0.25)] }, { t: 0.2, faces: [real(0.26), slip] }, { t: 0.4, faces: [real(0.31)] }, { t: 0.6, faces: [] }, { t: 0.8, faces: [slip] }, { t: 1, faces: [] }]).map((x) => x.faces.length), [1, 1, 1, 0, 0, 0]);
  // what touches a face, and when first
  const frames = [0, 0.2, 0.4, 0.6].map((t) => ({ t, faces: [t >= 0.4 ? { x: 0.4, y: 0.16, w: 0.2, h: 0.14 } : { x: 0.4, y: 0.4, w: 0.2, h: 0.14 }] })), box = { left: 0.2, right: 0.8, top: 0.148, bottom: 0.2 };
  assert.deepEqual(touches([{ what: "a headline", from: 0, to: 1, box, ref: "g" }, { what: "gone by then", from: 0, to: 0.4, box }], frames), [{ what: "a headline", at: 0.4, ref: "g" }]);
});

const LINES = [...CLOCK.lines.entries()].map(([n, L]) => ({ n, from: L.from, to: L.to, said: L.words.map((w) => w.text).join(" "), footage: null }));
const CLIPS = [{ key: "bike.mov", shows: "rides an air bike", seconds: 12 }, { key: "scale.mov", shows: "stands on a scale", seconds: 30 }];

test("FX3 the agent's answer shaped in code: flat rows gathered into lists and trackers, every time an anchor on the line's own words, the first line never closer and never cut away from, a stretch's end read from the words named, a clip that is not there left out; the planner is told the lines as spoken, the clips and the rules", () => {
  const rows = [
    { kind: "headline", group: 0, line: 1, at: "", until: 1, text: "Avoid *three mistakes*", mark: "none", step: "" },
    { kind: "list", group: 1, line: 2, at: "starting an intense diet", until: 3, text: "Intense diet", mark: "cross", step: "" },
    { kind: "list", group: 1, line: 3, at: "not said here", until: 3, text: "Intense cardio", mark: "cross", step: "" },      // the words named are not said: its own first words are found instead
    { kind: "pop", group: 0, line: 3, at: "burns muscle", until: 3, text: "Burns *muscle*", mark: "none", step: "" },
    { kind: "cta", group: 0, line: 4, at: "Click the link", until: 4, text: "Click the link below", mark: "none", step: "" },
    { kind: "headline", group: 0, line: 8, at: "", until: 8, text: "Nowhere", mark: "none", step: "" },
  ];
  assert.deepEqual(gathered(rows).map((g) => [g.kind, g.items ? g.items.length : g.text]), [["headline", "Avoid *three mistakes*"], ["list", 2], ["pop", "Burns *muscle*"], ["cta", "Click the link below"], ["headline", "Nowhere"]]);
  const tracker = gathered([{ kind: "tracker", group: 2, line: 2, at: "starting", until: 3, text: "Intense diet", mark: "none", step: "Number one" }, { kind: "tracker", group: 2, line: 3, at: "doing", until: 3, text: "Intense cardio", mark: "none", step: "Number two" }, { kind: "tracker", group: 2, line: 3, at: "it burns", until: 3, text: "Burns muscle", mark: "none", step: "number two" }])[0];
  assert.deepEqual([tracker.steps, tracker.items.map((x) => x.step)], [["Number one", "Number two"], [1, 2, 2]]);
  const { spec, notes } = planFromDraft({ graphics: rows,
    closer: [{ line: 1, from: "", to: "" }, { line: 3, from: "", to: "" }, { line: 4, from: "Click the link", to: "get started." }],
    cutaways: [{ line: 3, from: "doing intense cardio", to: "intense cardio", clip: "C1" }, { line: 1, from: "", to: "", clip: "C2" }, { line: 4, from: "", to: "", clip: "C1" }, { line: 2, from: "starting", to: "maintain", clip: "C7" }] }, { clock: CLOCK, clips: CLIPS, lines: LINES });
  assert.deepEqual(spec.graphics.map((g) => [g.kind, g.text || g.items.map((x) => `${x.text}@${x.from.at || x.from.line}`).join(" / "), g.from, g.to]), [
    ["headline", "Avoid *three mistakes*", 0.15, { line: 1, end: true, plus: -0.1 }],
    ["list", "Intense diet@starting an intense diet / Intense cardio@intense cardio", { line: 2, at: "starting an intense diet" }, { line: 3, end: true, plus: -0.1 }],
    ["pop", "Burns *muscle*", { line: 3, at: "burns muscle" }, { line: 3, end: true, plus: -0.1 }],
    ["cta", "Click the link below", { line: 4, at: "Click the link" }, { end: true }]]);
  assert.equal(spec.graphics[1].mark, "cross");
  assert.deepEqual(spec.closer, [{ from: { line: 3 }, to: { line: 3, end: true } }, { from: { line: 4, at: "Click the link" }, to: { line: 4, end: true } }], "never the first line; the last words of a line are its end");
  assert.deepEqual(spec.cutaways, [{ from: { line: 3, at: "doing intense cardio" }, to: { line: 3, after: "intense cardio" }, clip: "bike.mov" }], "to the words named would be no shot at all: through them");
  assert.ok(notes.some((n) => /line 8, which is not in the cut/.test(n)) && notes.some((n) => /the first line stays on the speaker/.test(n)) && notes.some((n) => /the call to action stays on the speaker/.test(n)) && notes.some((n) => /C7 .*there is no such clip/.test(n)), notes.join(" | "));
  // what the settled plan then shows: everything said, nothing dropped
  const done = settleGraphics(spec.graphics, CLOCK); assert.equal(done.graphics.length, 4, done.notes.join(" | "));
  // a tracker's stage lights up when it is named, before what happens in it
  const t = planFromDraft({ graphics: [{ kind: "tracker", group: 1, line: 2, at: "intense diet", until: 3, text: "Intense diet", mark: "none", step: "Number one" }, { kind: "tracker", group: 1, line: 3, at: "intense cardio", until: 3, text: "Intense cardio", mark: "none", step: "Number two" }], closer: [], cutaways: [] }, { clock: CLOCK, clips: [], lines: LINES }).spec.graphics[0];
  assert.deepEqual([t.steps, t.items.map((x) => [x.step, x.text, x.from.at])], [["Number one", "Number two"], [[0, "", "Number one"], [0, "Intense diet", "intense diet"], [1, "", "Number two"], [1, "Intense cardio", "intense cardio"]]]);
  const prompt = buildEffectsPrompt({ lines: [{ ...LINES[0] }, { ...LINES[1], footage: ["bike.mov"] }, LINES[2], LINES[3]], clips: CLIPS });
  for (const part of ["L1 [0–4 s · to camera] If you're out of shape avoid these three mistakes.", "L2 [4–9 s · over footage (C1)]", "C1 (12 s): rides an air bike", "C2 (30 s): stands on a scale", "THE WORDS SHOWN ARE THE SPEAKER'S OWN", "never reworded", "NEVER show words that judge the viewer's body", "one row PER ITEM", "never the video's first line"]) assert.ok(prompt.includes(part), part);
  assert.ok(buildEffectsPrompt({ lines: LINES, clips: [] }).includes("There is NO footage on file: plan no cutaways."));
});

const clip = (file, { seconds = 4, picture = true, w = 180, h = 320, freq = 300 } = {}) => execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...(picture ? ["-f", "lavfi", "-i", `testsrc=size=${w}x${h}:rate=10:duration=${seconds}`] : []), "-f", "lavfi", "-i", `sine=frequency=${freq}:duration=${seconds}`, ...(picture ? ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"] : []), "-c:a", "aac", "-shortest", file]);
const levels = (spans, seconds, step = 0.02) => Array.from({ length: Math.round(seconds / step) }, (_, i) => (spans.some(([a, b]) => i * step >= a && i * step < b) ? -20 : -55));

test("FX4 a shoot planned by the agent and cut end to end: one text call writes the plan (the old one kept beside it), the owner leaves a graphic out, the cut shows only her own words, moves a head clear of the graphics, takes a graphic down before a face, and a second press uses the plan on file with no call", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fx4-")), gym = join(dir, "gym"), sd = join(gym, "footage", "shoot-1"), fd = join(sd, "files"); mkdirSync(fd, { recursive: true });
  try {
    writeFileSync(join(gym, "gym-profile.json"), JSON.stringify({ display_name: "Test Gym" }));
    clip(join(fd, "a-talk.mov"), { seconds: 12 }); clip(join(fd, "b-roll.mov"), { seconds: 6 });
    const P = (text, start, end) => ({ text, start, end, kind: "line" }), st = (name) => { const s = statSync(join(fd, name)); return { name, key: name, path: join(fd, name), source: "dropped", bytes: s.size, mtime: Math.round(s.mtimeMs) }; };
    const said = [["Avoid these three mistakes.", 0.5, 2.5], ["Number one, eating too little.", 3.2, 5.4], ["Number two, training without a plan.", 6.2, 8.4], ["Click the link below.", 9.2, 11]];
    const shoot = { id: "shoot-1", title: "A shoot", created: "2026-12-02T00:00:00Z", folder: null, choices: {}, script: said.map((x) => x[0]).join("\n\n"),
      files: [{ ...st("a-talk.mov"), read: { seconds: 12, video: { w: 180, h: 320 }, sound: true, phrases: said.map((x) => P(...x)), music: false, sounds: "", spans: [], to_camera: true, shows: "talks to the camera" } },
        { ...st("b-roll.mov"), read: { seconds: 6, video: { w: 180, h: 320 }, sound: true, phrases: [], music: false, sounds: "", spans: [], to_camera: false, shows: "lifts a kettlebell" } }] };
    writeFileSync(join(sd, "shoot.json"), JSON.stringify(shoot));
    assert.deepEqual(buildSheet(shoot).lines.map((r) => [r.n, r.state, r.show]), [[1, "ready", "take"], [2, "ready", "take"], [3, "ready", "take"], [4, "ready", "take"]]);
    const heard = said.flatMap(([text, a, b]) => { const ws = text.split(" "); return ws.map((w, i) => ({ text: w, at: Math.round((a + (i * (b - a - 0.3)) / ws.length) * 100) / 100 })); });
    // The faces, as Apple's Vision would find them: in the raw take the head sits high while line 2 is said; in the finished picture it is high for a moment late in line 1.
    const face = (y) => ({ x: 0.4, y, w: 0.2, h: 0.14 }), looked = [];
    const facesOver = (file, ss, d, _dir, every = 3, step = null) => {
      looked.push([file.split("/").pop(), ss, !!step]);
      if (step) return Array.from({ length: 12 * FX.sample }, (_, i) => ({ t: i / FX.sample, faces: [face(i / FX.sample >= 1.8 && i / FX.sample < 2.4 ? 0.17 : 0.3)] }));
      return Array.from({ length: Math.max(1, Math.round(d * every)) }, (_, i) => ({ t: i / every, faces: file.endsWith("b-roll.mov") ? [] : [face(ss + i / every > 2.9 && ss + i / every < 5.5 ? 0.235 : 0.3)] }));
    };
    const deps = { levelsOf: () => levels(said.map(([, a, b]) => [a, b]), 12), hear: () => heard, facesOver };
    // The planner's answer, as the model gives it: one graphic is reworded, one closer framing is on the first line, one cutaway names a clip that is not there.
    const answer = { graphics: [
      { kind: "headline", group: 0, line: 1, at: "", until: 1, text: "Avoid *three mistakes*", mark: "none", step: "" },
      { kind: "list", group: 1, line: 2, at: "eating too little", until: 3, text: "Eating too little", mark: "cross", step: "" },
      { kind: "list", group: 1, line: 3, at: "training without a plan", until: 3, text: "Without a plan", mark: "cross", step: "" },
      { kind: "pop", group: 0, line: 3, at: "Number two", until: 3, text: "Train smarter", mark: "none", step: "" },
      { kind: "cta", group: 0, line: 4, at: "Click the link", until: 4, text: "Click the link below", mark: "none", step: "" }],
      closer: [{ line: 1, from: "", to: "" }, { line: 3, from: "", to: "" }], cutaways: [{ line: 2, from: "eating too little", to: "too little.", clip: "C1" }, { line: 3, from: "", to: "", clip: "C4" }] };
    const asked = [], ask = async (img, prompt, schema, opts) => { asked.push({ img, prompt, schema, opts }); return answer; };

    assert.equal(effectsView(gym, "shoot-1"), null, "no plan yet");
    await assert.rejects(cutWithEffects({ gymDir: gym, id: "shoot-1", deps }), /no effects plan yet: plan the effects first/);
    const logs = [], r = await effectsRun({ gymDir: gym, id: "shoot-1", ask, deps, log: (m) => logs.push(m) });
    assert.equal(asked.length, 1, "one text call"); assert.equal(asked[0].img, null);
    assert.ok(asked[0].prompt.includes("L2 [") && asked[0].prompt.includes("Number one, eating too little.") && asked[0].prompt.includes("C1 (6 s): lifts a kettlebell"), "the lines as spoken and the footage");
    assert.deepEqual(asked[0].schema.properties.graphics.items.required, ["kind", "group", "line", "at", "until", "text", "mark", "step"], "flat rows, every field asked for");
    const plan = readEffects(gym, "shoot-1");
    assert.deepEqual([plan.by, plan.drop, plan.graphics.map((g) => g.kind), plan.closer.length, plan.cutaways.map((c) => c.clip)], ["agent", [], ["headline", "list", "pop", "cta"], 1, ["b-roll.mov"]]);
    assert.ok(plan.notes.some((n) => /C4 .*no such clip/.test(n)));
    // the cut
    assert.ok(existsSync(r.file) && statSync(r.file).size > 5000, logs.join(" | "));
    const pr = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=codec_type,width,height", "-of", "json", r.file]).toString()), v = pr.streams.find((x) => x.codec_type === "video");
    assert.deepEqual([v.width, v.height, pr.streams.some((x) => x.codec_type === "audio"), Math.abs(Number(pr.format.duration) - r.seconds) < 0.25], [1080, 1920, true, true]);
    const rec = r.record, fx = rec.effects, note = (re) => rec.notes.find((n) => re.test(n)) || "";
    assert.deepEqual([rec.name, rec.label, fx.planned_by, fx.captions], ["cut-1", "with effects", "agent", "low"]);
    assert.deepEqual(fx.graphics.map((g) => [g.kind, g.text || g.items.map((x) => x.text).join(" / ")]), [["headline", "Avoid three mistakes"], ["list", "Eating too little / Without a plan"], ["cta", "Click the link below"]]);
    assert.match(note(/Train smarter/), /is not shown: those are not the words said there/, "a reworded graphic never reaches the screen");
    assert.match(note(/Avoid three mistakes/), /is taken down at 1\.55 s: it would touch a face at 1\.8 s/, "up long enough to be read, then taken down before the face");
    assert.ok(fx.graphics[0].to === 1.55 && fx.graphics[1].mode === "tally", JSON.stringify(fx.graphics.slice(0, 2)));
    assert.equal(fx.cutaways.length, 1); assert.ok(fx.cutaways[0].to - fx.cutaways[0].from >= SHOW.cut_min, "long enough to read as a shot");
    assert.ok(fx.closer.length >= 1 && fx.closer.every((c) => c.from >= rec.lines[2].at - 0.05 && c.zoom >= 1.1), JSON.stringify(fx.closer));
    assert.ok(rec.pieces.some((p) => p.moved > 1.1 && p.moved <= FX.move_max.take && !p.closer), `the stretch whose head would reach the list is moved clear by a small crop: ${JSON.stringify(rec.pieces)}`);
    assert.ok(looked.some(([f, , whole]) => f === "base.mp4" && whole) && looked.some(([f]) => f === "a-talk.mov"), "faces read in the raw takes and in the finished picture");
    assert.ok(rec.captions.length >= 4 && fx.faces_checked > 0);
    assert.ok(!readdirSync(join(sd, "cuts")).some((n) => /-work$/.test(n)), "the work folder is cleared");
    // the panel's view of the plan, and the owner's switches
    let view = effectsView(gym, "shoot-1");
    assert.deepEqual([view.by, view.stale, view.closer, view.graphics.map((g) => [g.i, g.kind, g.words || g.items.join(" / "), g.line, g.off]), view.cutaways.map((c) => [c.clip, c.shows, c.line, c.off])],
      ["agent", false, 1, [[0, "headline", "Avoid three mistakes", null, false], [1, "list", "Eating too little / Without a plan", 2, false], [2, "pop", "Train smarter", 3, false], [3, "cta", "Click the link below", 4, false]], [["b-roll.mov", "lifts a kettlebell", 2, false]]]);
    setEffect(gym, "shoot-1", { graphic: 1, off: true }); setEffect(gym, "shoot-1", { cutaway: 0, off: true }); setEffect(gym, "shoot-1", { closer: false });
    assert.throws(() => setEffect(gym, "shoot-1", { graphic: 9, off: true }), /that is not in the plan/);
    view = effectsView(gym, "shoot-1"); assert.deepEqual([view.graphics[1].off, view.cutaways[0].off, view.closer_off], [true, true, true]);
    // a second press: the plan on file, no call; what the owner left out is left out
    const again = await effectsRun({ gymDir: gym, id: "shoot-1", ask, deps, log: (m) => logs.push(m) });
    assert.equal(asked.length, 1, "no second call"); assert.ok(logs.some((l) => /using the effects plan on file \(the agent's\)/.test(l)));
    assert.deepEqual([again.name, again.record.effects.graphics.map((g) => g.kind), again.record.effects.cutaways.length, again.record.effects.closer.length], ["cut-2", ["headline", "cta"], 0, 0]);
    setEffect(gym, "shoot-1", { graphic: 1, off: false }); assert.equal(effectsView(gym, "shoot-1").graphics[1].off, false);
    // the script changes: the agent's plan is stale, and the next press plans again — the old plan kept beside it under its date
    const key = effectsKey(shoot, buildSheet(shoot)), changed = JSON.parse(readFileSync(join(sd, "shoot.json"), "utf-8")); changed.files[0].read.phrases[3].text = "Tap the link below."; changed.script = changed.script.replace("Click the link below.", "Tap the link below.");
    writeFileSync(join(sd, "shoot.json"), JSON.stringify(changed));
    assert.notEqual(effectsKey(changed, buildSheet(changed)), key); assert.equal(effectsView(gym, "shoot-1").stale, true);
    const drafted = await draftEffects({ gymDir: gym, id: "shoot-1", ask, deps });
    assert.equal(asked.length, 2); assert.equal(drafted.calls, 1); assert.equal(effectsView(gym, "shoot-1").stale, false);
    assert.equal(readdirSync(sd).filter((n) => /^effects-\d{8}T\d{6}\.json$/.test(n)).length, 1, "the plan it replaced is kept");
    // a plan written by hand is used as it is, never replaced by itself
    writeFileSync(join(sd, "effects.json"), JSON.stringify({ closer: [], cutaways: [], graphics: [{ kind: "headline", text: "Avoid these *three mistakes*", from: 0.15, hold: 1.4 }] }));
    assert.deepEqual([effectsView(gym, "shoot-1").by, effectsView(gym, "shoot-1").stale], ["hand", false]);
    // a caption on a face stops the cut: nothing is saved
    const low = { ...deps, facesOver: (file, ss, d, _dir, every = 3, step = null) => (step ? Array.from({ length: 12 * FX.sample }, (_, i) => ({ t: i / FX.sample, faces: [{ x: 0.3, y: 0.5, w: 0.4, h: 0.3 }] })) : []) };
    await assert.rejects(cutWithEffects({ gymDir: gym, id: "shoot-1", deps: low }), /the cut was not made: the caption ".+" would touch a face at/);
    assert.deepEqual(readdirSync(join(sd, "cuts")).filter((n) => n.endsWith(".mp4")).sort(), ["cut-1.mp4", "cut-2.mp4"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
