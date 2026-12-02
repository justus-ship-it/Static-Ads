#!/usr/bin/env node
/**
 * The raw-footage editor: a cut WITH EFFECTS (2026-12-02).
 *
 * A second version of a shoot's video, cut again from the same sheet (footage-cut.mjs) and saved beside the plain
 * cut as its own `cut-{n}`. **Nothing is generated**: no image call, no video call, no model call — ffmpeg cuts,
 * headless Chrome draws the words, Apple's Vision on this Mac finds the faces. What it adds (the owner's approval,
 * 2026-12-02: "Yes to all 1-7, no progress line, no name tag. No music. Careful that the text does not cover her
 * face but instead adds to the video to make it look more professional"):
 *
 *  1. a headline for the opening seconds          5. the ending: the call to action with arrows (never a drawn button)
 *  2. a list that builds as the speaker counts    6. short cutaways to the shoot's own B-roll under the voice
 *  3. a closer framing on chosen sentences        7. a light polish of picture and sound
 *  4. key numbers, large, as they are said
 *
 * **The words on screen are the speaker's own** (`settleGraphics`): a graphic's words are words said in the line it
 * is shown with, in the same order, shortened only by leaving words out; one that is reworded, or that shows what an
 * ad may not (`SHOWN_NEVER`, the ad rules), is left out and said in the cut's notes.
 *
 * **Nothing sits on a face.** The graphics live in one band above the speaker's head (`FX.top`, inside Meta's 9:16
 * live area) and the captions sit low, at the foot of the live area. The closer framing is a crop of the take's own
 * frame, placed (`closerCrop`, pure) so that the hair stays under the graphics' band and the chin stays over the
 * captions; where both cannot hold the crop is made smaller, down to none. A list that does not fit above the head
 * as a stack is shown as a **tally** — the item being said as one card, the finished ones as their marks beside it.
 * Every stretch is framed round its own faces first (a head that would reach the graphics, or a chin the captions,
 * is moved clear by a small crop), and after the cut is made every graphic and caption is held against the faces
 * found in the finished picture (`touches`; a "face" seen in one frame only is the finder's slip, `steadyFaces`): a
 * graphic that would still touch one is taken down before it does, or left out, and said; a stretch where a face
 * still reaches the captions is framed again and cut again; a caption left on a face stops the cut, nothing is saved.
 *
 * The plan is the shoot's `effects.json` (which sentences are closer, the cutaways, the graphics, each timed by the
 * words it goes with). **The agent writes it** (`draftEffects`: ONE text call, the owner's click — told the video
 * line by line as spoken and what each footage clip shows; its answer is shaped and checked in code), or it is
 * written by hand; the owner may leave any graphic or cutaway out (`setEffect`). `effectsRun` is the panel's one
 * button: plan when there is no plan (or the shoot changed since), then cut.
 *
 * CLI: footage-effects.mjs --brand-dir brands/{gym} --shoot id [--auto [--again] | --draft | --show | --times | --spec file] [--keep-work]
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { readShoot, syncFiles, buildSheet, shootDir, footagePool } from "./footage-editor.mjs";
import { CUT, timeTakes, planCut, captionBlocks, digitsIn } from "./footage-cut.mjs";

const REPO = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const r2 = (x) => Math.round(x * 100) / 100, r3 = (x) => Math.round(x * 1000) / 1000, r4 = (x) => Math.round(x * 10000) / 10000;
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };

/**
 * The figures. Fractions are of the frame's height or width.
 * `top`: where the graphics' band starts (just inside Meta's live area, 14%). `hair`: a face box runs from the brow
 * to the chin, so the hair is taken to reach this share of the face's height above it. `cap_top`: where a one-line
 * caption set low begins. `zoom`: the closer framing. `lead`: a cut or a graphic lands this long before its word.
 * `move_max`: the most a stretch is cropped only to move a head clear of the graphics over it (a take, footage).
 */
export const FX = {
  zoom: 1.1, top: 0.148, hair: 0.38, side: 0.1, gap: 0.008, cap_top: 0.595, lead: 0.08, in_s: 0.22, out_s: 0.14, min_face: 0.025, sample: 5,
  card_h: 92, card_gap: 12, width: 0.88, max_font: 104, slack: 0.006, move_max: { take: 1.2, footage: 1.3 },
  picture: "eq=contrast=1.04:saturation=1.08,unsharp=3:3:0.3",
  voice: "highpass=f=80,acompressor=threshold=-21dB:ratio=2:attack=10:release=160:makeup=1",
};

// ── the clock: lines, words and anchors ──────────────────────────────────────
const NUM = { one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", ten: "10", eleven: "11", twelve: "12" };
/** Words as they compare: case, punctuation and apostrophes aside, a number the same as its word ("three" is "3"). */
const norm = (s) => digitsIn(String(s ?? "")).toLowerCase().replace(/[’‘']/g, "").replace(/[^a-z0-9一-鿿]+/g, " ").trim().split(" ").map((x) => NUM[x] || x).join(" ");
/** The video's clock from its plan: every line's start and end, and its words. Pure. */
export function clockOf(plan) {
  const lines = new Map(); let at = 0;
  for (const p of plan.pieces) { const d = p.a[2] - p.a[1], L = lines.get(p.line) || { from: at, to: at, words: [] }; L.to = at + d; lines.set(p.line, L); at += d; }
  for (const w of plan.words) lines.get(w.line)?.words.push(w);
  return { lines, seconds: plan.seconds };
}
/**
 * A moment on the video's clock. A number is itself; `{ line }` the line's start; `{ line, end: true }` its end;
 * `{ line, at: "words" }` just before those words are said in it; `{ line, after: "words" }` as they finish;
 * `{ end: true }` the video's end; `plus` moves any of them. Words that are not said in the line are an error.
 */
export function timeAt(a, clock) {
  if (typeof a === "number") return a;
  if (a.line == null) return (a.end ? clock.seconds : 0) + (a.plus || 0);
  const L = clock.lines.get(a.line); if (!L) throw new Error(`line ${a.line} is not in this cut`);
  let t = a.end ? L.to : L.from;
  const phrase = a.at ?? a.after;
  if (phrase != null) {
    const want = norm(phrase).split(" "), toks = []; L.words.forEach((w, i) => norm(w.text).split(" ").filter(Boolean).forEach((x) => toks.push({ x, i })));
    let hit = -1; for (let i = 0; i + want.length <= toks.length && hit < 0; i++) if (want.every((x, k) => toks[i + k].x === x)) hit = i;
    if (hit < 0) throw new Error(`line ${a.line} does not say "${phrase}"`);
    t = a.at != null ? Math.max(L.from, L.words[toks[hit].i].from - FX.lead) : L.words[toks[hit + want.length - 1].i].to;
  }
  return r3(Math.max(0, Math.min(clock.seconds, t + (a.plus || 0))));
}

// ── the picture: segments, the closer framing ────────────────────────────────
/**
 * The picture as segments on a frame grid, from the plan's pieces, the stretches shown closer ([{ from, to, zoom?,
 * clear? }]: whatever is on screen then, a take or footage) and the cutaways ([{ from, to, clip, ss }]), all on the
 * video's clock. A segment's `closer` is its stretch's entry. The sound is not touched: it runs on as the plan has it. Pure.
 */
export function videoSegments(plan, { closer = [], cutaways = [], fps = CUT.fps, lengths = {} } = {}) {
  const shots = []; let at = 0;
  for (const p of plan.pieces) { const d = p.a[2] - p.a[1]; shots.push({ from: at, to: at + d, file: p.v[0], ss: p.v[1], footage: !!p.footage, line: p.line }); at += d; }
  const F = (t) => Math.round(t * fps), total = F(plan.seconds), cuts = new Set([0, total]);
  for (const s of shots) cuts.add(F(s.from));
  for (const c of [...closer, ...cutaways]) { cuts.add(F(c.from)); cuts.add(F(c.to)); }
  const b = [...cuts].filter((x) => x >= 0 && x <= total).sort((x, y) => x - y), segs = [];
  for (let i = 0; i < b.length - 1; i++) {
    const f0 = b[i], f1 = b[i + 1], mid = (f0 + f1) / 2 / fps;
    const cw = cutaways.find((c) => mid >= c.from && mid < c.to), sh = shots.find((s) => mid >= s.from && mid < s.to) || shots.at(-1);
    const seg = cw ? { file: cw.clip, ss: cw.ss + (f0 / fps - cw.from), cutaway: true } : { file: sh.file, ss: sh.ss + (f0 / fps - sh.from), footage: sh.footage };
    if (cw && lengths[cw.clip]) seg.ss = Math.max(0, Math.min(seg.ss, lengths[cw.clip] - (f1 - f0) / fps - 0.05));
    Object.assign(seg, { ss: r3(seg.ss), f0, frames: f1 - f0, from: r3(f0 / fps), to: r3(f1 / fps), line: sh.line, closer: closer.find((c) => mid >= c.from && mid < c.to) || null });
    const prev = segs.at(-1);
    if (prev && prev.file === seg.file && prev.closer === seg.closer && !!prev.cutaway === !!seg.cutaway && Math.abs(prev.ss + prev.frames / fps - seg.ss) < 0.02) { prev.frames += seg.frames; prev.to = seg.to; }
    else segs.push(seg);
  }
  return segs;
}
/**
 * The closer framing of a stretch: a crop of 1/z of the frame about a point (ax, ay), placed so the hair stays under
 * `clearTop` (the graphics' band) and the chin over `clearBottom` (the captions). Where both cannot hold at z, a
 * smaller z is tried, down to none. `faces` are the boxes found over the stretch. A crop that leaves `FX.slack` of the
 * frame's height free on both sides is taken first: the faces are sampled, and a head moves between samples. Pure.
 */
export function closerCrop(faces, z, { clearTop, clearBottom, footage = false, slack = FX.slack }) {
  if (!faces.length) return footage ? { z, ax: 0.5, ay: 0.5 } : { z: 1, ax: 0.5, ay: 0.5, why: "no face was found in this stretch" };
  const hair = Math.min(...faces.map((f) => f.y - FX.hair * f.h)), chin = Math.max(...faces.map((f) => f.y + f.h)), cx = median(faces.map((f) => f.x + f.w / 2)), cy = median(faces.map((f) => f.y + f.h / 2));
  // the size asked for first, then smaller ones; a head that already reaches the graphics is moved down by coming a little closer than asked (the crop is taken from the top)
  const sizes = []; for (let k = z; k > 1.004; k = r2(k - 0.01)) sizes.push(k); for (let k = r2(z + 0.01); k <= r2(z + 0.3); k = r2(k + 0.01)) sizes.push(k);
  // with a little slack first (a head moves between the frames looked at), then without
  for (const m of slack ? [slack, 0] : [0]) for (const k of sizes) {
    const hi = Math.min(1, (hair * k - clearTop - m) / (k - 1)), lo = Math.max(0, (chin * k - clearBottom + m) / (k - 1));
    if (lo <= hi) { const ay = Math.min(hi, Math.max(lo, cy)); return { z: k, ax: r4(cx), ay: r4(ay), hair: r4(ay + (hair - ay) * k), chin: r4(ay + (chin - ay) * k) }; }
  }
  return { z: 1, ax: 0.5, ay: 0.5, why: "there is no room to come closer without the head reaching the graphics or the captions" };
}

// ── faces (Apple's Vision, on this Mac) ──────────────────────────────────────
const FACES_SRC = join(REPO, "skills", "references", "find-faces.swift");
function facesBin() {
  const st = statSync(FACES_SRC), bin = join(tmpdir(), `static-ads-find-faces-${st.size}-${Math.round(st.mtimeMs)}`);
  if (!existsSync(bin)) { const r = spawnSync("swiftc", ["-O", FACES_SRC, "-o", bin], { encoding: "utf-8" }); if (r.status !== 0) throw new Error(`the face finder could not be built on this Mac (Xcode's command line tools are needed): ${String(r.stderr || r.error?.message || "").trim().slice(0, 300)}`); }
  return bin;
}
/** The faces in each picture: [{ file, faces: [{ x, y, w, h }] }], boxes as fractions from the top-left. */
export function findFaces(paths) {
  const bin = facesBin(), out = [];
  for (let i = 0; i < paths.length; i += 150) {
    const r = spawnSync(bin, paths.slice(i, i + 150), { encoding: "utf-8", maxBuffer: 1 << 26 }); if (r.status !== 0) throw new Error(`the face finder failed: ${String(r.stderr || "").trim().slice(0, 300)}`);
    out.push(...JSON.parse(r.stdout));
  }
  return out.map((x) => ({ file: x.file, faces: (x.faces || []).filter((f) => f.h >= FX.min_face) }));
}
const ff = (args) => { const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { stdio: ["ignore", "ignore", "pipe"], maxBuffer: 1 << 28 }); if (r.status !== 0) throw new Error(`ffmpeg could not do this step: ${String(r.stderr || r.error?.message || "").trim().split("\n").slice(-3).join(" · ").slice(0, 500)}`); };
/**
 * Frames of a stretch of a file, small, `every` a second, and the faces in each: [{ t, faces }]. With `step` (the
 * finished picture) every `step`-th frame is taken itself, so each `t` is that frame's own moment: the fps filter
 * labels a frame up to half a sample early, and a frame labelled 23.5 s was already the next shot.
 */
function facesOver(file, ss, d, dir, every = 3, step = null) {
  rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
  // a stretch of a few frames gives the fps filter nothing to write: its first frame is taken instead
  const brief = ss != null && d < 2 / every;
  ff([...(ss != null ? ["-ss", String(ss), "-t", String(Math.max(d, 0.2))] : []), "-i", file, "-vf", `${step ? `select=not(mod(n\\,${step})),` : brief ? "" : `fps=${every},`}scale=360:-2`, ...(step ? ["-fps_mode", "vfr"] : brief ? ["-frames:v", "1"] : []), "-q:v", "4", join(dir, "f-%05d.jpg")]);
  const names = readdirSync(dir).filter((n) => n.endsWith(".jpg")).sort();
  return findFaces(names.map((n) => join(dir, n))).map((x, i) => ({ t: r3(i / every), faces: x.faces }));
}
/**
 * The faces that are really there. A "face" found in one sampled frame with nothing like it in the frame before or
 * the frame after (within one face's size) is the finder's slip — a hand, a pattern — and is left out: Vision took
 * something by a speaker's hand for a face in a single frame as she reached for the phone, and the cut was refused
 * for a caption on it (2026-12-02). Pure.
 */
export function steadyFaces(frames) {
  const near = (a, list) => (list || []).some((b) => Math.abs(b.x + b.w / 2 - a.x - a.w / 2) <= Math.max(a.w, b.w) && Math.abs(b.y + b.h / 2 - a.y - a.h / 2) <= Math.max(a.h, b.h));
  return frames.map((fr, i) => ({ ...fr, faces: fr.faces.filter((x) => near(x, frames[i - 1]?.faces) || near(x, frames[i + 1]?.faces)) }));
}
/** The part of the frame a face keeps for itself: the box with its hair above and a little either side. */
export const faceKeep = (f) => ({ left: f.x - FX.side * f.w, right: f.x + f.w + FX.side * f.w, top: f.y - FX.hair * f.h, bottom: f.y + f.h });
const crosses = (a, b, gap = FX.gap) => a.left < b.right && a.right > b.left && a.top < b.bottom + gap && a.bottom > b.top - gap;
/** Every graphic or caption that touches a face, with the first moment it does: `things` [{ what, from, to, box, ref? }] against `frames` [{ t, faces }]. Pure. */
export function touches(things, frames) {
  const out = [];
  for (const g of things) for (const fr of frames) { if (fr.t < g.from - 1e-6 || fr.t >= g.to - 1e-6) continue; const boxAt = typeof g.box === "function" ? g.box(fr.t) : g.box; if (!boxAt) continue; if (fr.faces.some((f) => crosses(boxAt, faceKeep(f)))) { out.push({ what: g.what, at: fr.t, ref: g.ref }); break; } }
  return out;
}

// ── the graphics (one page, drawn by headless Chrome) ────────────────────────
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");
/** `*words*` in a graphic's text are set in the accent colour. */
const marked = (text) => esc(String(text).toUpperCase()).replace(/\*([^*]+)\*/g, "<b>$1</b>");
const CROSS = `<svg viewBox="0 0 60 60"><circle cx="30" cy="30" r="30" fill="#FF4D42"/><path d="M20 20L40 40M40 20L20 40" stroke="#fff" stroke-width="6.5" stroke-linecap="round"/></svg>`;
const TICK = `<svg viewBox="0 0 60 60"><circle cx="30" cy="30" r="30" fill="#27C46B"/><path d="M17.5 31L26.5 40L43 22" fill="none" stroke="#fff" stroke-width="6.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const ARROW = `<svg viewBox="0 0 60 60"><path d="M30 8V46M13 31L30 48L47 31" fill="none" stroke="currentColor" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
/**
 * The page that draws every graphic. `items`, timed on the video's clock:
 *   { id, kind: "headline" | "pop" | "cta", text, from, to, font? (the tallest it may be set, in px) }
 *   { id, kind: "list", mark: "cross" | "tick", mode: "tally" | "stack", items: [{ text, from }], from, to }
 *   { id, kind: "tracker", steps: ["Week 1", …], items: [{ step, text, from }], from, to }: the steps in a row, the
 *     one being spoken of lit, the ones before it filled, and under them, on a card, what happens in it
 * The page's `keys(n)` gives each frame's state as a string (the same string, the same picture) and `show(t)` draws
 * a moment and answers where each graphic sits.
 */
export function gfxHtml(items, { accent = "#FFD84A", W = CUT.W, H = CUT.H, fps = CUT.fps } = {}) {
  const top = Math.round(FX.top * H), maxW = Math.round(FX.width * W), ch = FX.card_h, gap = FX.card_gap;
  const data = items.map((g) => ({ ...g, html: g.text ? marked(g.text) : null, steps: (g.steps || []).map((x) => esc(String(x).toUpperCase())), items: (g.items || []).map((x) => ({ ...x, html: marked(x.text) })) }));
  return `<!doctype html><meta charset="utf-8"><style>
@font-face{font-family:Anton;src:url("file://${join(REPO, "assets/fonts/anton/Anton-Regular.ttf")}")}
html,body{margin:0;width:${W}px;height:${H}px;background:transparent;overflow:hidden}
.g{position:absolute;left:0;right:0;top:${top}px;display:none;justify-content:center;align-items:flex-start;will-change:transform,opacity}
.t{font:400 ${FX.max_font}px/1 Anton;color:#fff;letter-spacing:1.5px;white-space:nowrap;-webkit-text-stroke:5px rgba(0,0,0,.85);paint-order:stroke fill;text-shadow:0 5px 20px rgba(0,0,0,.55);padding:2px 0 0}
.t b,.cta b{font-weight:400;color:${accent}}
.row{display:flex;gap:${gap}px;align-items:center;justify-content:center}.col{display:flex;flex-direction:column;gap:${gap}px;align-items:stretch;width:${maxW}px}
.card,.bd{height:${ch}px;border-radius:20px;background:rgba(12,12,12,.86);box-shadow:0 6px 22px rgba(0,0,0,.28);display:flex;align-items:center;box-sizing:border-box}
.card{padding:0 30px 0 16px;gap:18px}.bd{width:${ch}px;justify-content:center}.card svg,.bd svg{width:60px;height:60px;flex:none}
.tx{font:400 54px/1 Anton;color:#fff;letter-spacing:1.2px;white-space:nowrap;padding-top:3px}.card.now{outline:4px solid ${accent};outline-offset:-4px}
.cta{display:flex;align-items:center;gap:26px;color:${accent}}.cta .t{color:${accent}}.cta svg{width:74px;height:74px;flex:none;filter:drop-shadow(0 4px 10px rgba(0,0,0,.6))}
.trk{display:flex;flex-direction:column;align-items:center;gap:${TRACK.gap}px}.chips{display:flex;gap:10px}
.chip{height:${TRACK.chip}px;box-sizing:border-box;padding:3px 26px 0;border-radius:16px;background:rgba(12,12,12,.86);color:rgba(255,255,255,.7);font:400 44px/${TRACK.chip - 3}px Anton;letter-spacing:1.2px;white-space:nowrap;box-shadow:0 6px 22px rgba(0,0,0,.28)}
.lab{height:${ch}px;box-sizing:border-box;padding:0 34px;border-radius:20px;background:rgba(12,12,12,.86);box-shadow:0 6px 22px rgba(0,0,0,.28);display:flex;align-items:center}
.chip.done{background:#fff;color:#111}.chip.now{background:${accent};color:#111}
#m{position:absolute;visibility:hidden;left:0;top:0}
</style><div id="stage"></div><div id="m"></div><script>
const ITEMS = ${JSON.stringify(data)}, FPS = ${fps}, IN = Math.round(${FX.in_s} * FPS), OUT = Math.round(${FX.out_s} * FPS), W = ${W}, H = ${H}, MAXW = ${maxW}, CH = ${ch}, GAP = ${gap};
const MARK = { cross: ${JSON.stringify(CROSS)}, tick: ${JSON.stringify(TICK)} }, ARROW = ${JSON.stringify(ARROW)};
const ease = (p) => 1 - Math.pow(1 - p, 3), back = (p) => { const c = 1.70158, q = p - 1; return 1 + (c + 1) * q * q * q + c * q * q; };
const el = {}, size = {};
function fit(html, cls, start, room) { const m = document.getElementById("m"); let px = start; m.innerHTML = '<span class="' + cls + '" style="font-size:' + px + 'px">' + html + '</span>'; while (px > 30 && m.firstChild.getBoundingClientRect().width > room) { px -= 2; m.firstChild.style.fontSize = px + "px"; } m.innerHTML = ""; return px; }
function init() {
  const stage = document.getElementById("stage");
  for (const g of ITEMS) {
    const d = document.createElement("div"); d.className = "g"; d.id = g.id; stage.appendChild(d); el[g.id] = d;
    if (g.kind === "list") g.items.forEach((x, i) => { size[g.id + ":" + i] = fit(x.html, "tx", 54, (g.mode === "stack" ? MAXW : MAXW - i * (CH + GAP)) - 16 - 60 - 18 - 30); });
    else if (g.kind === "tracker") g.items.forEach((x, i) => { size[g.id + ":" + i] = fit(x.html, "tx", 58, MAXW - 68); });
    else if (g.kind === "cta") { size[g.id] = fit(g.html, "t", g.font || ${FX.max_font}, MAXW - 2 * (74 + 26)); d.innerHTML = '<div class="cta"><span class="ar">' + ARROW + '</span><span class="t" style="font-size:' + size[g.id] + 'px">' + g.html + '</span><span class="ar">' + ARROW + '</span></div>'; }
    else { size[g.id] = fit(g.html, "t", g.font || ${FX.max_font}, MAXW); d.innerHTML = '<span class="t" style="font-size:' + size[g.id] + 'px">' + g.html + '</span>'; }
  }
}
function state(t) {
  const out = [];
  for (const g of ITEMS) {
    if (t < g.from - 1e-6 || t >= g.to - 1e-6) continue;
    const s = { id: g.id, p: Math.min(IN, Math.round((t - g.from) * FPS) + 1), o: Math.min(OUT, Math.round((g.to - t) * FPS)) };
    if (g.kind === "list" || g.kind === "tracker") { let k = 0; g.items.forEach((x, i) => { if (t >= x.from - 1e-6) k = i; }); s.k = k; s.kp = Math.min(IN, Math.round((t - Math.max(g.from, g.items[k].from)) * FPS) + 1); }
    if (g.kind === "cta") s.ph = Math.round((t - g.from) * FPS) % 24;
    out.push(s);
  }
  return out;
}
function keys(n) { const out = []; for (let f = 0; f < n; f++) { const s = state(f / FPS); out.push(s.length ? JSON.stringify(s) : ""); } return out; }
function card(g, i, now, kp) { const a = kp == null ? 1 : ease(kp / IN); return '<div class="card' + (now && g.mode === "stack" ? " now" : "") + '" style="' + (kp == null ? "" : "opacity:" + a + ";transform:translateX(" + (-46 * (1 - a)) + "px)") + '">' + MARK[g.mark] + '<span class="tx" style="font-size:' + size[g.id + ":" + i] + 'px">' + g.items[i].html + '</span></div>'; }
function show(t) {
  for (const id in el) el[id].style.display = "none";
  const rects = [];
  for (const s of state(t)) {
    const g = ITEMS.find((x) => x.id === s.id), d = el[s.id], a = ease(s.p / IN), fade = s.o / OUT; d.style.display = "flex"; d.style.opacity = "";
    if (g.kind === "list") {
      let h = ""; if (g.mode === "stack") { for (let i = 0; i <= s.k; i++) h += card(g, i, i === s.k, i === s.k ? s.kp : null); h = '<div class="col">' + h + '</div>'; }
      else { for (let i = 0; i < s.k; i++) h += '<div class="bd">' + MARK[g.mark] + '</div>'; h = '<div class="row">' + h + card(g, s.k, true, s.kp) + '</div>'; }
      d.innerHTML = h; d.style.opacity = fade; d.style.transform = "";
    } else if (g.kind === "tracker") {
      const it = g.items[s.k], ka = ease(s.kp / IN);
      d.innerHTML = '<div class="trk"><div class="chips">' + g.steps.map((x, i) => '<span class="chip' + (i < it.step ? " done" : i === it.step ? " now" : "") + '">' + x + '</span>').join("") + '</div><div class="lab" style="opacity:' + ka + ';transform:translateY(' + (14 * (1 - ka)) + 'px)' + (it.html ? "" : ";visibility:hidden") + '"><span class="tx" style="font-size:' + size[g.id + ":" + s.k] + 'px">' + (it.html || "&nbsp;") + '</span></div></div>';      // a step just named, before what happens in it is said: the row alone, the line's room kept
      d.style.opacity = a * fade; d.style.transform = "";
    } else if (g.kind === "pop") { d.style.opacity = Math.min(1, s.p / 3) * fade; d.style.transform = "scale(" + (0.55 + 0.45 * back(s.p / IN)) + ")"; }
    else { d.style.opacity = a * fade; d.style.transform = "translateY(" + (-22 * (1 - a)) + "px) scale(" + (0.94 + 0.06 * a) + ")"; if (g.kind === "cta") { const y = 9 * Math.sin(2 * Math.PI * s.ph / 24); d.querySelectorAll(".ar").forEach((x) => { x.style.transform = "translateY(" + y + "px)"; x.style.display = "flex"; }); } }
    const r = d.firstElementChild.getBoundingClientRect(); rects.push({ id: s.id, left: r.left / W, right: r.right / W, top: r.top / H, bottom: r.bottom / H });
  }
  return rects;
}
</script>`;
}
/** The tracker's row of steps: its height and the space under it, in px. */
export const TRACK = { chip: 66, gap: 10 };
/** A list as a stack needs this much of the frame's height under the band's top. */
export const stackHeight = (n, H = CUT.H) => (n * FX.card_h + (n - 1) * FX.card_gap) / H;

// ── the plan on the clock: what is shown, when, one at a time ────────────────
/** How long each kind stays up at least, the pause between two graphics, and how short or long a cutaway may be (seconds). */
export const SHOW = { headline: 1.2, pop: 1.4, cta: 1, list: 1.5, tracker: 2, between: 0.12, cut_min: 1.2, cut_max: 4.5 };
/**
 * Words never put on screen, whatever is said: a judgement of the viewer's body or of how they feel about it (Meta
 * refuses adverts that assert a personal attribute), and what the standing rules keep off every ad. "Fat" as the
 * thing lost is not a judgement ("drop body fat"); as what a person is or feels, it is ("feeling fat").
 */
export const SHOWN_NEVER = /\b(overweight|obese|(?:feel(?:ing)?|look(?:ing)?|being|be|are|you're|youre|i'm|im|am|is|get(?:ting)?|too|so)\s+fat|flabby|chubby|ugly|out of shape|not happy|unhappy|not confident|insecure|ashamed|embarrass\w*|lazy|free|guarantee\w*)\b/i;
const toks = (s) => norm(String(s ?? "").replace(/\*/g, "")).split(" ").filter(Boolean);
/** `text`'s words, in their order, among `words` (the words said): a graphic shortens a line by leaving words out, never by rewording. Pure. */
export function saidIn(text, words) { let i = 0; for (const t of toks(text)) { while (i < words.length && words[i] !== t) i++; if (i >= words.length) return false; i++; } return true; }
/** The words said between two moments, line by line in order: every line that sounds in that stretch, whole. */
const wordsOver = (clock, from, to) => [...clock.lines.values()].filter((L) => L.from < to && L.to > from).sort((a, b) => a.from - b.from).flatMap((L) => L.words.flatMap((w) => toks(w.text)));
const nameOf = (g) => `"${(g.text || (g.steps ? g.steps.join(" · ") : (g.items || []).map((x) => x.text).filter(Boolean).join(" / "))).replace(/\*/g, "")}"`;
/**
 * A plan's graphics on the video's clock, settled (pure) → { graphics, notes }:
 *  - one that cannot be placed (its line is not in the cut, its words are not said there) is left out and said;
 *  - **the words shown are the speaker's own**: a graphic's words are words said in the line it is shown with (the
 *    next line too when it stays up into it), in the same order, shortened only by leaving words out — one that is
 *    reworded is left out; so is one with a word from `SHOWN_NEVER` or one the ad rules refuse (`onAd(text)` → problems);
 *  - **one at a time**: a graphic ends before the next begins; one left too brief to read (`SHOW`) is kept up a
 *    little longer where the band is free, else left out.
 */
export function settleGraphics(list, clock, { onAd = null } = {}) {
  const notes = [], out = [], all = [...clock.lines.values()].sort((a, b) => a.from - b.from).flatMap((L) => L.words.flatMap((w) => toks(w.text)));
  const wrong = (text, from, to) => {
    const never = SHOWN_NEVER.exec(String(text)); if (never) return `"${never[0]}" is never put on screen`;
    const ad = onAd ? onAd(String(text).replace(/\*/g, "")) : []; if (ad.length) return `an ad may not show it (${ad[0]})`;
    if (!saidIn(text, wordsOver(clock, from + 0.01, from + 0.3)) && !saidIn(text, wordsOver(clock, from + 0.01, Math.max(to, from + 0.3)))) return "those are not the words said there, in that order";
    return null;
  };
  for (const [i, g] of (list || []).entries()) {
    if (g.off) continue;
    try {
      if (!["headline", "pop", "cta", "list", "tracker"].includes(g.kind)) throw new Error(`"${g.kind}" is not a kind of graphic`);
      const from0 = timeAt(g.from ?? 0, clock), listed = g.kind === "list" || g.kind === "tracker", items = [];
      for (const x of g.items || []) { try { items.push({ text: String(x.text ?? ""), from: timeAt(x.from, clock), ...(x.step != null ? { step: x.step } : {}) }); } catch (e) { notes.push(`${nameOf(g)}: "${x.text}" is left out (${e.message})`); } }
      items.sort((a, b) => a.from - b.from);
      const from = listed && items.length ? Math.min(from0, items[0].from) : from0;
      const to = g.kind === "cta" ? clock.seconds : g.hold != null ? Math.min(clock.seconds, from + g.hold) : timeAt(g.to ?? { end: true }, clock);
      if (g.kind === "tracker") { const bad = (g.steps || []).find((st) => !saidIn(st, all) || SHOWN_NEVER.test(st)); if (bad || (g.steps || []).length < 2) throw new Error(bad ? `"${bad}" is not said in the video` : "a tracker needs two steps or more"); }
      if (listed) {
        const kept = items.filter((x, k) => { if (!x.text) return true; const why = wrong(x.text, x.from, items[k + 1]?.from ?? to); if (why) notes.push(`${nameOf(g)}: "${x.text}" is left out: ${why}`); return !why; });
        if (g.kind === "tracker" && kept.some((x) => !(x.step >= 0 && x.step < g.steps.length))) throw new Error("a line of the tracker belongs to no step");
        if (kept.filter((x) => x.text).length < (g.kind === "list" ? 2 : 1)) throw new Error(g.kind === "list" ? "a list needs two items or more that are said" : "none of its lines is said");
        // a list is on screen from its first item that is shown; a tracker's row may come up before its first line
        out.push({ id: `g${i}`, i, kind: g.kind, mark: g.mark === "cross" ? "cross" : "tick", text: null, steps: g.steps || null, items: kept, from: g.kind === "list" ? kept[0].from : Math.min(from, kept[0].from), to });
      } else {
        if (!String(g.text || "").trim()) throw new Error("it has no words");
        const why = wrong(g.text, from, to); if (why) throw new Error(why);
        out.push({ id: `g${i}`, i, kind: g.kind, mark: null, text: String(g.text), steps: null, items: [], from, to });
      }
    } catch (e) { notes.push(`${nameOf(g)} is not shown: ${e.message}`); }
  }
  out.sort((a, b) => a.from - b.from);
  const kept = [];
  for (const g of out) {
    const prev = kept.at(-1);
    if (prev && g.from < prev.to + SHOW.between) {      // the band is one graphic's at a time: the earlier one ends as the next begins
      prev.to = r3(g.from - SHOW.between);
      if (prev.to - prev.from < SHOW[prev.kind] * 0.75) { kept.pop(); notes.push(`${nameOf(prev)} is not shown: ${nameOf(g)} follows too soon for it to be read`); }
      else prev.items = prev.items.filter((x) => x.from < prev.to - 0.3);
    }
    kept.push(g);
  }
  return {
    notes, graphics: kept.filter((g, k) => {
      const room = (kept[k + 1]?.from ?? clock.seconds + SHOW.between) - SHOW.between;
      if (g.to - g.from < SHOW[g.kind]) g.to = r3(Math.min(room, g.from + SHOW[g.kind]));
      if (g.to - g.from >= SHOW[g.kind] * 0.75) return true;
      notes.push(`${nameOf(g)} is not shown: ${r2(g.to - g.from)} s is too brief to read`); return false;
    }),
  };
}
/** Where in a clip a cutaway of `d` seconds starts: the clip's usual start (a little in), else after what the video already shows of it, never the same stretch twice where there is room. Pure. */
export function startFor(d, L, used = []) {
  if (!Number.isFinite(L)) return 0.3;
  const usual = Math.max(0.3, 0.15 * L), fits = (s) => s >= 0 && s + d <= L - 0.1 && !used.some(([a, b]) => s < b + 0.2 && s + d > a - 0.2);
  return r3([usual, ...used.map(([, b]) => b + 0.3).sort((x, y) => x - y), 0.3].find(fits) ?? Math.max(0, Math.min(usual, L - d - 0.1)));
}
/**
 * A plan's cutaways on the clock, settled (pure) → { cutaways, notes }: in order, never two at once, none shorter
 * than `SHOW.cut_min` (left out, and said) or longer than `SHOW.cut_max` (cut short); a cutaway that names no start
 * takes one by `startFor` — `pieces` are the plain cut's own, so a clip already on screen is not shown from the same
 * moment again.
 */
export function settleCutaways(list, clock, { lengths = {}, pieces = [] } = {}) {
  const notes = [], out = [], used = {}, timed = [];
  for (const p of pieces) (used[p.v[0]] ||= []).push([p.v[1], p.v[2]]);
  for (const c of list || []) { if (c.off) continue; try { if (!(c.clip in lengths)) throw new Error("that clip is not among this shoot's files"); timed.push({ c, from: timeAt(c.from, clock), to: timeAt(c.to ?? { end: true }, clock) }); } catch (e) { notes.push(`the cutaway to ${c.clip} is left out: ${e.message}`); } }
  let last = 0;
  for (const { c, from: f0, to: t0 } of timed.sort((a, b) => a.from - b.from)) {
    const from = Math.max(f0, last), to = Math.min(t0, from + SHOW.cut_max), d = to - from;
    if (d < SHOW.cut_min) { notes.push(`the cutaway to ${c.clip} at ${r2(from)} s is left out: ${r2(Math.max(0, d))} s is too short to read as a shot`); continue; }
    const L = lengths[c.clip] ?? Infinity, ss = c.ss ?? startFor(d, L, used[c.clip] || []);
    (used[c.clip] ||= []).push([ss, ss + d]); out.push({ from: r3(from), to: r3(to), clip: c.clip, ss: r3(ss) }); last = to;
  }
  return { cutaways: out, notes };
}
/**
 * Footage too short for the line it is under holds its last frame in the plain cut. Here that stretch is shown on
 * another of the shoot's footage clips instead — the one the video shows least, long enough for it — from a moment
 * before the frame would freeze (a shot of `SHOW.cut_min` at least). A stretch a planned cutaway already covers is
 * left alone. `pool` [{ key, seconds }]. Pure. → { cutaways: [{ from, to, clip, ss, fill: true }], notes }
 */
export function holdFills(plan, { lengths = {}, pool = [], cutaways = [] } = {}) {
  const used = {}, use = (k, a, b) => (used[k] ||= []).push([a, b]), holds = []; let at = 0;
  for (const c of cutaways) use(c.clip, c.ss, c.ss + (c.to - c.from));
  for (const p of plan.pieces) {
    const d = p.a[2] - p.a[1], from0 = at, to = at + d, L = lengths[p.v[0]]; at = to; use(p.v[0], p.v[1], Math.min(p.v[2], L ?? p.v[2]));
    if (!p.footage || !Number.isFinite(L) || p.v[2] <= L + 0.05) continue;
    const from = from0 + Math.max(0, L - p.v[1]), last = holds.at(-1);
    if (last && last.line === p.line && last.clip === p.v[0] && Math.abs(last.to - from) < 0.06) last.to = to; else holds.push({ line: p.line, clip: p.v[0], from, to, start: from0 });
  }
  const secs = (k) => (used[k] || []).reduce((n, [a, b]) => n + Math.max(0, b - a), 0), out = [], notes = [];
  for (const h of holds) {
    const from = Math.max(0, Math.min(h.from - 0.1, h.to - SHOW.cut_min)), need = h.to - from;
    if (cutaways.some((c) => c.from < h.to && c.to > from)) continue;
    const pick = pool.filter((c) => c.key !== h.clip && (lengths[c.key] ?? c.seconds ?? 0) >= need + 0.3).sort((x, y) => secs(x.key) - secs(y.key))[0];
    if (!pick) continue;
    const ss = startFor(need, lengths[pick.key] ?? pick.seconds, used[pick.key] || []); use(pick.key, ss, ss + need);
    out.push({ from: r3(from), to: r3(h.to), clip: pick.key, ss: r3(ss), fill: true });
    notes.push(`line ${h.line}: ${h.clip} runs out ${r2(h.to - h.from)} s before the line ends, so ${pick.key} is shown from there instead of a held frame`);
  }
  return { cutaways: out, notes };
}
/** The closer framing a stretch is given when its plan names none: a little for a face already large in the frame, more for a wide shot. */
export const zoomFor = (faces) => { const h = median(faces.map((f) => f.h)); return h == null || h >= 0.15 ? 1.1 : 1.15; };

// ── the plan itself: the shoot's effects.json, written by hand or drafted by the agent ───────────
export const EFFECTS_FILE = "effects.json";
const saidOf = (row) => row.parts.map((p) => digitsIn(p.takes[p.pick].spoken)).join(" ");
const liveRows = (sheet) => sheet.lines.filter((r) => !r.drop && !r.missing && r.parts?.every((p) => p.takes?.[p.pick]));
/** What a drafted plan was written for: the lines as said and the footage with what it shows. A change in either makes the plan stale. */
export function effectsKey(shoot, sheet) { return createHash("sha1").update(JSON.stringify([liveRows(sheet).map((r) => [r.n, saidOf(r)]), footagePool(shoot).map((c) => [c.key, c.shows])])).digest("hex").slice(0, 16); }
export function readEffects(gymDir, id) { const f = join(shootDir(resolve(gymDir), id), EFFECTS_FILE); if (!existsSync(f)) return null; try { return JSON.parse(readFileSync(f, "utf-8")); } catch { throw new Error("this shoot's effects plan cannot be read: plan it again"); } }
/** Written over nothing: the plan it replaces is kept beside it under its date (retire, never delete). */
function writeEffects(gymDir, id, spec, { keep = false } = {}) {
  const dir = shootDir(resolve(gymDir), id), f = join(dir, EFFECTS_FILE);
  if (keep && existsSync(f)) renameSync(f, join(dir, `effects-${new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "")}.json`));
  writeFileSync(f, JSON.stringify(spec, null, 2) + "\n"); return spec;
}
/**
 * A line said twice in a row — a false start the sheet kept as a line of its own — is left out of an effects cut:
 * the lines (in order, `{ n, said }`) whose words the NEXT line begins with again and goes on from. Pure.
 */
export function falseStarts(rows) {
  const out = [];
  for (let i = 0; i + 1 < rows.length; i++) {
    const a = toks(rows[i].said), b = toks(rows[i + 1].said); if (a.length < 4 || b.length < a.length) continue;
    const head = b.slice(0, a.length + 3); let k = 0, hit = 0; for (const t of a) { const at = head.indexOf(t, k); if (at >= 0) { hit++; k = at + 1; } }
    if (hit >= 0.85 * a.length) out.push(rows[i].n);
  }
  return out;
}
/** The shoot's sheet, timings and plain plan, with the given lines (else the false starts) left out of THIS cut: the sheet itself keeps them. */
async function planOf(gymDir, id, { drop = null, deps = {} } = {}) {
  const shoot = syncFiles(gymDir, readShoot(gymDir, id)), sheet = buildSheet(shoot);
  if (!sheet.can_cut) throw new Error(sheet.unread ? "listen to every file first: the sheet is not complete" : "the sheet is not ready to cut: every line needs a take (or to be left out), and a voice-only take needs footage under it");
  const key = effectsKey(shoot, sheet), out = (drop ?? falseStarts(liveRows(sheet).map((r) => ({ n: r.n, said: saidOf(r) })))).filter((n) => sheet.lines.some((r) => r.n === n && !r.drop));
  for (const n of out) sheet.lines.find((r) => r.n === n).drop = true;
  const timings = await timeTakes(shoot, sheet, { hear: deps.hear, levelsOf: deps.levelsOf, log: () => {} });
  const files = Object.fromEntries(shoot.files.map((f) => [f.key, { seconds: f.read?.seconds, path: f.path, video: !!f.read?.video }])), tighten = shoot.choices?.tighten !== false;
  const plan = planCut(sheet, timings, { files, tighten });
  if (!plan.pieces.length) throw new Error("nothing could be cut: no voice was found in the takes the sheet picked");
  return { shoot, sheet, timings, files, plan, clock: clockOf(plan), tighten, drop: out, key };
}
/**
 * The planner's answer, flat: one row for each piece of text that appears (a list's or a tracker's rows share a
 * `group`), every field asked for — given lists inside lists with fields left to choice, the model answered with
 * lists that had nothing in them (the first live try, 2026-12-02).
 */
const STR = { type: "STRING" }, INT = { type: "INTEGER" };
const EFFECTS_SCHEMA = { type: "OBJECT", properties: {
  graphics: { type: "ARRAY", items: { type: "OBJECT", properties: { kind: { type: "STRING", enum: ["headline", "list", "tracker", "pop", "cta"] }, group: INT, line: INT, at: STR, until: INT, text: STR, mark: { type: "STRING", enum: ["cross", "tick", "none"] }, step: STR }, required: ["kind", "group", "line", "at", "until", "text", "mark", "step"] } },
  closer: { type: "ARRAY", items: { type: "OBJECT", properties: { line: INT, from: STR, to: STR }, required: ["line", "from", "to"] } },
  cutaways: { type: "ARRAY", items: { type: "OBJECT", properties: { line: INT, from: STR, to: STR, clip: STR }, required: ["line", "from", "to", "clip"] } },
}, required: ["graphics", "closer", "cutaways"] };
/** The planner's rows gathered into graphics: a list's or tracker's rows (one `group`) become its items, a tracker's stages the order they are first named in. Graphics already gathered pass through. Pure. */
export function gathered(rows) {
  const out = [], groups = new Map(), tidy = (x) => String(x ?? "").replace(/\s+/g, " ").trim();
  for (const r of rows || []) {
    if (!r || r.items || !["list", "tracker"].includes(r.kind)) { if (r) out.push(r); continue; }
    const key = `${r.kind}:${r.group ?? 0}`; let g = groups.get(key);
    if (!g) { g = { kind: r.kind, line: r.line, until: r.until, mark: r.mark, ...(r.kind === "tracker" ? { steps: [] } : {}), items: [] }; groups.set(key, g); out.push(g); }
    let step = null;
    if (r.kind === "tracker") { const name = tidy(r.step); step = g.steps.findIndex((x) => norm(x) === norm(name)); if (step < 0 && name) step = g.steps.push(name) - 1; }
    if (tidy(r.text)) g.items.push({ text: tidy(r.text), line: r.line, at: r.at, ...(step != null ? { step: step + 1 } : {}) });
    if (Number(r.until) > Number(g.until || 0)) g.until = r.until;
  }
  return out;
}
const clipNames = (keys, clips) => { const cs = keys.map((k) => clips.findIndex((c) => c.key === k)).filter((i) => i >= 0).map((i) => `C${i + 1}`); return cs.length ? ` (${cs.join(", ")})` : ""; };
/** What the planner is told: `lines` [{ n, from, to, said, footage: [clip keys] | null }], `clips` [{ key, shows, seconds }]. */
export function buildEffectsPrompt({ lines, clips }) {
  return [
    "A short vertical video advert for a gym has been cut from the gym's own footage: one person speaks, to the camera or over footage of the gym. It is now being given on-screen graphics, a closer framing on some sentences and short cutaways to footage, so that someone watching with the sound off, or joining half-way, follows what is being said, and so the video holds the eye. Plan them.",
    "THE VIDEO, line by line: its number, how it is shown, when it runs, and its words EXACTLY as spoken:\n" + lines.map((l) => `L${l.n} [${r2(l.from)}–${r2(l.to)} s · ${l.footage ? `over footage${clipNames(l.footage, clips)}` : "to camera"}] ${l.said}`).join("\n"),
    clips.length ? "FOOTAGE on file (clips where nobody speaks), each with what it shows:\n" + clips.map((c, i) => `C${i + 1} (${Math.round(c.seconds)} s): ${c.shows || "not described"}`).join("\n") : "There is NO footage on file: plan no cutaways.",
    [
      "1. GRAPHICS: words set above the speaker's head. Only ONE is on screen at a time, so they must not overlap in time. The kinds:",
      '- "headline": ONE short line of 2 to 5 words for the point of a passage. The video\'s first line should have one, up from the first frame: the hook.',
      '- "list": where the speaker counts through things (mistakes, things you get, things you do not need, principles). 2 to 5 items of 1 to 4 words each; each item appears as it is said. "mark" is "cross" for mistakes, things to avoid and things the viewer does not need, "tick" for what the viewer gets and what is right.',
      '- "tracker": where the speaker walks through stages in time ("week 1 … week 2 … week 6"). "steps" are the stages as said, one or two words each ("Week 1"); each item is a short line of what happens in a stage, with "step" the number of its stage counting from 1; up to 3 items a stage.',
      '- "pop": one key number or phrase of 2 to 4 words, large, as it is said: the number of places, the length of the programme, a turn of the argument ("it\'s not your fault").',
      '- "cta": ONLY where the speaker tells the viewer to click or tap the link: those words (3 to 5). It stays to the end of the video.',
      "THE WORDS SHOWN ARE THE SPEAKER'S OWN. Every graphic's words are words spoken in the line it goes with, in the same order, shortened only by leaving words out: never a word that is not spoken there, never reworded, never tidied (a number may be written as a digit). Put *asterisks* round the one to three words of a headline or pop that matter most.",
      "NEVER show words that judge the viewer's body or how they feel about it (overweight, out of shape, not happy with how you look, not confident), the word free, a guarantee, a price, or a number of kilos, pounds or sizes. A line like that simply gets no graphic.",
      "COVER THE VIDEO: a new graphic about every 4 to 7 seconds — the hook, the point of each passage as a headline, every list, the key number, the call to action. A stretch of more than 8 seconds with nothing on screen is a gap: give it a headline made of its own words (unless those are words never shown). Where the speaker counts through things, the list is the most useful graphic there is. Only a line whose words would add nothing stays bare.",
      'Answer the graphics as ROWS, one row for each piece of text that appears. A headline, pop or cta is ONE row. A list is one row PER ITEM, and a tracker one row PER LINE of what happens in a stage; the rows of one list or one tracker share a "group" number (1 for the first list or tracker, 2 for the next, and so on; 0 for a headline, pop or cta). Every row has all of: "kind"; "group"; "line" (the line in which this text appears); "at" (the 2 to 4 consecutive spoken words of that line at which it appears, copied exactly; "" only for the headline of the video\'s first line); "until" (the last line it stays up through: for a headline or pop usually its own line, for the rows of a list or tracker the line of its last item); "text" (the words shown); "mark" ("cross" or "tick" for a list row, "none" otherwise); "step" (for a tracker row the name of its stage as spoken, such as "Week 1"; "" otherwise).',
      "2. CLOSER: lines, or part of a line, shown in a closer framing, as if cut to a second camera. Roughly every other sentence said to camera; never the video's first line; never a line shown over footage. The line of a pop and the line of the call to action are good ones. Give \"line\", and \"from\" / \"to\": the spoken words where it starts / ends when it is part of the line, \"\" for the line's own start / end.",
      "3. CUTAWAYS: while the voice carries on, about 1.5 to 3 seconds of a footage clip that SHOWS what is being said at that moment: the body scan when the scan is spoken of, a workout when training is, the bike when cardio is. Only in lines said to camera; never the first line; never the call to action; no more than about one in every ten seconds; never a clip that does not show the thing. Give \"line\", \"from\" and \"to\" (the spoken words where the cutaway starts, and the words at which the speaker is back on screen) and \"clip\" (its C number).",
    ].join("\n"),
    "Answer with the three lists, each as full as the video deserves: a 45-second video usually has seven to twelve graphics (a list or a tracker counting as one), four to eight closer framings and, where there is footage that fits, two to four cutaways. Every \"at\", \"from\" and \"to\" is a run of consecutive words copied exactly from that line, or \"\".",
  ].join("\n\n");
}
/**
 * The planner's answer made into a plan, in code (pure) → { spec, notes }: every time an anchor on a line's own
 * words (words that are not said there fall back to the line itself), a list item anchored where its own words
 * begin, a tracker's stage shown from the moment it is named, the first line and footage lines never closer, no
 * cutaway in the first line, over the call to action, or to a clip that is not there. What the words may say is
 * settled when the cut is made (`settleGraphics`): this only shapes the plan.
 */
export function planFromDraft(answer, { clock, clips = [], lines = [] }) {
  const notes = [], order = [...clock.lines.keys()].sort((a, b) => clock.lines.get(a).from - clock.lines.get(b).from), first = order[0], has = (n) => clock.lines.has(n);
  const footageLine = (n) => !!lines.find((l) => l.n === n)?.footage, tidy = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
  const says = (line, phrase) => { if (!tidy(phrase)) return false; try { timeAt({ line, at: phrase }, clock); return true; } catch { return false; } };
  const at = (line, ...phrases) => { const p = phrases.map(tidy).find((x) => says(line, x)); return p ? { line, at: p } : { line }; };
  const head = (text, n) => toks(text).slice(0, n).join(" ");
  // where a stretch ends: just before the words named, or the line's end when they are its last words (the planner often names the last words of a stretch, not the first after it)
  const lastWord = (line) => toks(clock.lines.get(line).words.at(-1)?.text).at(-1), upTo = (line, phrase) => (says(line, phrase) && toks(phrase).at(-1) !== lastWord(line) ? { line, at: tidy(phrase) } : { line, end: true });
  const graphics = [];
  for (const g of gathered(answer?.graphics)) {
    if (!has(g.line)) { notes.push(`a ${g.kind || "graphic"} was planned for line ${g.line}, which is not in the cut: left out`); continue; }
    const until = has(g.until) && clock.lines.get(g.until).from >= clock.lines.get(g.line).from ? g.until : g.line;
    if (g.kind === "list" || g.kind === "tracker") {
      const steps = g.kind === "tracker" ? (g.steps || []).map(tidy).filter(Boolean) : null;
      let items = (g.items || []).filter((x) => x && tidy(x.text) && has(x.line)).map((x) => ({ text: tidy(x.text), from: at(x.line, x.at, head(x.text, 2), head(x.text, 1)), ...(steps ? { step: Number(x.step) - 1 } : {}) }));
      if (steps) {      // a stage lights up when it is named, before what happens in it is said
        const named = [];
        steps.forEach((st, s) => { const mine = items.filter((x) => x.step === s).sort((a, b) => timeAt(a.from, clock) - timeAt(b.from, clock))[0]; if (!mine || !says(mine.from.line, st)) return; const when = { line: mine.from.line, at: st }; if (timeAt(when, clock) < timeAt(mine.from, clock) - 0.2) named.push({ text: "", from: when, step: s }); });
        items = [...items, ...named];
      }
      items.sort((a, b) => timeAt(a.from, clock) - timeAt(b.from, clock));
      if (!items.length) { notes.push(`a ${g.kind} with nothing in it was left out`); continue; }
      const lastLine = [until, ...items.map((x) => x.from.line)].sort((a, b) => clock.lines.get(b).to - clock.lines.get(a).to)[0];
      graphics.push({ kind: g.kind, ...(steps ? { steps } : { mark: g.mark === "cross" ? "cross" : "tick" }), from: items[0].from, to: { line: lastLine, end: true, plus: -0.1 }, items });
    } else if (["headline", "pop", "cta"].includes(g.kind)) {
      if (!tidy(g.text)) continue;
      const from = g.line === first && !tidy(g.at) ? 0.15 : tidy(g.at) ? at(g.line, g.at, head(g.text, 2)) : { line: g.line, plus: 0.1 };
      graphics.push({ kind: g.kind, text: tidy(g.text), from, to: g.kind === "cta" ? { end: true } : { line: until, end: true, plus: -0.1 } });
    } else notes.push(`"${g.kind}" is not a kind of graphic: left out`);
  }
  const ctaLines = new Set(graphics.filter((g) => g.kind === "cta").map((g) => (typeof g.from === "object" ? g.from.line : first)));
  const closer = [];
  for (const c of answer?.closer || []) { if (!has(c.line) || c.line === first || footageLine(c.line)) continue; closer.push({ from: says(c.line, c.from) ? { line: c.line, at: tidy(c.from) } : { line: c.line }, to: upTo(c.line, c.to) }); }
  const cutaways = [];
  for (const c of answer?.cutaways || []) {
    const clip = clips[Number(String(c.clip).replace(/\D/g, "")) - 1];
    if (!has(c.line) || !clip) { notes.push(`a cutaway to ${c.clip} in line ${c.line} was left out: ${clip ? "that line is not in the cut" : "there is no such clip"}`); continue; }
    if (c.line === first || ctaLines.has(c.line)) { notes.push(`a cutaway in line ${c.line} was left out: the ${c.line === first ? "first line" : "call to action"} stays on the speaker`); continue; }
    // a cutaway long enough to read as a shot: to the words named, else through them, else to the line's end, else two seconds
    const from = says(c.line, c.from) ? { line: c.line, at: tidy(c.from) } : { line: c.line }, t0 = timeAt(from, clock), short = (to) => timeAt(to, clock) - t0 < SHOW.cut_min;
    let to = upTo(c.line, c.to);
    if (short(to) && says(c.line, c.to)) to = { line: c.line, after: tidy(c.to) };
    if (short(to)) to = clock.lines.get(c.line).to - t0 <= SHOW.cut_max ? { line: c.line, end: true } : { ...from, plus: 2 };
    cutaways.push({ from, to, clip: clip.key });
  }
  return { spec: { closer, cutaways, graphics }, notes };
}
/**
 * The agent plans a shoot's effects: ONE text call (the owner's click), told the video line by line as spoken and
 * the footage on file; its answer is shaped in code (`planFromDraft`) and saved as the shoot's effects.json
 * (`by: "agent"`, the plan it replaces kept beside it). A line said twice in a row is left out by rule
 * (`falseStarts`). Nothing is cut here. → { spec, notes, calls }
 */
export async function draftEffects({ gymDir: givenDir, id, ask = null, model = null, deps = {}, log = () => {} }) {
  const gymDir = resolve(givenDir), P = await planOf(gymDir, id, { deps }), clips = footagePool(P.shoot);
  const lines = [...P.clock.lines.entries()].sort((a, b) => a[1].from - b[1].from).map(([n, L]) => { const ft = [...new Set(P.plan.pieces.filter((p) => p.line === n && p.footage).map((p) => p.v[0]))]; return { n, from: L.from, to: L.to, said: L.words.map((w) => w.text).join(" "), footage: ft.length ? ft : null }; });
  const call = ask || (await import("./check-visual.mjs")).callVision, m = model || (await import("./draft-copy.mjs")).COPY_MODEL;
  log(`planning the effects for ${lines.length} lines (one text call) …`);
  const answer = await call(null, buildEffectsPrompt({ lines, clips }), EFFECTS_SCHEMA, { model: m });
  const { spec, notes } = planFromDraft(answer, { clock: P.clock, clips, lines });
  if (P.drop.length) notes.unshift(`line${P.drop.length === 1 ? "" : "s"} ${P.drop.join(", ")} ${P.drop.length === 1 ? "is" : "are"} left out of this cut: the next line says the same words again and goes on`);
  const saved = writeEffects(gymDir, id, { by: "agent", drafted: new Date().toISOString(), key: P.key, drop: P.drop, ...spec, notes }, { keep: true });
  log(`planned: ${spec.graphics.length} graphic${spec.graphics.length === 1 ? "" : "s"}, ${spec.closer.length} closer framing${spec.closer.length === 1 ? "" : "s"}, ${spec.cutaways.length} cutaway${spec.cutaways.length === 1 ? "" : "s"}`);
  for (const x of notes) log(`  note: ${x}`);
  return { spec: saved, notes, calls: 1 };
}
/** The plan as the panel shows it: who wrote it, whether the shoot has changed since, and each thing it puts on screen. No call. */
export function effectsView(gymDir, id, { shoot = null, sheet = null } = {}) {
  const spec = readEffects(gymDir, id); if (!spec) return null;
  const sh = shoot || syncFiles(resolve(gymDir), readShoot(resolve(gymDir), id)), st = sheet || buildSheet(sh), shows = Object.fromEntries(footagePool(sh).map((c) => [c.key, c.shows]));
  const lineOf = (a) => (a && typeof a === "object" && a.line != null ? a.line : null);
  return {
    by: spec.by === "agent" ? "agent" : "hand", drafted: spec.drafted || null, stale: !!spec.key && spec.key !== effectsKey(sh, st), drop: spec.drop || [], closer: (spec.closer || []).length, closer_off: !!spec.closer_off, notes: spec.notes || [],
    graphics: (spec.graphics || []).map((g, i) => ({ i, kind: g.kind, mark: g.kind === "list" ? g.mark || "tick" : null, words: g.text ? String(g.text).replace(/\*/g, "") : null, steps: g.steps || null, items: (g.items || []).map((x) => x.text).filter(Boolean), line: lineOf(g.from) ?? lineOf(g.items?.[0]?.from), off: !!g.off })),
    cutaways: (spec.cutaways || []).map((c, i) => ({ i, clip: c.clip, shows: shows[c.clip] || "", line: lineOf(c.from), off: !!c.off })),
  };
}
/** The owner leaves one thing of the plan out, or puts it back: { graphic: i | cutaway: i, off } or { closer: false | true } (every closer framing). The plan keeps it, switched off. */
export function setEffect(gymDir, id, { graphic = null, cutaway = null, closer = null, off = true } = {}) {
  const spec = readEffects(gymDir, id); if (!spec) throw new Error("this shoot has no effects plan yet");
  if (closer != null) spec.closer_off = closer === false;
  else { const list = graphic != null ? spec.graphics : spec.cutaways, i = graphic ?? cutaway; if (!Number.isInteger(i) || !list?.[i]) throw new Error("that is not in the plan"); if (off) list[i].off = true; else delete list[i].off; }
  return writeEffects(gymDir, id, spec);
}

// ── the run ──────────────────────────────────────────────────────────────────
/**
 * Cut the shoot again with its effects. → { file, json, name, seconds, record }. Free: no model is called.
 * `spec` (else the shoot's effects.json): { zoom?, drop?: [lines left out of this cut], closer_off?, closer:
 * [{ from, to, zoom?, clear? }], cutaways: [{ from, to, clip, ss?, off? }], graphics: [{ kind, text | items | steps,
 * mark?, from, to | hold, off? }] }, every time an anchor `timeAt` reads. The plan is settled first (`settleGraphics`,
 * `settleCutaways`: what cannot be shown is left out and said in the cut's notes), every stretch is framed round its
 * own faces (a head that would reach the graphics, or a chin the captions, is moved clear by a small crop), and a
 * graphic that would still touch a face in the finished picture is left out and said. Only a caption on a face
 * stops the cut. `deps`: `hear`, `levelsOf` (the words' timing), `facesOver` (the faces), `browser`, for the tests.
 */
export async function cutWithEffects({ gymDir: givenDir, id, spec: given = null, log = () => {}, keepWork = false, deps = {} }) {
  const gymDir = resolve(givenDir), sdir = shootDir(gymDir, id);
  const spec = given || readEffects(gymDir, id); if (!spec) throw new Error("this shoot has no effects plan yet: plan the effects first");
  log("timing the words …");
  const { shoot, sheet, timings, files, plan, clock, tighten } = await planOf(gymDir, id, { drop: spec.drop || [], deps });
  const [PV, { launchBrowser }, { captionAccentOf }, { onAdProblems }] = await Promise.all([import("./presenter-video.mjs"), import("./render-composites.mjs"), import("./client-config.mjs"), import("./cards.mjs")]);
  const profile = JSON.parse(readFileSync(join(gymDir, "gym-profile.json"), "utf-8")), accent = captionAccentOf(profile) || PV.CAPTION_ACCENT, { W, H, fps } = CUT;
  // the plan, settled on this cut's clock
  const closer = spec.closer_off ? [] : (spec.closer || []).flatMap((c) => { try { const x = { from: timeAt(c.from, clock), to: timeAt(c.to ?? { end: true }, clock), zoom: c.zoom || spec.zoom || null, clear: c.clear ?? null }; return x.to > x.from ? [x] : []; } catch { return []; } });
  const G = settleGraphics(spec.graphics, clock, { onAd: (text) => onAdProblems(text, profile) }), C = settleCutaways(spec.cutaways, clock, { lengths: Object.fromEntries(Object.entries(files).filter(([, f]) => f.video).map(([k, f]) => [k, f.seconds])), pieces: plan.pieces });
  const videoLengths = Object.fromEntries(Object.entries(files).filter(([, f]) => f.video).map(([k, f]) => [k, f.seconds])), H0 = holdFills(plan, { lengths: videoLengths, pool: footagePool(shoot), cutaways: C.cutaways });
  const graphics = G.graphics, cutaways = [...C.cutaways, ...H0.cutaways].sort((a, b) => a.from - b.from), filled = new Set(H0.cutaways.map((c) => plan.pieces.find((p, i) => { const t = plan.pieces.slice(0, i + 1).reduce((n, x) => n + x.a[2] - x.a[1], 0); return t >= c.to - 0.01; })?.line));
  const segs = videoSegments(plan, { closer, cutaways, fps, lengths: Object.fromEntries(Object.entries(files).map(([k, f]) => [k, f.seconds])) });
  const dir = join(sdir, "cuts"); mkdirSync(dir, { recursive: true });
  const n = Math.max(0, ...readdirSync(dir).map((x) => Number((x.match(/^cut-(\d+)\.json$/) || [])[1] || 0))) + 1, name = `cut-${n}`, work = join(dir, `${name}-work`), final = join(dir, `${name}.mp4`);
  rmSync(work, { recursive: true, force: true }); mkdirSync(work, { recursive: true });
  // a held last frame the plain cut would have, where this cut shows cutaways over that whole line instead, is not a note of this cut
  const covered = (ln) => { const L = clock.lines.get(ln); if (!L) return false; let at = L.from; for (const c of cutaways) if (c.from <= at + 0.05 && c.to > at) at = c.to; return at >= L.to - 0.05; };
  const notes = [...plan.notes.filter((x) => { const m = /^line (\d+): .*its last frame holds$/.exec(x); return !(m && (covered(Number(m[1])) || filled.has(Number(m[1])))); }), ...G.notes, ...C.notes, ...H0.notes], clean = () => { if (!keepWork) rmSync(work, { recursive: true, force: true }); };
  const facesIn = deps.facesOver || facesOver;
  try {
    // 1. every stretch framed round its own faces: the closer framings, and a small crop wherever a head would reach the graphics over it or a chin the captions
    const band0 = FX.top + FX.card_h / H + 0.004 + FX.gap, bandOf = (g) => (g.kind === "tracker" ? FX.top + (TRACK.chip + TRACK.gap + FX.card_h) / H + 0.004 + FX.gap : band0), clearBottom = FX.cap_top - FX.gap;
    for (const [i, s] of segs.entries()) {
      const footage = !!(s.cutaway || s.footage), over = graphics.filter((g) => g.from < s.to && g.to > s.from);
      if (!s.closer && !over.length && footage) continue;
      const faces = facesIn(files[s.file].path, s.ss, s.frames / fps, join(work, `raw-${i}`), 5).flatMap((x) => [...x.faces].sort((a, b) => b.w * b.h - a.w * a.h).slice(0, 1));
      const band = Math.max(over.length ? Math.max(...over.map(bandOf)) : 0, s.closer?.clear || 0);
      if (s.closer) {
        const c = closerCrop(faces, s.closer.zoom || zoomFor(faces), { clearTop: Math.max(band, band0), clearBottom: footage ? 1 : clearBottom, footage });
        if (c.z > 1) s.crop = c; else { s.closer = null; notes.push(`${s.from}–${s.to} s is not shown closer: ${c.why}`); }
      }
      if (!s.closer && faces.length && ((over.length && Math.min(...faces.map((f) => f.y - FX.hair * f.h)) < band) || (!footage && Math.max(...faces.map((f) => f.y + f.h)) > clearBottom))) {
        // a chin over the captions must be moved (a caption on a face stops the cut); a head under a graphic only by a small crop — past that the graphic gives way instead
        const chinLow = !footage && Math.max(...faces.map((f) => f.y + f.h)) > clearBottom, c = closerCrop(faces, 1, { clearTop: band, clearBottom: footage ? 1 : clearBottom, footage });
        if (c.z > 1 && (chinLow || c.z <= FX.move_max[footage ? "footage" : "take"])) { s.crop = c; s.moved = true; }
      }
    }
    // 2. the picture, segment by segment, then joined
    log(`cutting ${segs.length} segments, ${plan.seconds} s …`);
    const segFile = (i) => join(work, `seg-${String(i).padStart(3, "0")}.mp4`), base = join(work, "base.mp4");
    const renderSeg = (i) => {
      const s = segs[i], c = s.crop || null, crop = c ? `crop=w=iw/${c.z}:h=ih/${c.z}:x=${c.ax}*(iw-iw/${c.z}):y=${c.ay}*(ih-ih/${c.z}),` : "";
      ff(["-ss", String(s.ss), "-t", String(r3(s.frames / fps + 1)), "-i", files[s.file].path, "-an", "-vf", `${crop}scale=${W}:${H}:force_original_aspect_ratio=increase:flags=lanczos,crop=${W}:${H},fps=${fps},setsar=1,tpad=stop_mode=clone:stop_duration=2,trim=end_frame=${s.frames},setpts=PTS-STARTPTS`, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "10", "-preset", "veryfast", segFile(i)]);
    };
    const joinSegs = () => { writeFileSync(join(work, "segs.txt"), ["ffconcat version 1.0", ...segs.map((_, i) => `file '${segFile(i).replace(/'/g, "'\\''")}'`)].join("\n") + "\n"); ff(["-f", "concat", "-safe", "0", "-i", join(work, "segs.txt"), "-c", "copy", base]); };
    segs.forEach((_, i) => renderSeg(i)); joinSegs();
    // 3. the sound, as the plain cut makes it, with a light polish
    const inputs = [], chain = [], on = (x, y) => x && y && x.a[0] === y.a[0] && Math.abs(x.a[2] - y.a[1]) < 0.005;
    plan.pieces.forEach((p, i) => {
      inputs.push("-vn", "-i", files[p.a[0]].path); const d = r3(p.a[2] - p.a[1]), prev = plan.pieces[i - 1], next = plan.pieces[i + 1], top = timings[p.take]?.top, gain = top == null ? 0 : Math.max(-12, Math.min(14, CUT.target_db - top));
      chain.push(`[${i}:a]atrim=${p.a[1]}:${p.a[2]},asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo,volume=${gain}dB${on(prev, p) ? "" : ",afade=t=in:d=0.04"}${on(p, next) ? "" : `,afade=t=out:st=${Math.max(0, d - 0.04)}:d=0.04`},apad=whole_dur=${d},atrim=0:${d}[a${i}]`);
    });
    chain.push(plan.pieces.map((_, i) => `[a${i}]`).join("") + `concat=n=${plan.pieces.length}:v=0:a=1[araw]`, `[araw]${FX.voice},loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000[a]`);
    const sound = join(work, "sound.wav"); ff([...inputs, "-filter_complex", chain.join(";"), "-map", "[a]", "-c:a", "pcm_s16le", sound]);
    // 4. the faces in the finished picture
    const facesOfBase = () => steadyFaces(facesIn(base, null, null, join(work, "faces"), FX.sample, Math.round(fps / FX.sample)));
    let frames = facesOfBase();
    // A face that still reaches the captions in the finished picture — a moment the look at the raw take missed, or a
    // second face in the shot — has its stretch framed again round every face seen in it, and that stretch is cut again.
    for (let round = 0; round < 3; round++) {
      const low = new Set();
      for (const fr of frames) if (fr.faces.some((x) => x.y + x.h > clearBottom)) { const i = segs.findIndex((s) => fr.t >= s.from - 1e-6 && fr.t < s.to - 1e-6); if (i >= 0) low.add(i); }
      let again = 0;
      for (const i of low) {
        const s = segs[i], c = s.crop || { z: 1, ax: 0.5, ay: 0.5 }, over = graphics.filter((g) => g.from < s.to && g.to > s.from);
        // the faces as they sit in the take's own frame: the crop undone
        const seen = frames.filter((fr) => fr.t >= s.from - 1e-6 && fr.t < s.to - 1e-6).flatMap((fr) => fr.faces).map((x) => ({ x: x.x / c.z + c.ax * (1 - 1 / c.z), y: x.y / c.z + c.ay * (1 - 1 / c.z), w: x.w / c.z, h: x.h / c.z }));
        const n = closerCrop(seen, c.z, { clearTop: Math.max(over.length ? Math.max(...over.map(bandOf)) : 0, s.closer ? band0 : 0, s.closer?.clear || 0), clearBottom });
        if (n.z > 1 && (n.z !== c.z || n.ay !== c.ay || n.ax !== c.ax)) { s.crop = n; if (!s.closer) s.moved = true; renderSeg(i); again++; }
      }
      if (!again) break;
      log(`framing ${again} stretch${again === 1 ? "" : "es"} again: a face reached the captions …`);
      joinSegs(); frames = facesOfBase();
    }
    // 5. the graphics: a list is a stack where the stack fits above every head it is shown over, else a tally
    const hairOver = (from, to) => { const tops = frames.filter((f) => f.t >= from - 0.3 && f.t < to + 0.3).flatMap((f) => f.faces.map((x) => faceKeep(x).top)); return tops.length ? Math.min(...tops) : 1; };
    for (const g of graphics) {
      if (g.kind === "list") { g.mode = FX.top + stackHeight(g.items.length, H) + FX.gap <= hairOver(g.from, g.to) ? "stack" : "tally"; continue; }
      if (g.kind === "tracker") continue;      // its row and its card are one size
      // a line of words is as tall as the room above the heads it is shown over allows (a pop swells a little as it lands), never taller than FX.max_font
      const room = (Math.min(hairOver(g.from, g.to), FX.top + 0.12) - FX.gap - 0.002 - FX.top) * H;
      g.font = Math.max(40, Math.min(FX.max_font, Math.floor(room / (g.kind === "pop" ? 1.1 : 1.04))));
    }
    const browser = deps.browser || (await launchBrowser()), { cdp, sessionId } = browser, total = Math.round(plan.seconds * fps), L = PV.LIVE;
    const outside = (b) => b.left < L.left - 0.001 || b.right > L.right + 0.001 || b.top < L.top - 0.001 || b.bottom > L.bottom + 0.001;
    let capShots, blocks, live = graphics;
    try {
      // captions, low: the gym's own look
      const takeEnds = {}; let at = 0; for (const p of plan.pieces) { at += p.a[2] - p.a[1]; takeEnds[p.take] = r2(at); }
      ({ blocks, shots: capShots } = captionBlocks(plan.words, takeEnds, plan.seconds));
      const caps = join(work, "caps"), capThings = []; mkdirSync(caps, { recursive: true });
      log(`drawing ${capShots.length} caption pictures and the graphics …`);
      for (const s of capShots) { const o = await PV.overlay(browser, join(caps, `cap-${String(s.bi).padStart(3, "0")}-${s.i}.png`), PV.capHtml(s.text, s.i), accent, true, W / 720); s.png = o.png; if (s.i === 0 && o.blocks[0]) capThings.push({ what: `the caption "${blocks[s.bi].text}"`, from: blocks[s.bi].from, to: blocks[s.bi].to, box: o.blocks[0] }); }
      const off = capThings.filter((t) => outside(t.box));
      if (off.length) throw new Error(`a caption would sit outside Meta's live area (${off.slice(0, 3).map((t) => t.what).join(" | ")}): the cut was not made`);
      const onFace = touches(capThings, frames);
      if (onFace.length) throw new Error(`the cut was not made: ${onFace.slice(0, 4).map((h) => `${h.what} would touch a face at ${h.at} s`).join("; ")}${onFace.length > 4 ? ` (and ${onFace.length - 4} more)` : ""}`);
      // graphics: one page; one that would still touch a face, or leave Meta's live area, is left out and said
      const page = join(work, "gfx.html"), gdir = join(work, "gfx"); mkdirSync(gdir, { recursive: true });
      const run = async (expression) => { const r = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId); if (r.exceptionDetails) throw new Error(`the graphics page failed: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`); return r.result.value; };
      const load = async (items) => {
        writeFileSync(page, gfxHtml(items, { accent, W, H, fps }));
        await cdp.send("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 1, mobile: false }, sessionId);
        await cdp.send("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } }, sessionId);
        const loaded = cdp.once("Page.loadEventFired", sessionId); await cdp.send("Page.navigate", { url: `file://${page}?${Date.now()}` }, sessionId); await loaded;
        await run(`document.fonts.load("${FX.max_font}px Anton").then(() => document.fonts.ready).then(() => { if (!document.fonts.check("${FX.max_font}px Anton")) throw new Error("the graphics' typeface did not load"); init(); return true; })`);      // a face loads only once something asks for it: measured before that, every line would be sized for the stand-in face
      };
      for (;;) {
        await load(live);
        for (const g of live) g.boxes = new Map();
        for (const [i, fr] of frames.entries()) for (const r of JSON.parse(await run(`JSON.stringify(show(${fr.t}))`))) live.find((g) => g.id === r.id).boxes.set(i, r);
        const bad = new Map(live.filter((g) => [...g.boxes.values()].some(outside)).map((g) => [g, "it would sit outside Meta's live area"]));
        for (const h of touches(live.filter((g) => !bad.has(g)).map((g) => ({ what: nameOf(g), ref: g, from: g.from, to: g.to, box: (t) => g.boxes.get(Math.round(t * FX.sample)) })), frames)) bad.set(h.ref, `it would touch a face at ${h.at} s`);
        if (!bad.size) break;
        for (const [g, why] of bad) {
          // where it has been up long enough to be read before the face, it is taken down there; else it is left out
          const m = / at ([\d.]+) s$/.exec(why), to = m ? r3(Number(m[1]) - 0.25) : null, items = to == null ? [] : g.items.filter((x) => x.from < to - 0.4);
          const reads = to != null && g.kind !== "cta" && to - g.from >= SHOW[g.kind] && (g.kind === "list" ? items.length >= 2 : g.kind === "tracker" ? items.some((x) => x.text) : true);
          if (reads) { g.to = to; g.items = items; notes.push(`${nameOf(g)} is taken down at ${to} s: ${why}`); }
          else { notes.push(`${nameOf(g)} is not shown: ${why}`); live = live.filter((x) => x !== g); }
        }
      }
      // a picture for each different state, a frame for each frame
      const keys = JSON.parse(await run(`JSON.stringify(keys(${total}))`)), made = new Map(), blank = join(gdir, "blank.png");
      for (let f = 0; f < total; f++) {
        const k = keys[f];
        if (!made.has(k)) {
          await run(`JSON.stringify(show(${f / fps}))`); const png = k ? join(gdir, `s-${String(made.size).padStart(4, "0")}.png`) : blank;
          const shot = await cdp.send("Page.captureScreenshot", { format: "png" }, sessionId); writeFileSync(png, Buffer.from(shot.data, "base64")); made.set(k, png);
        }
        symlinkSync(made.get(k), join(gdir, `f-${String(f).padStart(5, "0")}.png`));
      }
    } finally { if (!deps.browser) await browser.close(); }
    // 6. together
    const q = (p) => `file '${resolve(String(p)).replace(/'/g, "'\\''")}'`, cl = ["ffconcat version 1.0"], blankCap = join(work, "caps", "blank.png"); let at = 0;
    ff(["-f", "lavfi", "-i", `color=c=black@0.0:s=${W}x${H},format=rgba`, "-frames:v", "1", blankCap]);
    const add = (file, d) => { if (d > 0.0005) cl.push(q(file), `duration ${d.toFixed(3)}`); };
    for (const o of [...capShots].sort((a, b) => a.from - b.from)) { add(blankCap, o.from - at); add(o.png, o.to - Math.max(o.from, at)); at = Math.max(at, o.to); }
    add(blankCap, Math.max(0.2, plan.seconds - at)); cl.push(q(blankCap)); writeFileSync(join(work, "caps.txt"), cl.join("\n") + "\n");
    log("putting it together …");
    ff(["-i", base, "-i", sound, "-framerate", String(fps), "-i", join(work, "gfx", "f-%05d.png"), "-f", "concat", "-safe", "0", "-i", join(work, "caps.txt"),
      "-filter_complex", `[0:v]${FX.picture}[b];[2:v]format=rgba[g];[b][g]overlay=0:0:eof_action=pass[x];[3:v]fps=${fps},format=rgba[c];[x][c]overlay=0:0:eof_action=pass[v]`,
      "-map", "[v]", "-map", "1:a", "-t", String(plan.seconds), "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "18", "-preset", "medium", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", final]);
    ff(["-ss", String(Math.min(1.5, plan.seconds / 2)), "-i", final, "-frames:v", "1", "-q:v", "3", join(dir, `${name}.jpg`)]);
    const lines = sheet.lines.filter((r) => !r.drop && !r.missing).map((r) => ({ n: r.n, script: r.text, said: saidOf(r), show: r.show, footage: r.show === "footage" ? r.pictures : null, takes: r.parts.map((p) => p.takes[p.pick].file), differs: !r.said_as_written, at: clock.lines.has(r.n) ? r2(clock.lines.get(r.n).from) : null }));
    const record = {
      name, label: "with effects", made: new Date().toISOString(), seconds: plan.seconds, tightened: tighten, timed_by: Object.values(timings).some((t) => t.by === "pace") ? "pace" : "heard", lines,
      pieces: segs.map((s) => ({ line: s.line, video: `${s.file} ${s.ss}–${r3(s.ss + s.frames / fps)}`, at: s.from, ...(s.closer ? { closer: s.crop.z } : s.moved ? { moved: s.crop.z } : {}), ...(s.cutaway ? { cutaway: true } : {}) })),
      captions: blocks.map((b) => ({ text: b.text, from: b.from, to: b.to })),
      effects: { planned_by: spec.by === "agent" ? "agent" : "hand", captions: "low", left_out: spec.drop || [], closer: segs.filter((s) => s.closer).map((s) => ({ from: s.from, to: s.to, zoom: s.crop.z })), cutaways: cutaways.map((c) => ({ from: c.from, to: c.to, clip: c.clip, ...(c.fill ? { fill: true } : {}) })),
        graphics: live.map((g) => ({ kind: g.kind, ...(g.kind === "list" ? { mark: g.mark, mode: g.mode, items: g.items.map((x) => ({ text: x.text, from: x.from })) } : g.kind === "tracker" ? { steps: g.steps, items: g.items.map((x) => ({ step: x.step, text: x.text.replace(/\*/g, ""), from: x.from })) } : { text: g.text.replace(/\*/g, "") }), from: g.from, to: g.to })), faces_checked: frames.length },
      notes,
    };
    writeFileSync(join(dir, `${name}.json`), JSON.stringify(record, null, 2) + "\n");
    clean();
    log(`done: ${name}.mp4 · ${plan.seconds} s · ${segs.length} segments (${record.effects.closer.length} closer, ${cutaways.length} cutaway${cutaways.length === 1 ? "" : "s"}) · ${live.length} graphic${live.length === 1 ? "" : "s"} · ${blocks.length} caption blocks${notes.length ? ` · ${notes.length} note(s)` : ""}`);
    for (const x of notes) log(`  note: ${x}`);
    return { file: final, json: join(dir, `${name}.json`), name, seconds: plan.seconds, record, work: keepWork ? work : null };
  } catch (e) { rmSync(final, { force: true }); clean(); throw e; }
}
/**
 * The one run the panel's button starts: the agent plans the effects when the shoot has no plan, when its drafted
 * plan was written for other words or footage (stale), or when asked again (`again`) — one text call — then the
 * video is cut with them (free). A plan written by hand is never replaced unless asked.
 */
export async function effectsRun({ gymDir, id, again = false, log = () => {}, deps = {}, ask = null }) {
  const view = effectsView(gymDir, id);
  if (!view || again || (view.by === "agent" && view.stale)) { if (view?.stale && !again) log("the shoot changed since its effects were planned: planning them again"); await draftEffects({ gymDir, id, ask, deps, log }); }
  else log(`using the effects plan on file (${view.by === "agent" ? "the agent's" : "written by hand"})`);
  return cutWithEffects({ gymDir, id, log, deps });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values: a } = parseArgs({ options: { "brand-dir": { type: "string" }, shoot: { type: "string" }, spec: { type: "string" }, times: { type: "boolean" }, draft: { type: "boolean" }, auto: { type: "boolean" }, again: { type: "boolean" }, show: { type: "boolean" }, "keep-work": { type: "boolean" } } });
  const say = (m) => console.log(m);
  try {
    if (!a["brand-dir"] || !a.shoot) throw new Error("usage: footage-effects.mjs --brand-dir brands/{gym} --shoot id [--auto [--again] | --draft | --show | --times | --spec file] [--keep-work]");
    if (a.times) { const P = await planOf(resolve(a["brand-dir"]), a.shoot, { drop: [] }); for (const [n, L] of P.clock.lines) say(`line ${n} · ${r2(L.from)}–${r2(L.to)} s · ${L.words.map((w) => `${w.text}@${w.from}`).join(" ")}`); }
    else if (a.show) say(JSON.stringify(effectsView(a["brand-dir"], a.shoot), null, 2));
    else if (a.draft) await draftEffects({ gymDir: a["brand-dir"], id: a.shoot, log: say });
    else if (a.auto) say((await effectsRun({ gymDir: a["brand-dir"], id: a.shoot, again: !!a.again, log: say })).file);
    else say((await cutWithEffects({ gymDir: a["brand-dir"], id: a.shoot, spec: a.spec ? JSON.parse(readFileSync(a.spec, "utf-8")) : null, keepWork: !!a["keep-work"], log: say })).file);
    process.exit(0);
  } catch (e) { console.error(e.message); process.exit(1); }
}
