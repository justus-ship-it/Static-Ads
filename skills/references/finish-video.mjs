/**
 * finish-video.mjs — Stage C of the Instagram videos (2026-12-18, the owner's yes to the proposal with the samples
 * plans/stagec-samples-2026-12-18/): a gym's own video, cut or not, finished as an advert.
 *
 *   1. the area tag — a pill with a pin and the area, in the gym's colour, for the whole video, placed where no face and
 *      no word already on the picture is in any frame looked at (top left, top right, then low left, low right)
 *   2. an opening title for the first seconds — always words the speaker says in what is kept (checked in code),
 *      at most 12 characters (Chinese) or 6 words; where it would sit on a face it goes lower, else there is none
 *   3. an end card of 3.5 s — the last frame frozen, blurred and darkened, with the tag, the offer's exact words and
 *      the link line in the gym's language; the sound fades out before it
 *   4. a sharper picture — brought up to 1080 wide, the shape kept
 *   6. a year on the picture that nobody says — its card redrawn without the year (frosted, the old words blurred);
 *      where that cannot be done cleanly the caller drops the stretch (a cut) or leaves it to the owner's Keep
 *
 * Where faces and words are comes from ONE look at frames of the video (Gemini, boxes 0–1000), kept by the caller;
 * Apple Vision is not used (it hangs on this Mac, 2026-12-18). Words are set by headless Chrome, the video by ffmpeg.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync, statSync } from "fs";
import { join, dirname } from "path";
import { execFileSync } from "child_process";
import { yearsIn } from "./draft-copy.mjs";

export const FINISH = { width: 1080, title_seconds: 5.5, card_seconds: 3.5, fade_out: 0.45, look_frames: 24, title_chars: 12, title_words: 6 };
export const FINISH_V = 1;
export const USD_PER_FINISH = 0.005;   // one look at the frames (and, for a video not cut, one small text call for the title)
const FONT_URL = new URL("../../assets/fonts/notosanstc/NotoSansTC%5Bwght%5D.ttf", import.meta.url).href;
const ff = (args) => execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { maxBuffer: 1 << 28 });
const isCJK = (s) => /[\u3400-\u9fff\uf900-\ufaff]/.test(String(s || ""));

/** The link line under the offer, in the gym's language. */
export const linkLine = (lang) => (lang === "zh" ? "點進連結" : "Click the link below");

/** Letters and digits only, lower case: what a title is compared on. Chinese numerals are not mapped (a title is the words as said). */
const flat = (s) => String(s || "").toLowerCase().normalize("NFKC").replace(/[^\p{L}\p{N}]+/gu, "");

/** A title is good when it is words said in what is kept, in order, and short. Returns { ok, why }. */
export function titleProblems(title, said) {
  const t = String(title || "").trim();
  if (!t) return "no title";
  if (isCJK(t) ? flat(t).length > FINISH.title_chars : t.split(/\s+/).length > FINISH.title_words) return isCJK(t) ? `longer than ${FINISH.title_chars} characters` : `longer than ${FINISH.title_words} words`;
  if (flat(t).length < 2) return "too short";
  const s = flat([].concat(said).join(" "));
  if (!s.includes(flat(t))) return "not words the speaker says in what is kept";
  if (yearsIn(t).length) return "it names a year";
  return null;
}

/** The question for a title when the cut did not give one (or the video is not cut). */
export function buildTitlePrompt({ said, offer, lang }) {
  return [
    `A gym's video will run as an advert for "${offer}". Its opening seconds get a short title on screen.`,
    `Choose the title: words the speaker really says below, copied exactly, in the order said — ${lang === "zh" ? `at most ${FINISH.title_chars} Chinese characters` : `at most ${FINISH.title_words} words`}. The strongest few words: what makes someone stop scrolling.`,
    "Never add, change or translate a word. Never a year, a price, a date or a promise of a result.",
    "", "WHAT IS SAID:", ...[].concat(said).map((x) => `- ${x}`),
  ].join("\n");
}
export const TITLE_SCHEMA = { type: "OBJECT", properties: { title: { type: "STRING" } }, required: ["title"] };

/** The question for the boxes: faces, and words laid over the picture, per frame. */
export const BOXES_Q = (n) => `These ${n} images are frames of one video, in order (image 1 is the first). For EACH image give: faces — the box of every human face or head; text — the box, the exact words and the colour of the letters (dark or light) of every line of writing laid over the picture (a title, a subtitle, a caption, a sticker, a question card), one entry a line, leaving out writing on clothes, equipment, signs and walls. Boxes are [ymin, xmin, ymax, xmax] from 0 to 1000 of that image. An image with nothing gives empty lists.`;
export const BOXES_SCHEMA = { type: "OBJECT", properties: { frames: { type: "ARRAY", items: { type: "OBJECT", properties: {
  image: { type: "INTEGER" }, faces: { type: "ARRAY", items: { type: "ARRAY", items: { type: "NUMBER" } } },
  text: { type: "ARRAY", items: { type: "OBJECT", properties: { words: { type: "STRING" }, box: { type: "ARRAY", items: { type: "NUMBER" } }, ink: { type: "STRING", enum: ["dark", "light"] } }, required: ["words", "box", "ink"] } } }, required: ["image", "faces", "text"] } } }, required: ["frames"] };

/** The times looked at: the opening closely (the title's seconds), then the rest evenly. */
export function lookTimes(seconds, max = FINISH.look_frames) {
  // never the very end (a seek past the last frame gives no picture); the rest at least half a second apart
  const s = Math.max(0.5, Number(seconds) || 0), end = Math.max(0.1, s - 0.25), early = [0.3, 1.5, 3, 4.5].filter((t) => t < end);
  const from = Math.min(end, FINISH.title_seconds + 0.5), rest = Math.min(Math.max(1, max - early.length), Math.floor((end - from) / 0.5));
  const later = rest > 0 ? Array.from({ length: rest }, (_, i) => Math.round((from + (i + 0.5) * (end - from) / rest) * 100) / 100) : [];
  return [...early, ...later];
}
const box01 = (b) => Array.isArray(b) && b.length === 4 ? { y0: b[0] / 1000, x0: b[1] / 1000, y1: b[2] / 1000, x1: b[3] / 1000 } : null;
/** Faces and words on each frame looked at, from the model's answer: [{ t, faces[], text[{ words, ...box }] }] in 0–1. */
export function boxesFrom(answer, times) {
  return times.map((t, i) => {
    const f = (answer?.frames || []).find((x) => x.image === i + 1) || {};
    return { t, faces: (f.faces || []).map(box01).filter(Boolean), text: (f.text || []).map((x) => ({ words: String(x.words || ""), ...(x.ink ? { ink: x.ink } : {}), ...box01(x.box) })).filter((x) => x.y0 != null) };
  });
}

/** One look at the frames of `file`: where faces and laid-over words are. `look(images, question, schema)` is the model call. */
export async function lookBoxes(file, seconds, { look, tmp }) {
  const times = lookTimes(seconds), dir = join(tmp, "look"); mkdirSync(dir, { recursive: true });
  const images = times.map((t, i) => { const p = join(dir, `${String(i + 1).padStart(2, "0")}.jpg`); ff(["-ss", String(t), "-i", file, "-frames:v", "1", "-vf", "scale=360:-2,format=yuvj420p", "-q:v", "4", p]); return p; });
  const answer = await look(images, BOXES_Q(images.length), BOXES_SCHEMA);
  rmSync(dir, { recursive: true, force: true });
  return boxesFrom(answer, times);
}

/** The canvas a video is finished at: 1080 wide, its own shape (an even height). */
export const canvasOf = (w, h) => { const W = FINISH.width, H = Math.round((W * (h || 16)) / (w || 9) / 2) * 2; return { W, H }; };
/** Where words may go: Meta's 9:16 live area for an upright video, a small margin otherwise. */
export const liveOf = (W, H) => (H / W > 1.7 ? { top: 0.14, bottom: 0.65, side: 0.06 } : { top: 0.05, bottom: 0.9, side: 0.05 });
const chars = (s) => [...String(s || "")].reduce((n, c) => n + (isCJK(c) ? 1 : 0.62), 0);
const hits = (r, b, pad) => r.x0 < b.x1 + pad && b.x0 - pad < r.x1 && r.y0 < b.y1 + pad && b.y0 - pad < r.y1;

/**
 * Where the title and the tag go (pure). Fractions of the canvas. The title is placed first, on the frames of its
 * seconds; the tag on every frame, clear of the title. A spot where any frame has a face or laid-over words under it is
 * passed over; none clear → the title is left out, the tag takes the spot with the fewest such frames (said).
 */
export function placeLayout({ boxes = [], W, H, area, title = null }) {
  const L = liveOf(W, H), notes = [], s = W / 1080;
  const tagH = (86 * s) / H, tagW = Math.min(0.88, ((28 + 34 + 12 + 36 + 6) * s + chars(area) * 56 * s) / W);
  // one line for a short title (12 Chinese characters fit at full size), two for a longer one
  const titleH = ((chars(title) * 76 * s > 0.88 * W ? 170 : 108) * s) / H;
  const clash = (r, frames, padFace = 0.015, padText = 0.008) => frames.filter((f) => f.faces.some((b) => hits(r, b, padFace)) || f.text.some((b) => hits(r, b, padText))).length;
  let tr = null;
  if (title) {
    const early = boxes.filter((f) => f.t <= FINISH.title_seconds + 0.5);
    const spots = [L.top + 0.008, Math.max(L.top + 0.2, L.bottom - titleH - tagH - 0.03)].map((y0) => ({ x0: L.side, x1: 1 - L.side, y0, y1: y0 + titleH }));
    tr = spots.find((r) => !clash(r, early)) || null;
    if (!tr) notes.push("no title: every place for it is over a face or words already on the picture in the opening seconds");
  }
  const below = tr && tr.y0 < 0.4 ? tr.y1 + 0.012 : L.top + 0.008;
  const tags = [
    { x0: L.side, y0: below }, { x0: 1 - L.side - tagW, y0: below },
    { x0: L.side, y0: L.bottom - tagH - 0.01 }, { x0: 1 - L.side - tagW, y0: L.bottom - tagH - 0.01 },
  ].map((p) => ({ ...p, x1: p.x0 + tagW, y1: p.y0 + tagH })).filter((r) => !tr || !hits(r, tr, 0.005));
  const scored = tags.map((r) => ({ r, n: clash(r, boxes) }));
  const best = scored.find((x) => !x.n) || [...scored].sort((a, b) => a.n - b.n)[0];
  if (best.n) notes.push(`the area tag is over a face or words in ${best.n} of ${boxes.length} frames looked at: no clear place was found`);
  return { title: tr, tag: best.r, notes };
}

const DROP_YEAR = /[（(]?\s*(?:20\d{2})\s*(?:年|年度)?\s*[)）]?\s*/g;
/** A line of laid-over words with its year taken out; null when what is left does not read as a line. */
export function withoutYear(words) {
  const out = String(words || "").replace(DROP_YEAR, "").replace(/^[\s,，、:：/|-]+|[\s,，、:：/|-]+$/g, "").replace(/\s{2,}/g, " ").trim();
  return flat(out).length >= 3 && out !== String(words || "").trim() ? out : null;
}

/**
 * The year cards to redraw (pure): laid-over words naming a year nobody says in what is kept. Each → { words, to,
 * box, from, until } on the frames that show it; a card whose words would not read without the year → `cannot`.
 */
export function coversFrom(boxes, said = []) {
  const spoken = new Set(yearsIn([].concat(said).join(" "))), byWords = new Map();
  for (const f of boxes) for (const x of f.text) {
    const ys = yearsIn(x.words).filter((y) => !spoken.has(y));
    if (!ys.length) continue;
    const k = flat(x.words), c = byWords.get(k) || { words: x.words, years: ys, frames: [], inks: [], box: { x0: 1, y0: 1, x1: 0, y1: 0 } };
    c.frames.push(f.t); if (x.ink) c.inks.push(x.ink); c.box = { x0: Math.min(c.box.x0, x.x0), y0: Math.min(c.box.y0, x.y0), x1: Math.max(c.box.x1, x.x1), y1: Math.max(c.box.y1, x.y1) };
    byWords.set(k, c);
  }
  const ok = [], cannot = [];
  for (const c of byWords.values()) {
    const to = withoutYear(c.words);
    const ink = c.inks.length ? (c.inks.filter((i) => i === "dark").length * 2 >= c.inks.length ? "dark" : "light") : null;
    const r = { words: c.words, years: c.years, at: c.frames[Math.floor(c.frames.length / 2)], from: Math.min(...c.frames), until: Math.max(...c.frames), box: c.box, ...(ink ? { ink } : {}) };
    if (to) ok.push({ ...r, to }); else cannot.push({ ...r, why: "without the year its words would not read as a line" });
  }
  return { covers: ok, cannot };
}

/** A small grey picture (16×8) of a box of the frame, ten times a second over [a, b]: [{ t, g }]. */
export function regionSeries(file, box, a, b, w, h) {
  const x = Math.round(box.x0 * w), y = Math.round(box.y0 * h), cw = Math.max(8, Math.round((box.x1 - box.x0) * w)), ch = Math.max(8, Math.round((box.y1 - box.y0) * h));
  const buf = execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-ss", String(Math.max(0, a)), "-t", String(Math.max(0.2, b - Math.max(0, a))), "-i", file, "-vf", `fps=10,crop=${cw}:${ch}:${x}:${y},scale=16:8,format=gray`, "-f", "rawvideo", "-"], { maxBuffer: 1 << 26 });
  const out = []; for (let i = 0; i + 128 <= buf.length; i += 128) out.push({ t: Math.round((Math.max(0, a) + out.length / 10) * 100) / 100, g: [...buf.subarray(i, i + 128)] });
  return out;
}
const gap = (p, q) => p.reduce((n, v, i) => n + Math.abs(v - q[i]), 0) / p.length;
/**
 * When a card is on screen (pure): the frames that read it, widened frame by frame while the box looks as it does at
 * `at` (the mean difference of its small grey picture under `tol`), never more than 1.5 s either way.
 */
export function cardWindow(series, { at, from, until }, tol = 14) {
  if (!series.length) return { from: Math.max(0, from - 0.3), until: until + 0.3, bright: 160 };
  const near = (t) => series.reduce((b, x) => (Math.abs(x.t - t) < Math.abs(b.t - t) ? x : b), series[0]);
  const ref = near(at).g, same = (x) => gap(x.g, ref) <= tol;
  let a = near(from).t, b = near(until).t;
  for (const x of [...series].reverse()) if (x.t < a && x.t >= from - 1.5) { if (same(x)) a = x.t; else break; }
  for (const x of series) if (x.t > b && x.t <= until + 1.5) { if (same(x)) b = x.t; else break; }
  return { from: Math.round(a * 100) / 100, until: Math.round((b + 0.1) * 100) / 100, bright: ref.reduce((n, v) => n + v, 0) / ref.length };
}

/** Readable text on a colour: white, or near-black on a light one. */
const inkOn = (hex) => { const m = /^#?([0-9a-f]{6})$/i.exec(hex || ""); if (!m) return "#fff"; const n = parseInt(m[1], 16), l = (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255; return l > 0.62 ? "#111" : "#fff"; };
/** The tag's colour: the gym's accent, else its primary, else a red. */
export function tagColour(profile = {}) {
  const c = profile.brand_lock?.colors || {}, ok = (x) => /^#[0-9a-f]{6}$/i.test(x?.hex || "") ? x.hex : null;
  return ok(c.accent) || ok(c.primary) || "#D6001C";
}
const escH = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

/** The pages Chrome turns into the layers, each the canvas's own size on a clear background. */
export function layerPages({ W, H, layout, area, title, offer, lang, colour, covers = [] }) {
  const s = W / 1080, ink = inkOn(colour);
  const css = `@font-face{font-family:N;src:url("${FONT_URL}");font-weight:100 900}html,body{margin:0;width:${W}px;height:${H}px;background:transparent;overflow:hidden}
    .t{position:absolute;text-align:center;font-family:N;font-weight:900;color:#fff;-webkit-text-stroke:${5 * s}px rgba(10,12,40,.9);paint-order:stroke fill;text-shadow:0 ${6 * s}px ${18 * s}px rgba(0,0,0,.55);line-height:1.15}
    .tag{position:absolute;display:inline-flex;align-items:center;gap:${12 * s}px;font-family:N;font-weight:900;font-size:${52 * s}px;letter-spacing:.06em;background:${colour};color:${ink};border-radius:999px;padding:${10 * s}px ${36 * s}px ${14 * s}px ${28 * s}px;box-shadow:0 ${8 * s}px ${24 * s}px rgba(0,0,0,.35);white-space:nowrap}`;
  const pin = `<svg width="${34 * s}" height="${46 * s}" viewBox="0 0 24 32"><path fill="${ink}" d="M12 0C5.4 0 0 5.4 0 12c0 9 12 20 12 20s12-11 12-20C24 5.4 18.6 0 12 0zm0 17a5 5 0 110-10 5 5 0 010 10z"/></svg>`;
  const tag = (style) => `<span class="tag" style="${style}">${pin}${escH(area)}</span>`;
  // a block of words set as large as it fits its box (the page shrinks it; at most `lines` lines)
  const fit = (cls, text, x, y, w, h, start, lines = 2) => `<div class="${cls} fit" data-start="${start}" data-lines="${lines}" style="left:${x}px;top:${y}px;width:${w}px;height:${h}px;display:flex;align-items:center;justify-content:center"><span>${escH(text)}</span></div>`;
  const script = `<script>document.fonts.ready.then(()=>{for(const b of document.querySelectorAll('.fit')){const sp=b.firstElementChild;let f=+b.dataset.start;sp.style.fontSize=f+'px';while(f>12&&(sp.scrollWidth>b.clientWidth||sp.offsetHeight>b.clientHeight||sp.offsetHeight>f*1.2*+b.dataset.lines)){f-=2;sp.style.fontSize=f+'px'}}document.body.dataset.ready=1})</script>`;
  const page = (inner) => `<!doctype html><meta charset="utf-8"><style>${css}</style>${inner}${script}`;
  const L = layout, px = (r) => ({ x: Math.round(r.x0 * W), y: Math.round(r.y0 * H), w: Math.round((r.x1 - r.x0) * W), h: Math.round((r.y1 - r.y0) * H) });
  const out = {};
  if (L.title && title) { const r = px(L.title); out.title = page(fit("t", title, r.x, r.y, r.w, r.h, Math.round(76 * s))); }
  { const r = px(L.tag); out.tag = page(tag(`left:${r.x}px;top:${r.y}px`)); }
  out.card = page(`${tag(`left:50%;transform:translateX(-50%);top:${Math.round(0.283 * H)}px`)}${fit("t", offer, Math.round(0.06 * W), Math.round(0.35 * H), Math.round(0.88 * W), Math.round(0.12 * H), Math.round(92 * s))}
    <div class="t" style="left:6%;width:88%;top:${Math.round(0.5 * H)}px;font-size:${Math.round(68 * s)}px;color:#FFD84A">${escH(linkLine(lang))}<div style="font-size:${Math.round(56 * s)}px;-webkit-text-stroke:0;margin-top:${6 * s}px">▼</div></div>`);
  covers.forEach((c, i) => {
    const pad = 0.012, r = px({ x0: Math.max(0, c.box.x0 - pad), y0: Math.max(0, c.box.y0 - pad), x1: Math.min(1, c.box.x1 + pad), y1: Math.min(1, c.box.y1 + pad) });
    // the card's own look: dark letters on a light card (the usual question card), else light letters on a dark one
    const dark = c.ink ? c.ink === "light" : (c.bright ?? 160) < 110, wash = dark ? "rgba(20,20,24,.55)" : "rgba(255,255,255,.55)", col = dark ? "#fff" : "#111";
    out[`cover${i}`] = page(`<div style="position:absolute;left:${r.x}px;top:${r.y}px;width:${r.w}px;height:${r.h}px;overflow:hidden">
      <div style="position:absolute;left:${-r.x}px;top:${-r.y}px;width:${W}px;height:${H}px;background:url('${c.frame}') 0 0/${W}px ${H}px;filter:blur(${22 * s}px)"></div>
      <div style="position:absolute;inset:0;background:${wash}"></div>
      <div class="fit" data-start="${Math.round(Math.min(90 * s, r.h * 0.85))}" data-lines="3" style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;text-align:center;font-family:N;font-weight:800;color:${col};line-height:1.28;white-space:pre-line;padding:0 ${10 * s}px"><span>${escH(c.to)}</span></div></div>`);
  });
  return out;
}

/** Each page to a transparent PNG at the canvas's size. */
async function renderLayers(pages, { W, H, dir }) {
  const { launchBrowser } = await import("./render-composites.mjs");
  const b = await launchBrowser(), out = {};
  try {
    await b.cdp.send("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 1, mobile: false }, b.sessionId);
    await b.cdp.send("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } }, b.sessionId);
    for (const [name, html] of Object.entries(pages)) {
      const page = join(dir, `${name}.html`); writeFileSync(page, html);
      const loaded = b.cdp.once("Page.loadEventFired", b.sessionId); await b.cdp.send("Page.navigate", { url: `file://${page}` }, b.sessionId); await loaded;
      for (let i = 0; i < 60; i++) { const r = await b.cdp.send("Runtime.evaluate", { expression: "document.body.dataset.ready||''", returnByValue: true }, b.sessionId); if (r.result.value) break; await new Promise((x) => setTimeout(x, 50)); }
      const shot = await b.cdp.send("Page.captureScreenshot", { format: "png" }, b.sessionId);
      writeFileSync((out[name] = join(dir, `${name}.png`)), Buffer.from(shot.data, "base64"));
    }
  } finally { await b.close(); }
  return out;
}

/** What is known of a video file: seconds, size, sound. */
function probe(file) {
  const j = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=codec_type,width,height", "-of", "json", file]).toString());
  const v = (j.streams || []).find((x) => x.codec_type === "video") || {};
  return { seconds: Number(j.format?.duration) || 0, w: v.width, h: v.height, sound: (j.streams || []).some((x) => x.codec_type === "audio") };
}

/**
 * One finished video: `src` with the title, the tag and the redrawn cards laid over it, brought to 1080 wide, then the
 * end card. `look` is what lookBoxes saw on `src` (shared by every area). Returns { file, seconds, title, notes, covers }.
 */
export async function finishVideo({ src, out, area, offer, lang = "en", colour = "#D6001C", title = null, boxes = [], covers = [], tmp }) {
  const p = probe(src), { W, H } = canvasOf(p.w, p.h), notes = [];
  const work = join(tmp, `finish-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`); mkdirSync(work, { recursive: true });
  try {
    const layout = placeLayout({ boxes, W, H, area, title });
    notes.push(...layout.notes);
    // each card to redraw: a still of the frame it is read on, the window it is on screen, how bright it is
    const cs = covers.map((c, i) => {
      const frame = join(work, `cover${i}-frame.png`); ff(["-ss", String(c.at), "-i", src, "-frames:v", "1", "-vf", `scale=${W}:${H}:flags=lanczos`, frame]);
      const win = cardWindow(regionSeries(src, c.box, c.from - 1.6, c.until + 1.6, p.w, p.h), c);
      return { ...c, ...win, frame: `file://${frame}` };
    });
    const layers = await renderLayers(layerPages({ W, H, layout, area, title: layout.title ? title : null, offer, lang, colour, covers: cs }), { W, H, dir: work });
    const last = join(work, "last.png"); ff(["-sseof", "-0.12", "-i", src, "-frames:v", "1", "-update", "1", "-vf", `scale=${W}:${H}:flags=lanczos`, last]);
    const D = p.seconds, C = FINISH.card_seconds, T = FINISH.title_seconds;
    const inputs = ["-i", src, "-loop", "1", "-t", String(C), "-i", last, "-loop", "1", "-t", String(C), "-i", layers.card, "-loop", "1", "-t", String(D), "-i", layers.tag];
    let n = 4; const g = [`[0:v]scale=${W}:${H}:flags=lanczos,setsar=1,fps=30,format=yuv420p[v0]`, `[3:v]format=rgba,fade=in:st=0.15:d=0.35:alpha=1[tg]`, `[v0][tg]overlay=0:0:shortest=1[m0]`];
    let cur = "m0";
    if (layers.title) { inputs.push("-loop", "1", "-t", String(Math.min(D, T + 0.5)), "-i", layers.title); g.push(`[${n}:v]format=rgba,fade=in:st=0.2:d=0.3:alpha=1,fade=out:st=${Math.max(0.6, Math.min(D, T) - 0.4)}:d=0.4:alpha=1[ti]`, `[${cur}][ti]overlay=0:0:eof_action=pass[m${n}]`); cur = `m${n}`; n++; }
    cs.forEach((c, i) => { inputs.push("-loop", "1", "-t", String(D), "-i", layers[`cover${i}`]); g.push(`[${cur}][${n}:v]overlay=0:0:enable='between(t,${c.from},${c.until})'[m${n}]`); cur = `m${n}`; n++; });
    g.push(`[1:v]scale=${W}:${H},setsar=1,fps=30,gblur=sigma=${Math.round(40 * W / 1080)},eq=brightness=-0.28,format=yuv420p[bg]`, `[2:v]format=rgba,fade=in:st=0:d=0.35:alpha=1[cd]`, `[bg][cd]overlay=0:0:shortest=1,format=yuv420p[end]`);
    if (p.sound) g.push(`[0:a]aresample=48000,afade=t=out:st=${Math.max(0, D - FINISH.fade_out).toFixed(3)}:d=${FINISH.fade_out},asetpts=PTS-STARTPTS[a0]`, `anullsrc=r=48000:cl=stereo,atrim=0:${C},asetpts=PTS-STARTPTS[ae]`, `[${cur}][a0][end][ae]concat=n=2:v=1:a=1[v][au]`, `[au]loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000[ao]`);
    else g.push(`[${cur}][end]concat=n=2:v=1:a=0[v]`);
    mkdirSync(dirname(out), { recursive: true });
    ff([...inputs, ...(p.sound ? [] : ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"]), "-filter_complex", g.join(";"), "-map", "[v]", "-map", p.sound ? "[ao]" : `${n}:a`, ...(p.sound ? [] : ["-shortest"]), "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "160k", "-ar", "48000", "-movflags", "+faststart", out]);
    return { file: out, seconds: Math.round((D + C) * 10) / 10, w: W, h: H, title: layout.title ? title : null, tag: layout.tag, notes, covers: cs.map((c) => ({ words: c.words, to: c.to, from: c.from, until: c.until })) };
  } finally { rmSync(work, { recursive: true, force: true }); }
}
