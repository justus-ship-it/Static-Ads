/**
 * visual-prompts.mjs — Layer 1 of the offer-first creative: prompts for PICTURES ONLY.
 *
 * The image model never draws a letter: every ad's words are set afterwards by
 * render-composites.mjs. So a visual prompt carries no copy at all, forbids text of every kind,
 * and is composed around the layout the text will use: the areas where text will sit are
 * described as calm, plain space the subject stays out of, measured from the same geometry the
 * renderer uses (offer-treatments.json), for the ratio being generated.
 *
 * The client's photography lock (gym-profile.json → brand_lock.photography) supplies what the
 * picture must show, must never show, and who is in it. The logo is never attached: it would
 * invite the model to draw it.
 */

import { readFileSync, existsSync } from "fs";
import { join, resolve } from "path";
import { fileURLToPath } from "url";
import { loadCatalogue, layoutFor } from "./render-composites.mjs";

// The share of the people's box that may sit under text areas (check-visual.mjs enforces it; the
// prompt's size target is derived from it, so the two can never disagree). 0.4 until 2026-09-27: it
// made small figures in empty rooms, where the high-performing references fill a median 80% of the
// frame's height with the words over the body (10 of 19). Faces never go under the words: the
// finished ad fails if a letter covers one (render-composites.mjs), judged against the letters set.
export const MAX_SUBJECT_UNDER_TEXT = 0.65;

// ── the shot guide (reference-shots.mjs writes it; read here with fs only, so no import cycle) ──
const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
/** The shot guide from the reference ads, or null when none has been made (library/ is gitignored). */
export function readShotGuide(dir = process.env.COPY_LIBRARY_DIR || join(REPO_ROOT, "library")) {
  const p = join(dir, "shot-guide.json");
  if (!existsSync(p)) return null;
  try { const g = JSON.parse(readFileSync(p, "utf-8")); return Array.isArray(g?.rules) && g.rules.length ? g : null; } catch { return null; }
}
const RECIPE_FOR = { coached: /partner|coach|team|class|camarader|interaction|pair/i, group: /partner|coach|team|class|camarader|interaction|group/i, solo: /solo|individual|lifter|single|focused/i };
/** The recipe that suits a scene's setting (a partner shot for coached and group, the focused one for solo), or null. */
export function recipeFor(guide, setting) {
  const re = RECIPE_FOR[setting]; if (!guide?.recipes?.length || !re) return null;
  return guide.recipes.find((r) => re.test(`${r.name} ${r.when || ""}`)) || null;
}
// A guide rule about where the subject sits or how much of the frame they fill is left to the layout's own lines
// (COMPOSITION, SIZE), which carry the guide's numbers per layout: a plank cannot fill 80% of the height.
const PLACEMENT_RULE = /\b(fill|fills|percent|centre|center|centred|centered)\b/i;
/** The SHOT lines of a prompt: how the best-performing gym ads are photographed. Placement is the layout's; the look is the guide's. */
export function shotClause(guide, setting = null) {
  if (!guide?.rules?.length) return [];
  const r = recipeFor(guide, setting);
  return [
    `SHOT (how the best-performing gym adverts are photographed; where the people sit and how big they are is set by COMPOSITION and SIZE below): ${guide.rules.filter((x) => !PLACEMENT_RULE.test(x.rule)).map((x) => x.rule.replace(/\s*\.$/, ".")).join(" ")}`,
    ...(r ? [`SHOT TYPE, ${r.name}: camera ${r.camera.replace(/\.$/, "")}; moment ${r.moment.replace(/\.$/, "")}; light ${r.light.replace(/\.$/, "")}${r.colour ? `; colour ${r.colour.replace(/\.$/, "")}` : ""}; background ${r.background.replace(/\.$/, "")}.`] : []),
    "Colour: training clothes in one clear, bright colour (a lime, a coral, a cobalt) against the darker floor, never all grey.",
  ];
}

// Gemini took "keep this area darker" literally and painted dark or mirrored strips across the
// frame (Step 4, runs 1–3). The renderer darkens what the words need, so the photo is asked to be
// plain, never darker, and to be one untouched scene.
export const ONE_PHOTO_CLAUSE =
  "It is one continuous, natural photograph: no added bars, strips, borders, frames, split screens, mirrored " +
  "reflections, vignettes or darkened bands. Any darkening the words need is added later by software.";

export const NO_TEXT_CLAUSE =
  "PHOTOGRAPH ONLY. There must be no text of any kind anywhere in the image: no letters, words, numbers, " +
  "signage, neon signs, logos, brand marks, watermarks, captions, labels, price tags, user-interface elements " +
  "(buttons, arrows, cursors), borders or graphic overlays. Clothing is plain and unbranded; equipment shows no " +
  "numbers, weight markings or brand names; treadmills, bikes and any machine with a console are out of the frame or turned so their consoles face away from the camera. The advert's words are added later " +
  "by software, so any lettering in the photo ruins it.";

const pct = (v) => `${Math.round(v)}%`;
export const POSES = {
  upright: "standing, full-length",
  compact: "seated, kneeling, crouching, or framed from the waist up",
  low: "horizontal or on the floor — plank, push-up, floor work",
};

/** Can this layout's photo hold this pose? Returns null when it can, else the reason. */
export function poseProblem(treatment, pose, catalogue = loadCatalogue()) {
  const tr = catalogue.treatments.treatments[treatment];
  if (!pose) return null; // undeclared: the prompt's framing still applies
  if (!POSES[pose]) return `unknown pose "${pose}" — use one of ${Object.keys(POSES).join(", ")}`;
  const fit = tr.pose_fit || Object.keys(POSES);
  return fit.includes(pose) ? null : `${treatment} cannot hold ${/^[aeiou]/.test(pose) ? "an" : "a"} ${pose} pose (${POSES[pose]}); it needs ${fit.map((f) => `${f} (${POSES[f]})`).join(" or ")}. Pair this scene with another layout, or change the pose.`;
}
const ASPECT_WORDS = { "1:1": "square (1:1)", "4:5": "portrait 4:5 (a little taller than wide)", "3:4": "portrait 3:4 (taller than wide)", "4:3": "landscape 4:3 (wider than tall)", "9:16": "vertical 9:16 (portrait, taller than wide)" };

/** Plain-language description of where text will sit, from the layout's group regions. */
export function describeTextAreas(layout) {
  return layout.groups.map((g) => {
    const [x, y, w, h] = g.region;
    const across = x <= 8 && x + w >= 92 ? "across the full width" : x + w / 2 < 50 ? `on the left side (${pct(x)}–${pct(x + w)} of the width)` : `on the right side (${pct(x)}–${pct(x + w)} of the width)`;
    return `the area from ${pct(y)} to ${pct(y + h)} of the height, ${across}`;
  });
}

/** Spans (% of height) where a face would be covered: in 9:16, the top and bottom the app covers
 *  (offer-treatments.json → safe_area). 1:1 has no covered zone — its 5% margin is just a margin. */
export function coveredSpans(ratio, T = loadCatalogue().treatments) {
  if (ratio === "1x1") return [];
  const [, y, , h] = T.safe_area[ratio];
  return [[0, y], [y + h, 100]];
}

// The largest stretch of the frame no text area (or covered zone) takes, along one axis, in %.
function largestGap(spans) {
  const gaps = []; let at = 0;
  for (const [a, b] of [...spans].sort((m, n) => m[0] - n[0])) { if (a > at) gaps.push([at, a]); at = Math.max(at, b); }
  if (at < 100) gaps.push([at, 100]);
  return gaps.sort((m, n) => (n[1] - n[0]) - (m[1] - m[0]))[0] || null;
}
const MIN_GAP_PX = 140; // a stretch narrower than this is no place for a face
const fullWidth = (layout) => layout.groups.every(({ region: [x, , w] }) => x <= 8 && x + w >= 92);

/** The free stretch faces and upper bodies can use: [from, to] in % along the axis, or null. */
function freeStretch(layout, { canvas = [1080, 1080], covered = [] } = {}) {
  const wide = fullWidth(layout);
  const spans = layout.groups.map(({ region: [x, y, w, h] }) => (wide ? [y, y + h] : [x, x + w]));
  const g = largestGap(wide ? [...spans, ...covered] : spans);
  const size = wide ? canvas[1] : canvas[0];
  return g && ((g[1] - g[0]) / 100) * size >= MIN_GAP_PX ? { wide, from: g[0], to: g[1] } : null;
}

/** For layouts whose text spans the width: the tallest a person can be and still keep at least
 *  (1 − MAX_SUBJECT_UNDER_TEXT) of their box in the free stretch, as a % of the frame's height.
 *  A stretch at the frame's edge leaves ~8% headroom. Rounded down to 5%. Null for columns. */
export function maxFigureHeight(layout, opts = {}) {
  const f = freeStretch(layout, opts);
  if (!f || !f.wide) return null;
  const free = f.from === 0 || f.to === 100 ? f.to - f.from - 8 : f.to - f.from;
  return free < 5 ? null : Math.min(95, Math.floor(free / (1 - MAX_SUBJECT_UNDER_TEXT) / 5) * 5);
}

/** Where faces and the subject's upper body can go without falling under text or under the app's
 *  covered zones: the biggest free stretch — a band of height when the text spans the width, a side
 *  when the text is a column. Null when there is none (text over the whole live area). */
export function describeSubjectArea(layout, opts = {}) {
  const f = freeStretch(layout, opts);
  if (!f) return null;
  const { wide, from: a, to: b } = f;
  if (wide) return a === 0 ? `the top ${pct(b)} of the frame` : b === 100 ? `the bottom ${pct(100 - a)} of the frame` : `the band between ${pct(a)} and ${pct(b)} of the height`;
  return a === 0 ? `the left ${pct(b)} of the frame` : b === 100 ? `the right ${pct(100 - a)} of the frame` : `the strip between ${pct(a)} and ${pct(b)} of the width`;
}

/**
 * The frame Gemini is asked for. Gemini centres its subject whatever the prompt says (Step 4, runs
 * 1–5), so a square ad is generated from a larger photo — 3:4 when the text spans the width, 4:3
 * for a column — and the checker then crops the square with the people exactly where the layout
 * needs them (check-visual.mjs → bestCrop). visW/visH: the share of the photo the ad shows.
 * Panels and collage tiles are cropped to their own shapes, so they stay square; 9:16 is native.
 */
export function generationFrame(layout, ratio = "1x1") {
  if (ratio !== "1x1") return { aspect: ratio.replace("x", ":"), visW: 1, visH: 1 };
  const bg = layout.background?.type;
  if (bg === "panels" || bg === "collage") return { aspect: "1:1", visW: 1, visH: 1 };
  if (fullWidth(layout)) return freeStretch(layout) ? { aspect: "3:4", visW: 1, visH: 0.75 } : { aspect: "1:1", visW: 1, visH: 1 };
  return { aspect: "4:3", visW: 0.75, visH: 1 };
}

/** The layout's geometry in the generated photo's coordinates, assuming the centred crop. */
export function toGenFrame(layout, f) {
  if (f.visW === 1 && f.visH === 1) return layout;
  const mx = ((1 - f.visW) / 2) * 100, my = ((1 - f.visH) / 2) * 100;
  const map = ([x, y, w, h]) => [mx + x * f.visW, my + y * f.visH, w * f.visW, h * f.visH];
  return { ...layout, groups: layout.groups.map((g) => ({ ...g, region: map(g.region) })), clear_zones: (layout.clear_zones || []).map((z) => ({ ...z, rect: map(z.rect) })) };
}

/**
 * Build the prompt for one visual.
 *   treatment: layout id (its visual_hint and text areas shape the composition)
 *   scene:     what the photo shows — people, activity (from the batch brief; never ad copy)
 *   photography: gym-profile.json → brand_lock.photography
 *   hasReference: whether a photo of the real premises is attached
 *   brandNames:  names to keep out of the prompt (the client's own name included)
 *
 * Words are never named, not even to forbid them: naming "FirenGym" or a neon slogan to an image
 * model invites it to draw them. Never-list items that are about text are covered by the no-text
 * clause and dropped; the client's own name is removed from the rest.
 */
/** How a real session with more than one person looks, by the scene's setting tag. */
export const CANDID = {
  group: "CANDID: a real class caught mid-session. The people are loosely spaced at different angles to the camera, each at a slightly different point of the movement and training at their own pace, and there is some interaction between them — a glance, a word, a grin, a coach's cue.",
  coached: "CANDID: the coach is working with the client — watching closely, cueing, or with a hand ready to help — and the client is focused on the movement.",
};
/** Every photo: real equipment, used as it is meant to be (48-ad batch: a cable row with no machine). */
/**
 * Proper form in a workout photo (2026-12-01, with the videos' form sheets: the owner on the exercise videos — "the
 * exercises are not proper form"). A scene that names one of these movements is asked for it the way a good coach
 * teaches it — said as what the position IS, never as a fault to avoid. By the scene's own words; two movements at
 * most; a portrait has none. The photo check already notes a movement done wrongly (kind "form": a note under the ad,
 * never a refusal — the owner's bar for photos is "raise the average; selection is the final check").
 */
export const PHOTO_FORM = [
  { re: /\bsquat/i, say: "a squat is deep: at its lowest the thighs are level with the floor, both heels are flat, the knees point where the toes point, the chest is up and the back is straight" },
  { re: /\bdeadlift|\brdl\b|hip[- ]hinge/i, say: "a deadlift is a hip hinge: the hips pushed well back, the back flat and long from the head to the hips, the knees bent only a little, the weight close to the legs" },
  { re: /\blunge/i, say: "a lunge is low: the back knee close to the floor, the front thigh level with the floor, the front knee over the ankle, the body upright" },
  { re: /(overhead|shoulder|military)[- ]press|press(es|ing)? [a-z ]{0,24}overhead/i, say: "an overhead press at its top has both arms straight with the elbows locked out, the weights over the shoulders and the body upright, not leaning back" },
  { re: /push[- ]?ups?|press[- ]?ups?/i, say: "a push-up is one straight line from the head to the heels, the hips neither sagging nor lifted, the hands under the shoulders" },
  { re: /\bplank/i, say: "a plank is one straight line from the head to the heels, the hips neither sagging nor lifted" },
  { re: /\bcurl/i, say: "in a curl the elbows stay at the sides of the ribs and the body stays upright" },
  { re: /\brow(s|ing)?\b/i, say: "in a row the back is flat and the elbow is drawn back close to the body" },
  { re: /\bswing/i, say: "a kettlebell swing is a hip hinge: the hips snap forward, the back stays flat, the arms stay long and the bell rises no higher than the chest" },
];
export const formClause = (scene) => { const hits = PHOTO_FORM.filter((x) => x.re.test(String(scene || ""))).slice(0, 2); return hits.length ? `FORM: the movement is shown the way a good coach teaches it — ${hits.map((h) => h.say).join("; ")}. Whatever moment of the movement the scene describes, the body and the load are where they belong at that moment.` : null; };
export const REAL_CLAUSE = "REAL: everything could be photographed in a real gym. The equipment is complete and true to size, and it is used the way it is meant to be: each body rests on the seat, bench or floor that holds it, hands grip real handles, and the load sits where it does in the real exercise.";

/** The 9:16 sibling of a chosen 1:1 photo (Step 8): the first attached photo is the scene itself. Anchoring
 *  is the one prompting technique measured to work (Step 4): the sibling keeps the room, people and moment. */
export const ANCHOR_CLAUSE = "SAME SCENE: the first attached photo is this exact scene, already photographed for the feed advert. Make the same photograph re-framed as a vertical 9:16: the same people with the same faces, ages, builds, clothes and expressions, at the same spot in the same room and light, doing the same thing at the same moment. The taller frame shows more floor below and more ceiling above; nothing else changes.";

// ── formats (Phase 3, 2026-11-10): how each kind of photograph is asked for ──
/** The studio portrait's look: what made the hand-built Jurong West set (68 calls, 60 ads the owner runs as they are). */
export const PORTRAIT_SHOT = "SHOT: an editorial fitness portrait. Soft, even, flattering light on the face; natural skin with real texture; sharp focus on the face; eye-level camera. The feel is relaxed, warm and unforced: at ease in front of the camera, nothing stiff, no hard flex, no strain.";
export const BACKDROP_CLAUSE = {
  "seamless-colour": "BACKDROP: a seamless studio backdrop in the one flat colour the scene names, evenly lit, running behind and under the people with no floor line or only a soft one. Nothing else in the frame: no room, no props beyond what the scene names, no furniture, no windows.",
  "dark-wall": "BACKDROP: a plain dark wall close behind the people, with nothing on it, the light falling off softly into shadow. Nothing else in the frame: no room, no props beyond what the scene names.",
  "gym-floor": "BACKDROP: the gym behind the people, softened to a blur so nothing in it is sharp and nobody else is in it; the people stand well in front of it.",
};
/** Does this photo show the gym's own room (so the room reference and the profile's must-show belong in its prompt)? */
export const needsRoom = ({ format = "workout", backdrop = null } = {}) => format !== "studio-portrait" || backdrop === "gym-floor";
/** The 9:16 sibling of a portrait on a plain backdrop: the taller frame shows more backdrop, not more room. */
export const ANCHOR_CLAUSE_PLAIN = "SAME PORTRAIT: the first attached photo is this exact portrait, already photographed for the feed advert. Make the same photograph re-framed as a vertical 9:16, as if the camera had been held upright and stepped back a little: the same people with the same faces, ages, builds, clothes, expressions and pose, on the same backdrop in the same light. The taller frame shows more of the plain backdrop above the heads and more below; nothing else changes.";

const escapeRe = (n) => n.replace(/[.*+?^${}()|[\]\\]/g, (c) => `\\${c}`);
/** "the real Sculpt Society premises" → "the real premises": the name goes, the meaning stays. */
export const scrubNames = (t, names = []) => names.filter(Boolean).reduce((a, n) => a.replace(new RegExp(`\\s*${escapeRe(n)}('s)?`, "gi"), ""), t).replace(/\s{2,}/g, " ").trim();
/** A never-list item about words (a wordmark, a slogan): the image prompt never names words, even to forbid them. */
export const isAboutText = (t) => /\b(text|wordmark|reading|words?|lettering|slogan)\b/i.test(t);
/**
 * A never-list item about how a photo looks, not a thing in it: "stock gym photos", "a staged look". It
 * guides the image model and never fails a photo — a checker asked whether a real, polished premises photo
 * is a "stock gym photo" says yes (F45 Lower Peirce, 2026-09-26), and there is no mark to point at or remove.
 * Items naming a mark, a fitting or an object (a wordmark, a sconce, oiled models, before-and-after
 * comparisons) are checked as before.
 */
const STYLE_WORDS = /\b(stock|photograph(y|s)?|photos?|imagery|style|aesthetic|vibe|look|feel)\b/i;
// How a photo is framed is a rule for the photographer, not an object in the room: "body-part crops" made the
// clean-up erase a trainer the frame cut off, then refuse its own edit for removing a person (BFIT, 2026-10-02).
const FRAMING_WORDS = /\b(crops?(?!\s+tops?\b)|cropped(?!\s+tops?\b)|cropping|framing|composition|camera angles?|close-?ups?)\b/i; // a crop top is clothing
const ruleParts = (t) => String(t || "").split(/\s+or\s+|\s*[;,]\s*/i).map((s) => s.trim()).filter(Boolean);
export const isStyleRule = (t) => STYLE_WORDS.test(String(t || "")) || (ruleParts(t).length > 0 && ruleParts(t).every((p) => FRAMING_WORDS.test(p)));
/** The never-list items a vision check can look for in a frame; a framing rule inside an item is left out of it
 *  ("body-part crops or oiled fitness models" is checked as "oiled fitness models"). */
export const checkableNever = (list = []) => (list || []).filter((t) => t && !isStyleRule(t))
  .map((t) => (ruleParts(t).some((p) => FRAMING_WORDS.test(p)) ? ruleParts(t).filter((p) => !FRAMING_WORDS.test(p)).join(" or ") : t));

/**
 * Attractive people (2026-11-17, the owner: "attractive people in general. Attractive people get more clicks. Both men and
 * women"). Said as how real, good-looking people look, never as a body to aspire to: ordinary training clothes, nothing
 * revealing (Meta refuses sexually suggestive pictures and adverts that hold up an ideal body), and the realism rules stand.
 */
export const ATTRACTIVE_CLAUSE = "LOOKS: the people are naturally attractive and photogenic — good-looking in the way a well-cast advert's people are: healthy, clear skin, well-groomed hair, a warm and confident presence, fit and well in an everyday way. They are still real people in ordinary training clothes: nothing revealing, nothing glamorised, no retouched look.";
export function buildVisualPrompt({ treatment, scene, ratio = "1x1", photography = {}, hasReference = false, anchor = false, brandNames = [], people = null, setting = null, age = null, shotGuide = null, format = "workout", backdrop = null, attractive = true, catalogue = loadCatalogue() }) {
  const portrait = format === "studio-portrait";
  const room = needsRoom({ format, backdrop }); // a plain backdrop shows no room: no reference, no must-show
  if (!room) hasReference = false;
  const T = catalogue.treatments;
  const tr = T.treatments[treatment];
  if (!tr) throw new Error(`unknown treatment "${treatment}"`);
  if (!scene || typeof scene !== "string") throw new Error("a visual needs a scene: what the photo shows");
  if (/["“”]/.test(scene)) throw new Error("the scene contains quotation marks — scenes describe the picture, never words to show in it");
  const layout = layoutFor(tr, ratio, T);
  const names = brandNames.filter(Boolean);
  const scrub = (t) => scrubNames(t, names);
  const never = (photography.never || []).filter((t) => !isAboutText(t)).map(scrub);
  const must = (photography.must || []).map(scrub);
  // The feed shape of the reference family: the words keep off the model (the catalogue's body_cover), so the photo is
  // composed with the words' place empty of people — or, under a panel (split), with everything in the part that is shown.
  const clear = ((ratio === "4x5" && tr.family !== "formula") || layout.no_touch === true) && typeof T.body_cover?.max === "number";
  const split = layout.background?.type === "split" ? layout.background.photo_h_pct : null;
  const hint = ((clear && tr.visual_hint_clear) || tr.visual_hint).replace(/\s*No text, letters, signage, logos or watermarks anywhere\.\s*$/, "");
  const framing = (clear && tr.visual_framing_clear) || tr.visual_framing;
  const frame = generationFrame(layout, ratio);
  const gl = toGenFrame(layout, frame);
  const [cw, ch] = T.canvas[ratio];
  const where = { canvas: [cw / frame.visW, ch / frame.visH], covered: frame.visH === 1 ? coveredSpans(ratio, T) : [] };
  const areas = describeTextAreas(gl);
  const subjectArea = describeSubjectArea(gl, where);
  const maxH = layout.background?.type ? null : maxFigureHeight(gl, where);
  const lines = [
    portrait ? `A realistic editorial portrait photograph for a gym's social media advert, ${ASPECT_WORDS[frame.aspect] || frame.aspect}.` : `A realistic, natural-light photograph for a gym's social media advert, ${ASPECT_WORDS[frame.aspect] || frame.aspect}.`,
    "",
    NO_TEXT_CLAUSE,
    ONE_PHOTO_CLAUSE,
    "",
    `SCENE: ${scene}`,
  ];
  // The head count is stated outright: "apart from the people in the scene" still let the model add
  // gym-goers in the background of wide shots (48-ad batch, 2026-09-11).
  const count = Number.isInteger(people) ? `Exactly ${people} ${people === 1 ? "person" : "people"} in the whole photo, and nobody else: no one in the background, at other equipment, or reflected in the mirrors.` : "Apart from the people in the scene, the gym is empty — nobody else in the room or reflected in the mirrors.";
  // A portrait is posed by design: at ease, the expression and where they look as the scene says. A workout is candid.
  if (portrait) lines.push(`PEOPLE: ${photography.people ? `${photography.people}. ` : ""}Real people with natural builds and natural skin, not fitness models; relaxed and at ease, with the expression and the gaze the scene describes. ${count}`);
  else if (photography.people) lines.push(`PEOPLE: ${photography.people}. Real people, candid and mid-movement, not posed models; nobody looks into the camera. It is a private session. ${count}`);
  // Group classes came back as line-ups — identical poses at the same instant (48-ad batch, 2026-09-12).
  // Said as what a real class looks like; the faults are never named, since naming invites them.
  if (!portrait && CANDID[setting]) lines.push(CANDID[setting]);
  // Ages on a bell curve over the owner's range (plan-offer-batch → ageTargets): the photo names one.
  if (attractive) lines.push(ATTRACTIVE_CLAUSE);
  if (Number.isInteger(age)) lines.push(portrait ? `AGE: ${people === 2 ? "the people are" : "the person is"} about ${age} years old. If the scene gives another age, this age wins.` : `AGE: the person training is about ${age} years old${setting === "coached" ? "; the coach is any adult age" : ""}. If the scene gives them another age, this age wins.`);
  lines.push(REAL_CLAUSE);
  // Proper form, for a workout scene that names a movement it is written for.
  if (!portrait) { const form = formClause(scene); if (form) lines.push(form); }
  // The workout shot guide is read from workout adverts (mid-rep, peak effort): a portrait has its own look.
  if (portrait) lines.push(PORTRAIT_SHOT, ...(BACKDROP_CLAUSE[backdrop] ? [BACKDROP_CLAUSE[backdrop]] : []));
  else lines.push(...shotClause(shotGuide, setting));
  if (anchor) lines.push(room ? ANCHOR_CLAUSE : ANCHOR_CLAUSE_PLAIN);
  if (must.length && room) lines.push(`SETTING (must show): ${must.join("; ")}.`);
  if (hasReference) {
    // With a shot guide the room is matched but not its light: a flat fluorescent reference made flat photos (F45 Lower Peirce, 2026-09-26).
    lines.push(`${anchor ? "The second attached photo" : "The attached reference photo"} is the real gym. Match its room: wall colour, ceiling, ${shotGuide || portrait ? "" : "lighting, "}floor and equipment.${shotGuide || portrait ? " Light the people as SHOT says, keeping the room recognisable." : ""} ` +
      "Do NOT copy any sign, lettering or neon words from it — none may appear in your image. " +
      "Any people in the reference photo are only there to show the room: they are not in your image, and nobody in your image looks like them.");
  }
  lines.push(
    "",
    `COMPOSITION: ${hint}`,
    ...(framing ? [`FRAMING: ${framing} ${portrait ? "If the scene's pose would not fit this framing, keep the pose and step the camera back or in until it does." : "If the scene's pose would not fit this framing, show a variant of the same exercise that does (for example a seated, kneeling or floor version)."}`] : []),
    split ? `Only the upper ${split}% of this photo is shown in the advert: the words sit on a plain panel under it, not on the photo. Keep every head, face and the action inside the upper ${split}%; what falls below it is cut away.`
      : clear ? `Text will be laid over ${areas.join(" and over ")}. Nobody may be inside ${areas.length > 1 ? "them" : "it"}: no face, no part of anyone's body, nothing they hold. ${areas.length > 1 ? "They show" : "It shows"} only background — wall, floor, mat, equipment — kept free of busy detail behind the words.`
      : `Text will be laid over ${areas.join(" and over ")}. No face may fall inside ${areas.length > 1 ? "them" : "it"}, and keep ${areas.length > 1 ? "them" : "it"} free of busy detail behind the words; ` +
      "the body may run into the text: the words may sit over a torso, arms or legs, never over a face.",
  );
  if (split) lines.push(`SIZE: the main person fills most of the upper ${split}% of the frame — step in close; the frame may cut the body at the waist or the hips.`);
  // A treatment that says its whole composition itself (the Stories tall photo) takes no size or placement line from the geometry.
  else if (tr.composition_only) { if (tr.visual_size) lines.push(`SIZE: ${tr.visual_size}`); }
  else if (clear && subjectArea && layout.background?.type !== "panels") {
    lines.push(`Place the people wholly within ${subjectArea}, with a clear gap between them and where the text goes. ${portrait ? "Frame it as a portrait photographer would, a few steps away." : "Frame the shot close, the way a phone photo taken a few steps away looks."}`);
    lines.push(maxH ? "SIZE: the people fit inside that band from top to bottom — a low, compact pose — and fill the frame from side to side." : "SIZE: the main person fills about 65% to 85% of the frame's height — step in close; the frame may cut the body at the knees or the waist.");
  } else
  if (subjectArea && layout.background?.type !== "panels") {
    lines.push(`Place every face, and the subject's head and upper body, within ${subjectArea}. ${portrait ? "Frame it as a portrait photographer would, a few steps away" : "Frame the shot close, the way a phone photo taken a few steps away looks"}: the body may run into the text area.`);
    // Gemini overshoots a size slightly (run 6: 31% when asked for 30%), so the top of the range is 85% of the maximum.
    if (maxH) { const target = Math.floor((maxH * 0.85) / 5) * 5, lo = Math.max(30, target - 20); lines.push(`SIZE: the main person fills about ${lo}% to ${target}% of the frame's height — step in close; the frame may cut the body at the knees or the waist.`); }
    else if (!layout.background?.type) lines.push("SIZE: the main person fills about 65% to 85% of the frame's height — step in close; the frame may cut the body at the knees or the waist.");
  }
  if (frame.visW < 1 || frame.visH < 1) lines.push("The advert is a square cut from this photo, so keep every head and face whole and inside the frame with a little room above the head; the body may be cut by the frame, as in a close photograph.");
  if (layout.background?.type === "panels") lines.push("This photo will be cropped to a circle: keep the subject centred with space around it.");
  if (layout.background?.type === "collage") lines.push("This photo will be one tile of a collage: a tight, single-subject crop.");
  if (never.length) lines.push("", `NEVER SHOW: ${never.join("; ")}.`);
  return { prompt: lines.join("\n"), treatment, ratio, aspect: frame.aspect, text_areas: layout.groups.map((g) => g.region) };
}
