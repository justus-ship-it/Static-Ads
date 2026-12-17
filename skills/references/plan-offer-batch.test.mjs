/**
 * Offline tests for a batch, end to end (plan-offer-batch.mjs) and the pieces it joins.
 *
 *   node --test skills/references/plan-offer-batch.test.mjs
 *
 * No network and no Gemini spend: the image model and the vision checks are faked. Rendering, colour
 * measurement, the gallery and every verification run for real, in Chrome, on synthetic photos. The
 * live gate is the Step 6 test batch itself, reported separately.
 */

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { join } from "node:path";
import zlib from "node:zlib";
import { launchBrowser, loadCatalogue, renderComposite } from "./render-composites.mjs";
import { fitLayouts } from "./check-visual.mjs";
import { assignVariants } from "./assign-variants.mjs";
import { cropImage } from "./clean-photo.mjs";
import { ageTargets, ageBand, spreadFor, scenePool, SPREAD_WISH, validateBrief, sceneAudience, planVisuals, primaryLayouts, loadScenes, adFolders, carriedPicks, resolveSelections, runBatch, growBatch, growOptions, madeLooks, madeLayouts, madeShape, slug, sceneProblems, sceneWarnings, CHECKS_VERSION, loadRulings, withRulings, MAX_CALLS_CAP } from "./plan-offer-batch.mjs";
const sceneProblemsOf = (s) => sceneProblems(s).join("; ");
import { poseProblem } from "./visual-prompts.mjs";
import { rejectScene } from "./scene-library.mjs";

const CAT = loadCatalogue();
const svg = (w, h, body) => "data:image/svg+xml;base64," + Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">${body}</svg>`).toString("base64");
const SCENES = [
  { id: "m-up", audience: "men", pose: "upright", people: 1, scene: "A man mid-set of a barbell back squat." },
  { id: "m-cmp", audience: "men", pose: "compact", people: 1, scene: "A man seated pressing dumbbells overhead." },
  { id: "m-low", audience: "men", pose: "low", people: 1, scene: "A man holding the top of a push-up." },
  { id: "w-up", audience: "women", pose: "upright", people: 1, scene: "A woman swinging a kettlebell." },
  { id: "w-low", audience: "women", pose: "low", people: 2, scene: "Two women holding forearm planks." },
];
const BRIEF = { batch_id: "test-batch", offer: "12 Week Total Body Reset", free: false, locations: ["BISHAN", "ANG MO KIO"], audience: "MEN", generated: 2, real: ["real/r1.png", "real/r2.png"], looks_per_photo: 2, scenes: null, max_calls: 4, attempts: 2, seed: "t" };

function decodePNG(buf) {
  let pos = 8, w = 0, h = 0, ct = 0; const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos), type = buf.toString("ascii", pos + 4, pos + 8), d = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") { w = d.readUInt32BE(0); h = d.readUInt32BE(4); ct = d[9]; } else if (type === "IDAT") idat.push(d); else if (type === "IEND") break;
    pos += 12 + len;
  }
  const ch = ct === 6 ? 4 : 3, raw = zlib.inflateSync(Buffer.concat(idat)), stride = w * ch, out = Buffer.alloc(h * stride);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) {
    const ft = raw[y * (stride + 1)], line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)), cur = Buffer.alloc(stride);
    for (let i = 0; i < stride; i++) {
      const A = i >= ch ? cur[i - ch] : 0, B = prev[i], C = i >= ch ? prev[i - ch] : 0, x = line[i], p = A + B - C, pa = Math.abs(p - A), pb = Math.abs(p - B), pc = Math.abs(p - C);
      cur[i] = (ft === 0 ? x : ft === 1 ? x + A : ft === 2 ? x + B : ft === 3 ? x + ((A + B) >> 1) : x + (pa <= pb && pa <= pc ? A : pb <= pc ? B : C)) & 255;
    }
    cur.copy(out, y * stride); prev = cur;
  }
  return { w, h, ch, px: out };
}

let browser;
before(async () => { browser = await launchBrowser(); });
after(async () => { await browser?.close(); });

// ── B1 the brief ──────────────────────────────────────────────────────────

test("B1 a brief is refused before anything runs, with a reason for each problem; the offer is never filled in", () => {
  assert.deepEqual(validateBrief(BRIEF), []);
  const cases = [
    [{ offer: undefined }, /offer is required, written exactly/],
    [{ offer: "  " }, /offer is required/],
    [{ offer: "12 Week — Reset" }, /em\/en dash/],
    [{ locations: [] }, /1 to 4 location/],
    [{ locations: ["A", "B", "C", "D", "E"] }, /1 to 4 location/],
    [{ locations: ["BISHAN", "BISHAN"] }, /locations repeat/],
    [{ locations: ["BISHAN\nNORTH"] }, /line break/],
    [{ locations: ["X".repeat(41)] }, /limit is 40/],
    [{ audience: "MEN — ONLY" }, /em\/en dash/],
    [{ batch_id: "Test Batch!" }, /batch_id/],
    [{ generated: 0, real: [] }, /no photos/],
    [{ max_calls: 1 }, /Most image calls \(1\) must cover at least one call for each new photo/],
    // The limits in the screen's own words, with what to do (2026-11-16): 24 new photos and 80 image calls a batch (they were 12 and 40).
    [{ max_calls: MAX_CALLS_CAP + 1 }, /Most image calls: a batch may use 150 at most and this asks for 151\. Set it to 150 or less/],
    [{ generated: 51, max_calls: 60 }, /New photos: a batch makes 50 at most and this asks for 51\. Set it to 50, and make the rest as a second batch/],
    [{ generated: 2.5 }, /New photos is a whole number from 0 to 50/],
    [{ keep_made: "yes" }, /keep_made must be true or false/],
    [{ attempts: 0 }, /attempts/],
    [{ looks_per_photo: 0 }, /looks_per_photo/],
    [{ free: "yes" }, /free must be true or false/],
    [{ scenes: [{ scene: 'A sign reading "OPEN"', pose: "upright", people: 1 }, SCENES[1]] }, /quotation marks/],
    [{ scenes: [SCENES[0]] }, /at least one per generated photo/],
    [{ scene_audience: "kids" }, /scene_audience/],
  ];
  for (const [change, why] of cases) {
    const errs = validateBrief({ ...BRIEF, ...change });
    assert.ok(errs.some((e) => why.test(e)), `${JSON.stringify(change)} should be refused for ${why}; got ${errs}`);
  }
  assert.deepEqual(validateBrief({ ...BRIEF, audience: null }), [], "the audience is optional");
  const dashes = validateBrief({ ...BRIEF, offer: "12 Week — Reset", locations: ["BISHAN", "ANG MO KIO", "TOA PAYOH"] }).filter((e) => /dash/.test(e));
  assert.equal(dashes.length, 1, `one problem, one message — not one per location: ${dashes}`);
  assert.deepEqual(validateBrief({ ...BRIEF, locations: ["BISHAN", " TOA PAYOH"] }), ['" TOA PAYOH": location has leading or trailing spaces'], "a location's own problem names the location");
});

test("B1b scenes suit the audience callout; an unapproved library is refused for generation", () => {
  assert.equal(sceneAudience("MEN"), "men");
  assert.equal(sceneAudience("MEN WANTED"), "men");
  assert.equal(sceneAudience("LADIES WANTED"), "women");
  assert.equal(sceneAudience("MUMS OF BISHAN"), "women");
  assert.equal(sceneAudience(null), "any");
  assert.equal(sceneAudience("NEW TO THE GYM?"), "any");
  // Chinese callouts (2026-10-07: "女性" had been read as "anyone", and a women's batch planned men's scenes).
  for (const [a, want] of [["女性", "women"], ["女生限定", "women"], ["信義區媽媽", "women"], ["辣台妹挑戰", "women"], ["男士", "men"], ["信義區男生", "men"], ["男女皆可", "any"], ["忙碌上班族", "any"]]) assert.equal(sceneAudience(a), want, a);
  assert.equal(sceneAudience("MEN", "any"), "any", "the brief can say outright");
  const dir = mkdtempSync(join(tmpdir(), "scenes-"));
  try {
    const p = join(dir, "scenes.json");
    writeFileSync(p, JSON.stringify({ approved: false, scenes: SCENES }));
    assert.throws(() => loadScenes(p), /not approved yet/);
    assert.equal(loadScenes(p, { allowDraft: true }).length, SCENES.length, "a dry run may plan from a draft");
    writeFileSync(p, JSON.stringify({ approved: true, scenes: [...SCENES, { id: "bad", pose: "flying", people: 1, scene: "x" }] }));
    assert.throws(() => loadScenes(p), /pose must be one of/);
    // A gendered callout draws from its own scenes; mixed ("any") scenes serve ungendered callouts and
    // fill in only when the gendered scenes are too few (2026-09-12: a women's batch had planned men).
    const MIX = [...SCENES, { id: "a-pair", audience: "any", pose: "upright", people: 2, scene: "A man and a woman lifting." }, { id: "a-class", audience: "any", pose: "upright", people: 3, scene: "A mixed class." }];
    const ids = (v) => v.map((x) => x.scene_id);
    const women = planVisuals({ count: 2, scenes: MIX, audience: "women", seed: "s", catalogue: CAT });
    assert.ok(ids(women).every((id) => id.startsWith("w-")), `women only: ${ids(women)}`);
    const many = planVisuals({ count: 4, scenes: MIX, audience: "women", seed: "s", catalogue: CAT });
    assert.ok(ids(many).some((id) => id.startsWith("a-")) && ids(many).filter((id) => id.startsWith("w-")).length === 2, `the two women's scenes, then mixed ones to fill: ${ids(many)}`);
    assert.ok(!ids(many).some((id) => id.startsWith("m-")), "never the other gender's");
    const anyone = planVisuals({ count: 4, scenes: MIX, audience: "any", seed: "s", catalogue: CAT });
    assert.ok(ids(anyone).some((id) => id.startsWith("a-")), `an ungendered callout uses the mixed scenes: ${ids(anyone)}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── B2 photos to generate ─────────────────────────────────────────────────

test("B1c the spread a gym's library can deliver: the wished values its pool for the audience shows (the planner's match: a goblet squat is a squat), in the wish's order; the rest named; a tag with nothing left dropped; the pool is the planner's own (mixed scenes only when the gendered ones are fewer than the photos)", () => {
  const sc = (id, audience, t) => ({ id, audience, pose: "upright", people: 1, scene: `A scene ${id}.`, ...t });
  const lib = [
    sc("w1", "women", { exercise: "goblet-squat", age: "young", setting: "solo", equipment: "dumbbells" }),
    sc("w2", "women", { exercise: "walking-lunge", age: "prime", setting: "group", equipment: "bodyweight" }),
    sc("a1", "any", { exercise: "barbell-deadlift", age: "older", setting: "coached", equipment: "barbell" }),
    sc("m1", "men", { exercise: "bench-press", age: "older", setting: "coached", equipment: "barbell" }),
  ];
  let s = spreadFor({ scenes: lib, audience: "women", count: 2 });
  assert.deepEqual(s.must_show, { exercise: ["lunge", "squat"], age: ["young", "prime"], setting: ["solo", "group"], equipment: ["bodyweight", "dumbbells"] }, "two women's scenes cover two photos: only their own count");
  assert.deepEqual(s.left_out, ["exercise deadlift", "exercise bench-press", "age older", "setting coached", "equipment barbell"], "the men's bench press never counts for a women's batch");
  s = spreadFor({ scenes: lib, audience: "women", count: 5 });
  assert.deepEqual([s.must_show.exercise, s.must_show.age, s.left_out], [["lunge", "squat", "deadlift"], ["young", "prime", "older"], ["exercise bench-press"]], "more photos than own scenes: the mixed ones join the pool");
  assert.deepEqual(scenePool(lib, "women", 5).map((x) => x.id), ["w1", "w2", "a1"]);
  assert.deepEqual(spreadFor({ scenes: [], audience: "men", count: 3 }), { must_show: {}, left_out: Object.entries(SPREAD_WISH).flatMap(([t, vs]) => vs.map((v) => `${t} ${v}`)) });
  // What it gives, the planner accepts: planning with it never refuses for a missing value.
  const full = spreadFor({ scenes: lib, audience: "women", count: 5 });
  assert.equal(planVisuals({ count: 3, scenes: lib, audience: "women", seed: "b1c", mustShow: full.must_show }).length, 3);
  const whole = planVisuals({ count: 3, scenes: lib, audience: "women", seed: "b1c", mustShow: SPREAD_WISH });
  assert.ok(whole.length === 3 && whole.notShown.some((x) => /bench-press.*no women's scene in the library shows it/.test(x)), "the whole wish used to refuse the plan; now what no scene shows is left out and said (2026-10-07)");
});

test("B1d ages on a bell curve over the owner's range (2026-09-27): seeded, inside the range, most near the middle; the planner picks a scene of each photo's age band first and the photo carries its age; the brief's range is checked", () => {
  const a = ageTargets({ range: [25, 60], count: 400, seed: "x" });
  assert.deepEqual(ageTargets({ range: [25, 60], count: 400, seed: "x" }), a, "the same brief, the same ages");
  assert.ok(a.every((n) => Number.isInteger(n) && n >= 25 && n <= 60));
  const mean = a.reduce((t, n) => t + n, 0) / a.length, inForties = a.filter((n) => n >= 35 && n <= 50).length / a.length;
  assert.ok(Math.abs(mean - 42.5) < 1.5, `mean ${mean}`); assert.ok(inForties > 0.55, `${inForties} between 35 and 50`);
  const narrow = ageTargets({ range: [50, 60], count: 200, seed: "y" });
  assert.ok(narrow.filter((n) => n >= 53 && n <= 57).length / 200 > 0.55, "50-60: most near 55");
  assert.equal(ageTargets({ range: null, count: 3 }), null);
  assert.deepEqual([ageBand(25), ageBand(30), ageBand(49), ageBand(50)], ["young", "prime", "prime", "older"]);
  const sc = (id, age) => ({ id, audience: "women", pose: "upright", people: 1, exercise: `ex-${id}`, age, setting: "solo", equipment: "dumbbells", muscles: "legs", scene: `A woman training (${id}).` });
  const lib = [sc("y1", "young"), sc("y2", "young"), sc("p1", "prime"), sc("p2", "prime"), sc("o1", "older"), sc("o2", "older")];
  const plan = planVisuals({ count: 4, scenes: lib, audience: "women", seed: "b1d", ages: [44, 41, 58, 27] });
  assert.deepEqual(plan.map((x) => [x.age, lib.find((s) => s.id === x.scene_id).age]), [[44, "prime"], [41, "prime"], [58, "older"], [27, "young"]]);
  assert.ok(planVisuals({ count: 2, scenes: lib, audience: "women", seed: "b1d" }).every((x) => x.age === undefined), "no range: no age");
  for (const bad of [[25], [60, 25], [10, 40], [25, 90], ["25", 40]]) assert.ok(validateBrief({ ...BRIEF, age_range: bad }).some((e) => /age_range/.test(e)), JSON.stringify(bad));
  assert.ok(!validateBrief({ ...BRIEF, age_range: [25, 60] }).some((e) => /age_range/.test(e)));
});

test("B2 each photo to generate gets a layout it is made for and a scene that suits the audience and that layout's pose", () => {
  const prim = primaryLayouts(CAT);
  assert.deepEqual([...prim].sort(), ["t1-bottom-stack", "t2-top-bottom-split", "t3-right-column", "t5-offer-band", "t6-left-column"], "only single-photo layouts with a subject area");
  for (const seed of ["a", "b", "c", "d"]) {
    const vs = planVisuals({ count: 5, scenes: SCENES, audience: "men", seed });
    for (const v of vs) {
      assert.ok(v.scene_id.startsWith("m-"), `${v.id}: a men's scene for a MEN brief (${v.scene_id})`);
      assert.equal(poseProblem(v.treatment, v.pose), null, `${v.id}: ${v.pose} fits ${v.treatment}`);
      assert.ok(prim.includes(v.treatment));
    }
    assert.equal(new Set(vs.slice(0, 3).map((v) => v.scene_id)).size, 3, "no scene repeats while an unused one fits");
  }
  assert.deepEqual(planVisuals({ count: 3, scenes: SCENES, audience: "men", seed: "x" }), planVisuals({ count: 3, scenes: SCENES, audience: "men", seed: "x" }), "seeded");
  assert.equal(planVisuals({ count: 0, scenes: [], audience: "men" }).length, 0);
  assert.throws(() => planVisuals({ count: 1, scenes: SCENES.filter((s) => s.audience === "women"), audience: "men" }), /no scene in the library suits/);
  // A layout that only holds low poses (T2, T5) is only given a low scene.
  const lowOnly = planVisuals({ count: 5, scenes: SCENES, audience: "men", seed: "q" }).filter((v) => ["t2-top-bottom-split", "t5-offer-band"].includes(v.treatment));
  for (const v of lowOnly) assert.equal(v.pose, "low");
  assert.deepEqual(planVisuals({ count: 2, scenes: SCENES, audience: "men", seed: "e", exclude: { layouts: ["t1-bottom-stack", "t3-right-column", "t6-left-column"] } }).map((v) => v.treatment).sort(), ["t2-top-bottom-split", "t5-offer-band"], "the client's excluded layouts are never used");
});

test("B2b ten photos spread across exercise, age, setting and equipment — not six squats", () => {
  const T = (id, pose, people, exercise, age, setting, equipment, muscles) => ({ id, audience: "men", pose, people, exercise, age, setting, equipment, muscles, scene: `Scene ${id}.` });
  const LIB = [
    T("a", "upright", 1, "back-squat", "young", "solo", "barbell", "legs"), T("b", "upright", 1, "back-squat", "prime", "solo", "barbell", "legs"),
    T("c", "upright", 1, "back-squat", "older", "solo", "barbell", "legs"), T("d", "upright", 1, "goblet-squat", "prime", "solo", "kettlebell", "legs"),
    T("e", "upright", 1, "deadlift", "young", "solo", "barbell", "back"), T("f", "upright", 2, "deadlift", "prime", "coached", "barbell", "back"),
    T("g", "low", 1, "bench-press", "prime", "solo", "dumbbells", "chest"), T("h", "upright", 2, "bench-press", "prime", "coached", "barbell", "chest"),
    T("i", "upright", 1, "lunge", "young", "solo", "dumbbells", "legs"), T("j", "upright", 1, "lunge", "older", "solo", "bodyweight", "legs"),
    T("k", "low", 1, "push-up", "prime", "solo", "bodyweight", "chest"), T("l", "compact", 1, "seated-press", "prime", "solo", "dumbbells", "shoulders"),
    T("m", "upright", 3, "kettlebell-swing", "prime", "group", "kettlebell", "full-body"), T("n", "low", 4, "plank", "prime", "group", "bodyweight", "core"),
    T("o", "compact", 1, "cable-row", "older", "solo", "cable", "back"), T("p", "upright", 2, "box-squat", "older", "coached", "bodyweight", "legs"),
  ];
  for (const seed of ["v1", "v2", "v3"]) {
    const vs = planVisuals({ count: 10, scenes: LIB, audience: "men", seed });
    const distinct = (k) => new Set(vs.map((v) => v.tags[k])).size;
    assert.equal(new Set(vs.map((v) => v.scene_id)).size, 10, "ten different scenes");
    assert.ok(distinct("exercise") >= 9, `exercises: ${vs.map((v) => v.tags.exercise)}`);
    assert.equal(distinct("age"), 3, "young, prime and older all appear");
    assert.equal(distinct("setting"), 3, "solo, coached and group all appear");
    assert.ok(distinct("equipment") >= 5, `equipment: ${vs.map((v) => v.tags.equipment)}`);
    assert.ok(vs.filter((v) => v.tags.exercise === "back-squat").length <= 1, "not three back squats while other exercises are unused");
    for (const v of vs) assert.equal(poseProblem(v.treatment, v.pose), null);
    assert.ok(new Set(vs.map((v) => v.treatment)).size >= 4, "layouts spread too");
  }
  // The tags are checked, and the head count must agree with the setting.
  assert.match(sceneProblemsOf({ ...LIB[0], age: "ancient" }), /age must be one of young, prime, older/);
  assert.match(sceneProblemsOf({ ...LIB[0], setting: "group" }), /a group scene has at least 3 people/);
  assert.match(sceneProblemsOf({ ...LIB[12], people: 7 }), /people must be 1 to 6/);
  assert.match(sceneProblemsOf({ ...LIB[5], people: 1 }), /a coached scene has at least 2 people/);
  assert.equal(sceneProblemsOf(LIB[13]), "", "a group of four planking is fine");

  // must_show: what the brief names comes first, and stays close to even.
  const must = { exercise: ["lunge", "squat", "deadlift", "bench-press"], age: ["young", "prime", "older"], setting: ["solo", "coached", "group"] };
  for (const seed of ["m1", "m2", "m3", "m4"]) {
    const vs = planVisuals({ count: 9, scenes: LIB, audience: "men", seed, mustShow: must });
    const src = vs.map((v) => LIB.find((x) => x.id === v.scene_id));
    for (const ex of must.exercise) assert.ok(src.some((x) => x.exercise.split("-").includes(ex) || x.exercise.includes(ex)), `${seed}: ${ex} is shown`);
    for (const k of ["age", "setting"]) {
      const n = must[k].map((v) => src.filter((x) => x[k] === v).length);
      assert.ok(Math.min(...n) >= 1 && Math.max(...n) - Math.min(...n) <= 3, `${seed}: ${k} close to even: ${n}`);
    }
  }
  const snatch = planVisuals({ count: 3, scenes: LIB, audience: "men", mustShow: { exercise: ["snatch"] } });
  assert.deepEqual([snatch.length, snatch.notShown], [3, ['exercise "snatch" (no men\'s scene in the library shows it)']], "a wish no scene shows is left out and said, not refused (2026-10-07)");
  const few = planVisuals({ count: 1, scenes: LIB, audience: "men", mustShow: must });
  assert.ok(few.notShown?.length > 0, "too few photos: the plan says what could not be shown");
  assert.match(validateBrief({ ...BRIEF, must_show: { hair: ["long"] } }).join(), /unknown tag "hair"/);
  assert.match(validateBrief({ ...BRIEF, must_show: { age: ["teen"] } }).join(), /"teen" is not one of young, prime, older/);
  assert.deepEqual(validateBrief({ ...BRIEF, must_show: must }), []);
});

test("B2c a scene added to an approved library waits as a draft until it is approved", () => {
  const dir = mkdtempSync(join(tmpdir(), "drafts-"));
  try {
    const p = join(dir, "scenes.json");
    writeFileSync(p, JSON.stringify({ approved: true, scenes: [SCENES[0], { ...SCENES[1], id: "new-one", draft: true }] }));
    assert.deepEqual(loadScenes(p).map((x) => x.id), ["m-up"], "drafts are not generated from");
    assert.deepEqual(loadScenes(p, { allowDraft: true }).map((x) => x.id), ["m-up", "new-one"], "a dry run can plan with them for review");
    writeFileSync(p, JSON.stringify({ approved: true, scenes: [SCENES[0], { ...SCENES[1], id: "m-up" }] }));
    assert.throws(() => loadScenes(p), /share an id/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── B3 fit ────────────────────────────────────────────────────────────────

test("B3 one check judges a photo against every layout: looks only where it works, each with its own crop", () => {
  const f = (a, size) => Object.fromEntries(Object.entries(fitLayouts(a, { imageSize: size, expectPeople: true, maxPeople: 1 })).map(([k, v]) => [k.split("-")[0], v]));
  const high = f({ people_box: [80, 380, 420, 620], face_boxes: [[90, 460, 170, 540]], people_count: 1 }, [896, 1200]);
  assert.ok(high.t1.ok && high.t4.ok, "a subject high in the frame carries bottom text");
  // Since 2026-09-27 the words may sit over part of the body (65%), never a face: a centred subject can carry a column…
  assert.ok(high.t3.ok && high.t6.ok, "a centred subject: the column may sit over part of the body");
  // …but not one standing almost wholly under it.
  const right = f({ people_box: [80, 600, 420, 950], face_boxes: [[90, 720, 170, 800]], people_count: 1 }, [896, 1200]);
  assert.ok(!right.t3.ok && right.t6.ok, "a subject on the right: the right-hand column would cover most of them; the left-hand one fits");
  assert.ok(high.t1.focus[1] < 0.5, "and T1's crop keeps the subject clear of the bottom text");
  const left = f({ people_box: [150, 60, 900, 330], face_boxes: [[160, 150, 250, 240]], people_count: 1 }, [1200, 896]);
  assert.ok(left.t3.ok && !left.t6.ok, "a subject on the left carries the right-hand column, never the left-hand one over them");
  assert.ok(left.t1.ok, "and, with the face high, the bottom words may cover their legs (since 2026-09-27)");
  assert.ok(left.t3.focus[0] < 0.5);
  const low = f({ people_box: [420, 150, 600, 850], face_boxes: [[430, 700, 500, 780]], people_count: 1 }, [1024, 1024]);
  assert.ok(low.t2.ok && low.t5.ok, "a low, wide pose fits the split layouts");
  const empty = f({ people_box: null, face_boxes: [], people_count: 0 }, [1535, 1146]);
  assert.equal(Object.values(fitLayouts({ people_box: null, face_boxes: [], people_count: 0 }, { imageSize: [1535, 1146], expectPeople: false })).every((v) => v.ok), true, "a real photo with no people fits every layout");
  assert.ok(!empty.t1.ok, "…but a generated photo that should show people and shows none fits nothing");
});

// ── B4 looks from the layouts each photo can carry ─────────────────────────

test("B4 the planner only picks layouts each photo can carry; a generated photo's own layout is its first look", () => {
  const visuals = ["g01", "g02", "r01", "r02"].map((id) => ({ id }));
  const all = Object.keys(CAT.treatments.treatments);
  const allowed = { g01: ["t1-bottom-stack", "t4-centred-stack", "t7-collage", "t8-panels-band"], g02: ["t3-right-column", "t4-centred-stack", "t7-collage", "t8-panels-band"], r01: all, r02: all };
  const prefer = { g01: "t1-bottom-stack", g02: "t3-right-column" };
  for (const seed of ["s1", "s2", "s3", "s4", "s5"]) {
    const plan = assignVariants({ visuals, perVisual: 2, text: { audience: "MEN" }, seed, allowed, prefer });
    const looks = new Set();
    for (const c of plan.candidates) {
      for (const id of c.images) assert.ok(allowed[id].includes(c.treatment), `${seed} ${c.id}: ${c.treatment} on ${id}, which cannot carry it`);
      const key = `${c.treatment}|${c.style}|${c.palette}`;
      assert.ok(!looks.has(key), "no look repeats"); looks.add(key);
    }
    for (const [id, want] of Object.entries(prefer)) assert.equal(plan.candidates.find((c) => c.visual === id).treatment, want, `${seed}: ${id}'s first look is the layout it was made for`);
    for (const v of visuals) {
      const on = plan.candidates.filter((c) => c.visual === v.id);
      assert.equal(new Set(on.map((c) => c.treatment)).size, on.length, "a photo never repeats a layout");
    }
  }
  // A photo with one place for its words and nowhere else (2026-11-17, the words keep off the model): its second look takes that
  // place again in another type and pairing, rather than the batch losing the ad or the plan being refused.
  const one = assignVariants({ visuals: [{ id: "g01" }], perVisual: 2, allowed: { g01: ["t1-bottom-stack"] } }).candidates;
  assert.deepEqual([one.map((c) => c.treatment), new Set(one.map((c) => c.style)).size, new Set(one.map((c) => c.palette)).size], [["t1-bottom-stack", "t1-bottom-stack"], 2, 2]);
  // A photo no layout can carry gets no look, and the plan says so.
  const none = assignVariants({ visuals: [{ id: "g01" }, { id: "g02" }], perVisual: 2, allowed: { g01: [], g02: ["t1-bottom-stack"] } });
  assert.ok(none.candidates.every((c) => c.visual === "g02") && none.notes.some((n) => /g01: no look — no layout keeps its words off the model/.test(n)), JSON.stringify(none.notes));
  // A small batch leaves most palettes unused because it has few ads, not because of colour: say so only when a palette really clashed.
  const grey = { overall: { hue: 0, strength: 0 }, layouts: Object.fromEntries(Object.keys(CAT.treatments.treatments).map((k) => [k, { hue: 0, strength: 0, cells: [] }])) };
  const small = assignVariants({ visuals: [{ id: "r01" }, { id: "r02" }], perVisual: 2, text: { audience: "MEN" }, photoStats: [grey, grey], seed: "n" });
  assert.ok(!small.notes.some((n) => /clash/.test(n)), `no palette clashes with a grey photo: ${small.notes}`);
});

// ── B5–B8 the whole batch, offline ─────────────────────────────────────────

/** A synthetic "generated" photo: a dark room with a lighter figure high in the frame. */
async function fakePhoto(w, h, out) {
  return cropImage(browser, svg(w, h, `<rect width="100%" height="100%" fill="#3a1414"/><rect x="${w * 0.2}" y="${h * 0.55}" width="${w * 0.6}" height="${h * 0.3}" fill="#2a2a2a"/><rect x="${w * 0.42}" y="${h * 0.1}" width="${w * 0.16}" height="${h * 0.3}" fill="#c9a27e"/><circle cx="${w * 0.5}" cy="${h * 0.12}" r="${w * 0.04}" fill="#e0b48f"/>`), [0, 0, w, h], out);
}
const SIZES = { "3:4": [896, 1200], "4:3": [1200, 896], "1:1": [1024, 1024], "4:5": [928, 1160] };

function brandSetup() {
  const dir = mkdtempSync(join(tmpdir(), "batch-"));
  mkdirSync(join(dir, "brand-assets", "real"), { recursive: true });
  writeFileSync(join(dir, "gym-profile.json"), JSON.stringify({ display_name: "Test Gym", brand_lock: { photography: { must: ["a real gym"], never: ["the old logo"], people: "SEA mix, 25-45" } } }));
  writeFileSync(join(dir, "scenes.json"), JSON.stringify({ approved: true, scenes: SCENES }));
  return dir;
}

function fakes(calls) {
  return {
    // The model: a photo of the requested shape.
    generate: async (prompt, refs, { aspectRatio }) => {
      calls.push(aspectRatio);
      const [w, h] = SIZES[aspectRatio] || SIZES["1:1"], p = join(tmpdir(), `gen-${Date.now()}-${Math.random()}.png`);
      await fakePhoto(w, h, p);
      const buffer = readFileSync(p); rmSync(p);
      return { buffer, ext: "png" };
    },
    // A generated photo's check: the figure where fakePhoto drew it.
    check: async () => ({ ok: true, failures: [], notes: ["2 people in the picture; the scene has 1"], stray_text: [], excluded: [], dismissed: [], faces: [[80, 460, 160, 540]], focus: [0.5, 0.35], placement: { people_box: [80, 400, 420, 600], people_count: 1 } }),
    checkRef: async () => [],
    checkPhoto: async () => ({ text: [], never: [], people_count: 0, people_box: null, face_boxes: [] }),
    compositor: null,
  };
}

async function realPhotos(dir) {
  await cropImage(browser, svg(1535, 1146, `<rect width="100%" height="100%" fill="#8e1b1b"/><rect y="700" width="1535" height="446" fill="#2b2b2b"/><rect x="200" y="420" width="120" height="300" fill="#111"/>`), [0, 0, 1535, 1146], join(dir, "brand-assets", "real", "r1.png"));
  await cropImage(browser, svg(1874, 795, `<rect width="100%" height="100%" fill="#1c1c1c"/><rect y="0" width="1874" height="360" fill="#9c2a2a"/><rect x="900" y="300" width="200" height="300" fill="#444"/>`), [0, 0, 1874, 795], join(dir, "brand-assets", "real", "r2.png"));
}

test("B5–B8 a whole batch offline: planned, generated within budget, fitted, rendered for each location, in the gallery, re-rendered for free", async () => {
  const dir = brandSetup();
  try {
    await realPhotos(dir);
    const calls = [], out = join(dir, "outputs", "test-batch"), logs = [];
    const deps = { ...fakes(calls), browser };
    const r = await runBatch({ brandDir: dir, brief: BRIEF, deps, log: (m) => logs.push(m) });

    // B7 budget: two photos to make, each passed first time.
    assert.equal(r.calls, 2);
    assert.ok(calls.length <= BRIEF.max_calls);
    // B8 every ad rendered and verified; 4 photos × 2 looks × 2 locations.
    assert.equal(r.batch.failed.length, 0, JSON.stringify(r.batch.failed));
    assert.equal(r.batch.ads.length, 16);
    for (const c of r.results) for (const x of c.renders) assert.ok(x.r.ok, `${c.id} ${x.text.location}: ${x.r.failures}`);
    // Looks only in layouts the photos can carry.
    const allowed = Object.fromEntries(r.batch.photos.map((p) => [p.id, p.allowed]));
    for (const ad of r.batch.ads) for (const id of ad.photos) assert.ok(allowed[id].includes(ad.treatment), `${ad.folder}: ${id} cannot carry ${ad.treatment}`);
    for (const p of r.batch.photos.filter((p) => p.kind === "generated")) assert.ok(poseProblem(p.primary, SCENES.find((s) => s.id === p.scene_id).pose) === null);

    // B5 locations: the same look, photos and crop for each location; only the location line's words differ.
    const byCand = {};
    for (const ad of r.batch.ads) (byCand[ad.candidate] ||= []).push(ad);
    for (const [cid, pair] of Object.entries(byCand)) {
      assert.deepEqual(pair.map((a) => a.location), ["BISHAN", "ANG MO KIO"]);
      const [a, b] = pair;
      for (const k of ["treatment", "style", "palette", "photos", "crop"]) assert.deepEqual(a[k], b[k], `${cid}: ${k} differs between locations`);
      assert.deepEqual({ ...a.words, location: null }, { ...b.words, location: null });
      const c = r.results.find((x) => x.id === cid);
      const words = (x) => Object.fromEntries(x.r.report.blocks.map((bl) => [bl.block, bl.text]));
      const [wa, wb] = c.renders.map(words);
      assert.deepEqual({ ...wa, location: null }, { ...wb, location: null }, `${cid}: every line but the location is identical`);
      assert.equal(wa.location, "BISHAN"); assert.equal(wb.location, "ANG MO KIO");
      assert.equal(wa.duration, "12 Week"); assert.equal(wa.offer_name, "Total Body Reset"); assert.equal(wa.audience, "MEN");
      // The same scrim for every location (one location's longer word may need one; then all get it).
      assert.deepEqual(c.renders[0].r.report.groups.map((g) => g.scrim.alpha), c.renders[1].r.report.groups.map((g) => g.scrim.alpha), `${cid}: the same scrim for both locations`);
      // Outside the text groups, the two ads are the same picture: same photo, same crop.
      const A = decodePNG(readFileSync(join(out, a.file))), B = decodePNG(readFileSync(join(out, b.file)));
      let diff = 0, n = 0;
      for (let y = 0; y < A.h; y += 3) for (let x = 0; x < A.w; x += 3) {
        const inText = c.renders.some((rr) => rr.r.report.blocks.some((bl) => x >= bl.rect.x - 40 && x <= bl.rect.x + bl.rect.w + 40 && y >= bl.rect.y - 40 && y <= bl.rect.y + bl.rect.h + 40));
        if (inText) continue;
        n++; const i = (y * A.w + x) * A.ch;
        if (Math.abs(A.px[i] - B.px[i]) + Math.abs(A.px[i + 1] - B.px[i + 1]) + Math.abs(A.px[i + 2] - B.px[i + 2]) > 6) diff++;
      }
      assert.ok(diff / n < 0.02, `${cid}: away from the text, the two locations' ads are the same picture (${(100 * diff / n).toFixed(1)}% differ)`);
    }

    // B6 gallery: every ad is found by the unchanged gallery; a pick maps back to its full record.
    const html = readFileSync(join(out, "gallery.html"), "utf-8");
    for (const ad of r.batch.ads) assert.ok(html.includes(ad.folder), `gallery is missing ${ad.folder}`);
    // What the checks noted about a photo is shown under each of its ads, and kept in batch.json.
    const notes = JSON.parse(readFileSync(join(out, "gallery-notes.json"), "utf-8"));
    const genAds = r.batch.ads.filter((a) => a.photos[0].startsWith("g"));
    assert.ok(genAds.length > 0);
    for (const ad of genAds) assert.match(notes[ad.folder] || "", /^g0\d: 2 people in the picture; the scene has 1/, `no note for ${ad.folder}`);
    assert.ok(html.includes("Checks noted: g0"), "the gallery shows the notes");
    assert.ok(r.batch.photos.filter((p) => p.kind === "generated").every((p) => p.notes?.[0] === "2 people in the picture; the scene has 1"));
    assert.ok(r.batch.photos.filter((p) => p.kind === "real").every((p) => !p.notes), "real photos carry no notes");
    const [first, second] = r.batch.ads;
    const picks = { excluded: [second.folder], [first.folder]: { "1x1": first.file }, [second.folder]: { "1x1": second.file } };
    const chosen = resolveSelections(out, picks);
    assert.equal(chosen.length, 1, "an excluded ad is not chosen");
    assert.equal(chosen[0].folder, first.folder);
    assert.deepEqual(chosen[0].words, { location: first.location, audience: "MEN", offer: "12 Week Total Body Reset", free: false });
    assert.ok(chosen[0].photo_files.length >= 1 && chosen[0].treatment && chosen[0].style && chosen[0].palette);
    assert.throws(() => resolveSelections(out, { excluded: [], "999-c99-x": { "1x1": "x" } }), /did not make: 999-c99-x/);
    for (const ad of r.batch.ads) assert.match(ad.folder, /^\d{3}-c\d{2}-[a-z0-9-]+-t\d-[a-z-]+$/);

    // B7 resume: a second run with the photos on disk makes no image calls and gives the same batch.
    const again = await runBatch({ brandDir: dir, brief: BRIEF, deps, log: () => {} });
    assert.equal(again.calls, 0, "photos already passed are reused");
    assert.deepEqual(again.batch.ads.map((a) => a.folder), r.batch.ads.map((a) => a.folder), "same seed, same batch");

    // B7 render-only: a new offer name, zero image calls, and every ad carries the new words.
    const n0 = calls.length;
    const renamed = await runBatch({ brandDir: dir, brief: { ...BRIEF, offer: "6 Week Strength Kickstart" }, renderOnly: true, deps, log: () => {} });
    assert.equal(calls.length, n0, "no image calls");
    assert.equal(renamed.calls, 0);
    assert.equal(renamed.batch.image_calls, r.calls, "a free re-render keeps the record of what the batch's photos cost");
    assert.equal(renamed.batch.image_calls_this_run, 0);
    for (const c of renamed.results) for (const x of c.renders) {
      const w = Object.fromEntries(x.r.report.blocks.map((bl) => [bl.block, bl.text]));
      assert.equal(w.duration, "6 Week"); assert.equal(w.offer_name, "Strength Kickstart");
    }
    for (const ad of renamed.batch.ads) assert.equal(ad.words.offer, "6 Week Strength Kickstart");
    assert.ok(renamed.batch.ads.every((ad) => existsSync(join(out, ad.file))));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B7b the budget holds when photos fail, and a photo that never passes is left out, not used", async () => {
  const dir = brandSetup();
  try {
    await realPhotos(dir);
    const calls = [];
    const deps = { ...fakes(calls), browser, check: async () => ({ ok: false, failures: ["stray text in the picture: sign \"X\""], faces: [], focus: [0.5, 0.5], placement: { people_box: null, people_count: 1 } }) };
    const logs = [];
    const r = await runBatch({ brandDir: dir, brief: { ...BRIEF, max_calls: 3, attempts: 5 }, deps, log: (m) => logs.push(m) });
    assert.equal(calls.length, 3, "never more than max_calls");
    assert.ok(r.batch.photos.every((p) => p.kind === "real"), "no failed photo is used");
    assert.ok(logs.some((l) => /g0\d: no passing photo/.test(l)));
    assert.equal(r.batch.ads.length, 2 * 2 * 2, "the real photos still make their ads");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B7e a photo whose own layout's ad does not verify still joins the batch, with no primary look, for the layouts it fits", async () => {
  const dir = brandSetup();
  try {
    await realPhotos(dir);
    const calls = [], logs = [];
    // The finished-ad check fails g01 for its own layout every time; everything else verifies.
    const compositor = { async compose(file, faces, v) { return v.id.startsWith("g01") ? { ok: false, failures: ['"duration" covers a face (face 1)'] } : { ok: true, failures: [] }; }, async close() {} };
    const deps = { ...fakes(calls), browser, compositor };
    const r = await runBatch({ brandDir: dir, brief: { ...BRIEF, max_calls: 4, attempts: 2 }, deps, log: (m) => logs.push(m) });
    // On the feed shape a good photo that misses its own layout is not made again (2026-11-17: the words keep off the model, and
    // that rule must never cost an image call): it is kept for a place that fits.
    assert.equal(calls.length, 2, "g01 once — no retry for its layout — and g02 once");
    assert.ok(logs.some((l) => /g01: g01\.png passes the picture checks; its own layout did not work out .* kept for the layouts it fits/.test(l)), logs.join(" | "));
    const g01 = r.batch.photos.find((p) => p.id === "g01");
    assert.ok(g01, "g01 is in the batch");
    assert.equal(g01.primary, null, "with no primary look");
    assert.match(g01.notes.join(), /not used in its own layout: finished ad: "duration" covers a face/);
    assert.ok(r.batch.ads.some((a) => a.photos.includes("g01")), "and it appears in ads, in layouts it fits");
    assert.ok(r.batch.photos.find((p) => p.id === "g02").primary, "the other photo keeps its primary");
    const pics = JSON.parse(readFileSync(join(r.out, "pictures.json"), "utf-8"));
    assert.equal(pics.g01.status, "passed");
    assert.match(pics.g01.own_layout_failed.join(), /covers a face/);
    // A re-run under newer checks re-checks it for free and keeps it the same way (the free re-check's own salvage).
    delete pics.g01.checks; writeFileSync(join(r.out, "pictures.json"), JSON.stringify(pics));
    const logs2 = [];
    const r2 = await runBatch({ brandDir: dir, brief: { ...BRIEF, max_calls: 4, attempts: 2 }, deps, log: (m) => logs2.push(m) });
    assert.equal(calls.length, 2, "no new call");
    assert.ok(logs2.some((l) => /g01: g01(-a2)?\.png passes the picture checks; its own layout did not work out — kept for the layouts it fits/.test(l)), logs2.join(" | "));
    assert.equal(r2.batch.photos.find((p) => p.id === "g01").primary, null);
    assert.equal(JSON.parse(readFileSync(join(r.out, "pictures.json"), "utf-8")).g01.checks, CHECKS_VERSION);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B7c a real photo that is not clean stops the batch before any spend", async () => {
  const dir = brandSetup();
  try {
    await realPhotos(dir);
    const calls = [];
    const deps = { ...fakes(calls), browser, checkPhoto: async () => ({ text: [{ kind: "neon", what: "mood" }], never: [], people_count: 0 }) };
    await assert.rejects(runBatch({ brandDir: dir, brief: BRIEF, deps, log: () => {} }), /real photo real\/r1\.png is not clean/);
    assert.equal(calls.length, 0);
    await assert.rejects(runBatch({ brandDir: dir, brief: { ...BRIEF, offer: "" }, deps, log: () => {} }), /offer is required/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B7f a real photo's small marks are notes and the owner's kept photo is used on their word: neither stops a batch; a photo changed since it was kept is checked again", async () => {
  const wall = { kind: "wall lettering", what: "lettering on the wall", legible: true, box_2d: [150, 50, 400, 240] }, tiny = { kind: "signage", what: "restroom signage", legible: true, box_2d: [230, 278, 245, 290] };
  const run = async (answers, setup = () => {}) => {
    const dir = brandSetup(), logs = [], calls = [];
    try {
      await realPhotos(dir); setup(dir);
      const deps = { ...fakes(calls), browser, checkPhoto: async (p) => ({ text: answers[p.endsWith("r1.png") ? 0 : 1], never: [], people_count: 0 }) };
      let error = null;
      try { await runBatch({ brandDir: dir, brief: BRIEF, deps, log: (l) => logs.push(l) }); } catch (e) { error = e.message; }
      return { error, logs, calls };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  const keep = (name, sha) => (dir) => { const f = join(dir, "brand-assets", "real", name); writeFileSync(join(dir, "brand-assets", "real", "owner-kept.json"), JSON.stringify({ [name]: { sha256: sha || createHash("sha256").update(readFileSync(f)).digest("hex"), kept_on: "2026-10-02" } })); };
  // r1 carries only a small mark: it passes with a note, and the batch stops at r2's wall lettering instead.
  let r = await run([[tiny], [wall]]);
  assert.match(r.error, /real photo real\/r2\.png is not clean: wall lettering/); assert.equal(r.calls.length, 0);
  assert.ok(r.logs.some((l) => /real photo real\/r1\.png: 1 small mark\(s\) left in it, noted: signage "restroom signage"/.test(l)), r.logs.join(" | "));
  // r1 carries wall lettering but the owner kept it anyway: used as it is.
  r = await run([[wall], [wall]], keep("r1.png"));
  assert.match(r.error, /real photo real\/r2\.png is not clean/);
  assert.ok(r.logs.some((l) => /real photo real\/r1\.png: kept by the owner on 2026-10-02; used as it is/.test(l)));
  // The record names other contents: the photo is judged like any other.
  r = await run([[wall], []], keep("r1.png", "0".repeat(64)));
  assert.match(r.error, /real photo real\/r1\.png is not clean/);
});

test("B7g a run saves what it has spent and what it has finished as it goes, so one stopped part-way keeps both: at the second photo's call the first photo is already on record and both calls are counted", async () => {
  const dir = brandSetup();
  try {
    await realPhotos(dir);
    const calls = [], seen = [], base = fakes(calls), out = join(dir, "outputs", BRIEF.batch_id);
    const generate = async (...a) => {
      const read = (f) => { try { return JSON.parse(readFileSync(join(out, f), "utf-8")); } catch { return null; } };
      seen.push({ spend: read("spend.json"), pictures: read("pictures.json"), pid: read("progress.json")?.pid });
      return base.generate(...a);
    };
    await runBatch({ brandDir: dir, brief: BRIEF, deps: { ...base, generate, browser }, log: () => {} });
    assert.equal(seen.length, 2);
    assert.deepEqual(seen[0].spend, { image_calls: 1, max_calls: 4 }, "the call about to be made is already counted");
    assert.equal(seen[0].pictures, null);
    assert.deepEqual(seen[1].spend, { image_calls: 2, max_calls: 4 });
    assert.deepEqual(Object.entries(seen[1].pictures).map(([id, x]) => [id, x.status]), [["g01", "passed"]], "the finished photo is on record before the next call");
    assert.equal(seen[0].pid, process.pid, "the progress file names the process making the batch");
    assert.deepEqual(JSON.parse(readFileSync(join(out, "spend.json"), "utf-8")), { image_calls: 2, max_calls: 4 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── B9 per-photo crop ─────────────────────────────────────────────────────

test("B9 a collage or panels ad crops each photo where its own check said", async () => {
  // Wide photos, red on the left half and blue on the right: the crop decides which shows.
  const wide = svg(2000, 1000, `<rect width="1000" height="1000" fill="#c62828"/><rect x="1000" width="1000" height="1000" fill="#1e3a8a"/>`);
  const text = { location: "BISHAN", audience: "MEN", offer: "12 Week Total Body Reset" };
  const tileColour = async (focus) => {
    const r = await renderComposite(browser, { images: [wide, wide], ...text, treatment: "t8-panels-band", style: "s1-heavy-sans", palette: "white-on-dark", focus });
    assert.ok(r.ok, r.failures?.join("; "));
    const P = decodePNG(r.png);
    return r.report.background.panels.map((pn) => { const i = (Math.round(pn.cy) * P.w + Math.round(pn.cx - pn.r * 0.6)) * P.ch; return P.px[i] > P.px[i + 2] ? "red" : "blue"; });
  };
  assert.deepEqual(await tileColour([[0, 0.5], [1, 0.5]]), ["red", "blue"], "each panel uses its own photo's crop");
  assert.deepEqual(await tileColour([[1, 0.5], [0, 0.5]]), ["blue", "red"]);
  assert.deepEqual(adFolders([{ id: "c01", treatment: "t1-bottom-stack", palette: "red-white" }, { id: "c02", failed: ["x"] }, { id: "c03", treatment: "t7-collage", palette: "cyan-pink" }], ["BISHAN", "ANG MO KIO"]).map((a) => a.folder),
    ["101-c01-bishan-t1-red-white", "102-c01-ang-mo-kio-t1-red-white", "103-c03-bishan-t7-cyan-pink", "104-c03-ang-mo-kio-t7-cyan-pink"], "a look that failed to verify gets no folder");
  assert.equal(slug("ANG MO KIO"), "ang-mo-kio");
});

test("B7d the budget is for the batch, not each run; a photo rejected earlier gets a free second look when the checks change", async () => {
  const dir = brandSetup();
  try {
    await realPhotos(dir);
    const calls = [];
    let strict = true;
    // First run: the check rejects everything (as the mirror-reflection count did); 3 of 4 calls spent.
    const deps = { ...fakes(calls), browser };
    const good = deps.check;
    deps.check = async (...a) => (strict ? { ok: false, failures: ["3 people in the picture; the scene has 1"], faces: [], focus: [0.5, 0.5], placement: { people_box: null, people_count: 3 } } : good(...a));
    const brief = { ...BRIEF, generated: 2, max_calls: 3, attempts: 2 };
    const r1 = await runBatch({ brandDir: dir, brief, deps, log: () => {} });
    assert.equal(calls.length, 3, "three calls, the batch's whole budget");
    assert.equal(r1.batch.image_calls, 3);
    // A plain re-run: nothing left to spend, so no call — the budget does not reset.
    const logs = [];
    const r2 = await runBatch({ brandDir: dir, brief, deps, log: (m) => logs.push(m) });
    assert.equal(calls.length, 3, "no call beyond the batch's budget");
    assert.ok(logs.some((l) => /budget of 3 image calls is spent/.test(l)));
    assert.equal(r2.batch.image_calls, 3);
    // The check is fixed: the photos already on disk are looked at again, and used — no new image.
    strict = false;
    const logs3 = [];
    const r3 = await runBatch({ brandDir: dir, brief, deps, log: (m) => logs3.push(m) });
    assert.equal(calls.length, 3, "still no new call");
    assert.equal(r3.batch.photos.filter((p) => p.kind === "generated").length, 2, "both earlier photos now pass and are used");
    assert.ok(logs3.filter((l) => /g0\d(-a\d)?\.png on disk passes today's checks/.test(l)).length === 2);
    assert.equal(r3.batch.image_calls, 3);
    assert.equal(r3.batch.ads.length, 4 * 2 * 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Q5 photos passed before the quality check are re-checked for free before reuse; one that fails is replaced within the batch's budget, the other kept", async () => {
  const dir = brandSetup();
  try {
    await realPhotos(dir);
    const calls = [], out = join(dir, "outputs", "test-batch"), picsPath = join(out, "pictures.json");
    const deps = { ...fakes(calls), browser };
    const brief = { ...BRIEF, max_calls: 4, attempts: 1 };
    await runBatch({ brandDir: dir, brief, deps, log: () => {} });
    assert.equal(calls.length, 2);
    const pics = JSON.parse(readFileSync(picsPath, "utf-8"));
    assert.ok(Object.values(pics).every((p) => p.checks === CHECKS_VERSION), "a photo passed today carries today's checks");
    // As the 48-ad batch: its photos passed before the quality check existed.
    for (const p of Object.values(pics)) delete p.checks;
    writeFileSync(picsPath, JSON.stringify(pics));
    const [bad, good] = Object.keys(pics).sort(), badFile = pics[bad].file, goodFile = pics[good].file;

    // A free re-render keeps them — re-checking is a run's job — and says so.
    const logsR = [];
    const rr = await runBatch({ brandDir: dir, brief, renderOnly: true, deps, log: (m) => logsR.push(m) });
    assert.equal(calls.length, 2);
    assert.equal(rr.batch.photos.filter((p) => p.kind === "generated").length, 2);
    assert.ok(logsR.some((l) => /passed before today's checks — a full run re-checks them/.test(l)));

    // A run: today's check finds the first photo fake.
    const checked = [], pass = deps.check;
    deps.check = async (file, opts) => {
      checked.push(file);
      return file === badFile ? { ok: false, failures: ["looks fake (equipment): a cable row with no machine"], faces: [], focus: [0.5, 0.5], placement: { people_box: null, people_count: 1 } } : pass(file, opts);
    };
    const logs = [];
    const r = await runBatch({ brandDir: dir, brief, deps, log: (m) => logs.push(m) });
    assert.ok(checked.includes(goodFile) && checked.includes(badFile), "both old photos were looked at again");
    assert.equal(calls.length, 3, "one new image — only for the photo that failed");
    assert.equal(r.batch.image_calls, 3, "counted against the batch's budget");
    assert.ok(logs.some((l) => l.includes(`${bad}.png fails today's checks: looks fake (equipment)`)));
    const after = JSON.parse(readFileSync(picsPath, "utf-8"));
    assert.equal(after[good].file, goodFile, "a photo that still passes is kept");
    assert.notEqual(after[bad].file, badFile, "the fake one is replaced");
    assert.ok(existsSync(badFile), "and kept on disk, never overwritten");
    assert.ok(Object.values(after).every((p) => p.checks === CHECKS_VERSION));
    assert.equal(r.batch.ads.length, 4 * 2 * 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Q7 the owner's rulings win: a photo ruled fail is never used, whatever the checks say; one ruled pass skips the quality check; the agent's labels change nothing", async () => {
  // The wrapper on its own.
  const seen = [];
  const base = async (file, opts) => { seen.push(opts); return { ok: true, failures: [], faces: [], focus: [0.5, 0.5], placement: {} }; };
  const check = withRulings(base, { [join("/x", "bad.png")]: { expect: "fail", why: "bar over the face" }, [join("/x", "good.png")]: { expect: "pass", why: "" } });
  const bad = await check(join("/x", "bad.png"), { treatment: "t1-bottom-stack" });
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.failures, ["ruled out by the owner: bar over the face"]);
  assert.equal(seen.length, 0, "no check is spent on a photo the owner has ruled out");
  await check(join("/x", "good.png"), { treatment: "t1-bottom-stack" });
  assert.equal(seen[0].skipQuality, true);
  await check(join("/x", "other.png"), { treatment: "t1-bottom-stack" });
  assert.equal(seen[1].skipQuality, undefined, "no ruling, no change");

  const dir = brandSetup();
  try {
    await realPhotos(dir);
    const calls = [], out = join(dir, "outputs", "test-batch"), picsPath = join(out, "pictures.json");
    const deps = { ...fakes(calls), browser };
    const brief = { ...BRIEF, max_calls: 4, attempts: 1 };
    await runBatch({ brandDir: dir, brief, deps, log: () => {} });
    const pics = JSON.parse(readFileSync(picsPath, "utf-8"));
    const [a, b] = Object.keys(pics).sort();
    // The owner rules the first photo out; the agent's own label on the second is only a calibration label.
    writeFileSync(join(dir, "quality-calibration.json"), JSON.stringify({ photos: [
      { file: pics[a].file.replace(dir + "/", ""), by: "owner", expect: "fail", why: "sits on nothing" },
      { file: pics[b].file.replace(dir + "/", ""), by: "agent", expect: "fail", why: "the agent thought so" },
    ] }));
    assert.deepEqual(Object.values(loadRulings(dir)).map((r) => r.expect), ["fail"], "only the owner's rulings load");
    const logs = [];
    const r = await runBatch({ brandDir: dir, brief, deps, log: (m) => logs.push(m) });
    assert.equal(calls.length, 3, "one new image, for the ruled-out photo only");
    assert.ok(logs.some((l) => l.includes(`${a}.png fails today's checks: ruled out by the owner: sits on nothing`)));
    const after = JSON.parse(readFileSync(picsPath, "utf-8"));
    assert.notEqual(after[a].file, pics[a].file, "the ruled-out photo is replaced");
    assert.equal(after[b].file, pics[b].file, "the agent's label changed nothing");
    assert.equal(r.batch.photos.filter((p) => p.kind === "generated").length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Q6 scene wording that asks a class to move as one is warned about; a candid scene, or one person, is not", () => {
  const group = (scene) => sceneWarnings({ scene, people: 3, setting: "group", pose: "upright" });
  assert.match(group("Three men swinging kettlebells side by side, in time with each other.").join(), /"side by side" asks the people to move as one/);
  assert.equal(group("Four men in planks, each holding a forearm plank.").length, 1);
  assert.equal(group("Three men squatting in unison.").length, 1);
  assert.deepEqual(group("Three men squatting on the rubber floor, loosely spaced, one at the bottom of his squat, one rising, one grinning at the man beside him."), []);
  assert.deepEqual(sceneWarnings({ scene: "A man walking side by side with the wall.", people: 1, setting: "solo" }), [], "one person cannot move in unison with anyone");
});

test("B4b when a photo's other look took its last free layout and the words would cover a face, the ad moves to panels or a collage with the batch's next photos", async () => {
  const { renderPlan } = await import("./assign-variants.mjs");
  const face = svg(1024, 1024, `<rect width="100%" height="100%" fill="#2a1a1a"/><circle cx="230" cy="512" r="60" fill="#c9a27e"/>`);
  const room = svg(1024, 1024, `<rect width="100%" height="100%" fill="#8e1b1b"/><rect y="600" width="1024" height="424" fill="#222"/>`);
  const all = Object.keys(CAT.treatments.treatments);
  const plan = {
    ratio: "1x1",
    // As in the 48-ad batch: this photo can carry T3, T4, T7 and T8 only.
    allowed: { p1: ["t3-right-column", "t4-centred-stack", "t7-collage", "t8-panels-band"], p2: all, p3: all, p4: all },
    pools: { layouts: all, styles: Object.keys(CAT.styles.styles), palettes: Object.keys(CAT.palettes.palettes) },
    candidates: [
      { id: "c01", visual: "p1", images: ["p1"], treatment: "t4-centred-stack", style: "s1-heavy-sans", palette: "white-on-dark" },
      { id: "c02", visual: "p1", images: ["p1"], treatment: "t3-right-column", style: "s3-condensed", palette: "cyan-pink" },
      { id: "c03", visual: "p2", images: ["p2"], treatment: "t1-bottom-stack", style: "s4-wide-tracked", palette: "blue-white" },
      { id: "c04", visual: "p3", images: ["p3"], treatment: "t2-top-bottom-split", style: "s5-italic-heavy", palette: "green-white" },
      { id: "c05", visual: "p4", images: ["p4"], treatment: "t5-offer-band", style: "s6-serif-display", palette: "purple-white" },
    ],
  };
  const results = await renderPlan(browser, plan, { text: { location: "BISHAN", audience: "MEN", offer: "12 Week Total Body Reset" }, imageFor: (id) => (id === "p1" ? face : room), facesFor: (id) => (id === "p1" ? [[440, 170, 560, 290]] : []) });
  const r = results.find((x) => x.id === "c01");
  assert.ok(!r.failed, `c01 found a layout: ${r.failed}`);
  assert.ok(["t7-collage", "t8-panels-band"].includes(r.treatment), `moved to a multi-photo layout, got ${r.treatment}`);
  assert.equal(r.images[0], "p1", "its own photo leads");
  assert.deepEqual(r.images.slice(1), ["p2", "p3", "p4"].slice(0, r.images.length - 1), "then the batch's next photos, in order");
  assert.match(r.replaced.reason, /covers a face/);
  assert.equal(results.find((x) => x.id === "c02").treatment, "t3-right-column", "the other look is untouched");
});

// ── B10 a directed batch ──────────────────────────────────────────────────

test("B10 a directed batch drafts its own scenes in the dry run, is refused until they are confirmed, and confirming approves them into the library", async () => {
  const dir = brandSetup();
  try {
    await realPhotos(dir);
    const drafted = [];
    // The drafter, faked: writes `count` drafts for the batch into the library, as the real one does.
    const draft = async ({ audience, count, direction, source, scenesPath }) => {
      drafted.push({ audience, count, direction, source });
      const lib = JSON.parse(readFileSync(scenesPath, "utf-8"));
      const made = Array.from({ length: count }, (_, i) => ({ id: `w-dir-${drafted.length}-${i + 1}`, audience, pose: "compact", people: 1, exercise: "step-up", age: "older", setting: "solo", equipment: "dumbbells", muscles: "legs", scene: `A woman in her fifties stepping onto a box with dumbbells at her sides (${drafted.length}-${i + 1}).`, draft: true, source, added: "2026-09-13", direction }));
      lib.scenes.push(...made); writeFileSync(scenesPath, JSON.stringify(lib, null, 2));
      return { drafts: made, dropped: [], text_calls: 1, vision_calls: 0 };
    };
    const brief = { ...BRIEF, batch_id: "directed", audience: "LADIES WANTED", generated: 2, real: [], max_calls: 2, direction: { words: "older women stepping onto boxes" } };
    const calls = [], logs = [];
    const deps = { ...fakes(calls), browser, draft };
    const lib = () => JSON.parse(readFileSync(join(dir, "scenes.json"), "utf-8")).scenes;
    // 1 the dry run drafts the batch's scenes and plans with them — and only them, not the library at large.
    const d1 = await runBatch({ brandDir: dir, brief, deps, dryRun: true, log: (m) => logs.push(m) });
    assert.equal(drafted.length, 1);
    assert.deepEqual([drafted[0].audience, drafted[0].count, drafted[0].source, drafted[0].direction], ["women", 2, "batch:directed", brief.direction]);
    assert.deepEqual(d1.plan.visuals.map((v) => v.scene_id).sort(), ["w-dir-1-1", "w-dir-1-2"]);
    assert.ok(!d1.plan.visuals.some((v) => SCENES.some((s) => s.id === v.scene_id)), "the library's own women's scenes are not used");
    assert.ok(logs.some((m) => /2 scene\(s\) drafted for this batch/.test(m)), logs.join("\n"));
    assert.equal(lib().filter((s) => s.source === "batch:directed" && s.draft === true).length, 2, "written as drafts");
    // 2 a real run before confirmation is refused — no image call.
    await assert.rejects(runBatch({ brandDir: dir, brief, deps, log: () => {} }), /2 drafted scene\(s\) await confirmation: w-dir-1-1, w-dir-1-2/);
    assert.equal(calls.length, 0);
    // 3 another dry run drafts nothing more.
    await runBatch({ brandDir: dir, brief, deps, dryRun: true, log: () => {} });
    // A spread saved with a directed brief (the Spread switch before 2026-09-28) asks its drafts for what they cannot show: ignored, and said.
    const spreadLogs = [];
    const withSpread = await runBatch({ brandDir: dir, brief: { ...brief, must_show: { exercise: ["deadlift"], setting: ["group"], equipment: ["barbell"] } }, deps, dryRun: true, log: (m) => spreadLogs.push(m) });
    assert.equal(withSpread.plan.visuals.length, 2);
    assert.ok(spreadLogs.some((m) => /must_show is ignored for a directed batch/.test(m)), spreadLogs.join("\n"));
    assert.equal(drafted.length, 1);
    // 4 rejecting one (with a reason) makes the next dry run draft one replacement.
    rejectScene(join(dir, "scenes.json"), "w-dir-1-2", "not the box we have", { date: "2026-09-13" });
    const d2 = await runBatch({ brandDir: dir, brief, deps, dryRun: true, log: () => {} });
    assert.equal(drafted.length, 2); assert.equal(drafted[1].count, 1);
    assert.deepEqual(d2.plan.visuals.map((v) => v.scene_id).sort(), ["w-dir-1-1", "w-dir-2-1"]);
    assert.ok(lib().some((s) => s.id === "w-dir-1-2" && s.status === "retired" && s.reason === "not the box we have"), "the rejected one is kept, retired");
    // 5 confirming approves the drafts into the library and runs the batch.
    const r = await runBatch({ brandDir: dir, brief, deps, approveScenes: true, log: (m) => logs.push(m) });
    assert.equal(r.calls, 2);
    assert.ok(logs.some((m) => /2 scene\(s\) confirmed for this batch: w-dir-1-1, w-dir-2-1/.test(m)), logs.join("\n"));
    const mine = lib().filter((s) => s.source === "batch:directed" && s.status !== "retired");
    assert.equal(mine.length, 2);
    assert.ok(mine.every((s) => s.draft === undefined && s.approved_on && s.approved_via === "directed"), JSON.stringify(mine));
    assert.equal(r.batch.ads.length, 2 * 2 * 2);
    assert.deepEqual(r.batch.photos.map((p) => p.scene_id).sort(), ["w-dir-1-1", "w-dir-2-1"]);
    // 6 a further run drafts nothing and spends nothing; the scenes now live in the library for any women's batch.
    const r2 = await runBatch({ brandDir: dir, brief, deps, log: () => {} });
    assert.equal(drafted.length, 2); assert.equal(r2.calls, 0);
    assert.ok(loadScenes(join(dir, "scenes.json")).some((s) => s.id === "w-dir-2-1"));
    // A directed brief with nothing to generate, or beside the brief's own scenes, is refused up front.
    await assert.rejects(runBatch({ brandDir: dir, brief: { ...brief, generated: 0, real: ["real/r1.png"] }, deps, dryRun: true, log: () => {} }), /direction needs generated photos/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B11 progress.json tells the panel what a run is doing, photo by photo: queued, generating, checking, retrying, passed; the stages; a failed run says why", async () => {
  const dir = brandSetup();
  try {
    await realPhotos(dir);
    const calls = [], out = join(dir, "outputs", "test-batch");
    const read = () => JSON.parse(readFileSync(join(out, "progress.json"), "utf-8"));
    const seen = [];
    const f = fakes(calls);
    const deps = {
      ...f, browser,
      // What the panel would read at each moment: while the model is working, and while the checks are.
      generate: async (...a) => { const p = read(); seen.push(["generate", Object.fromEntries(Object.entries(p.photos).map(([id, x]) => [id, x.state])), p.calls, p.stage]); return f.generate(...a); },
      check: async (file, opts) => {
        const p = read(), id = file.match(/(g\d\d)(-a\d)?\.png$/)[1];
        seen.push(["check", id, p.photos[id].state, p.photos[id].attempt, p.photos[id].file]);
        // g01's first photo shows lettering; its second is fine.
        if (/g01\.png$/.test(file)) return { ok: false, failures: ['stray text in the picture: sign "X"'], faces: [], focus: [0.5, 0.5], placement: { people_box: null, people_count: 1 } };
        return f.check(file, opts);
      },
    };
    const r = await runBatch({ brandDir: dir, brief: BRIEF, deps, log: () => {} });
    // Before the first call: both photos queued; the model is at work on g01, the stage is photos.
    assert.deepEqual(seen[0], ["generate", { g01: "generating", g02: "queued" }, 1, "photos"]);
    assert.deepEqual(seen[1], ["check", "g01", "checking", 1, "visuals/g01.png"], "the photo on disk is being checked; its file is relative to the batch folder");
    assert.deepEqual(seen[2][1], { g01: "generating", g02: "queued" }, "g01 is tried again");
    const retried = seen.find((s) => s[0] === "check" && s[1] === "g01" && s[3] === 2);
    assert.ok(retried, "the second attempt is checked as attempt 2");
    const p = read();
    assert.equal(p.stage, "done");
    assert.equal(p.ads, r.batch.ads.length);
    assert.equal(p.calls, 3);
    assert.equal(p.max_calls, BRIEF.max_calls);
    assert.equal(p.real, 2);
    assert.deepEqual({ state: p.photos.g01.state, attempt: p.photos.g01.attempt, file: p.photos.g01.file }, { state: "passed", attempt: 2, file: "visuals/g01-a2.png" });
    assert.deepEqual(p.photos.g01.notes, ["2 people in the picture; the scene has 1"], "the checks' notes ride along");
    assert.equal(p.photos.g02.state, "passed");
    assert.ok(p.photos.g01.scene && p.photos.g01.treatment && p.photos.g01.scene_id, "each photo says what it is for");
    assert.ok(!existsSync(join(out, "progress.json.tmp")), "replaced whole, never left half-written");
    // A second run reuses both photos: they show as passed from the start, with no call.
    await runBatch({ brandDir: dir, brief: BRIEF, deps: { ...f, browser }, log: () => {} });
    const p2 = read();
    assert.equal(p2.calls, 0);
    assert.equal(p2.spent_before, 3);
    assert.ok(p2.photos.g01.reused && p2.photos.g01.state === "passed");
    // A run that stops says where and why.
    rmSync(join(out, "photos.json")); // the real photos are looked at again (the cache is by file contents)
    const dirty = { ...f, browser, checkPhoto: async () => ({ text: [{ kind: "sign", what: "OPEN" }], never: [], people_count: 0 }) };
    await assert.rejects(runBatch({ brandDir: dir, brief: BRIEF, deps: dirty, log: () => {} }), /not clean/);
    const p3 = read();
    assert.equal(p3.stage, "failed");
    assert.match(p3.error, /real photo real\/r1\.png is not clean/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B12 a gym's brand palettes: with palettes \"brand\" every ad uses one of them and verifies; with \"both\" they join the reference pairings in the spread; with \"reference\" none appear; a re-render keeps them", async () => {
  const dir = brandSetup();
  try {
    await realPhotos(dir);
    const pf = join(dir, "gym-profile.json"), base = JSON.parse(readFileSync(pf, "utf-8"));
    const colours = { primary: { hex: "#0A0A0A" }, secondary: { hex: "#FA1414" }, accent: { hex: "#FFFFFF" } };
    const setMode = (palettes, creative = undefined) => writeFileSync(pf, JSON.stringify({ ...base, brand_lock: { ...base.brand_lock, colors: colours }, creative_defaults: { palettes }, ...(creative ? { creative } : {}) }));
    const brief = { ...BRIEF, batch_id: "palettes", generated: 0, real: ["real/r1.png", "real/r2.png"], looks_per_photo: 3, max_calls: 0 };
    const deps = { ...fakes([]), browser };
    const isBrand = (id) => /^brand(-light|-bold)?$/.test(id);
    // Brand only: 2 photos × 3 looks × 2 locations, every look on a brand palette, every ad verified.
    setMode("brand");
    let r = await runBatch({ brandDir: dir, brief, deps, log: () => {} });
    assert.equal(r.batch.failed.length, 0, JSON.stringify(r.batch.failed));
    assert.equal(r.batch.ads.length, 12);
    assert.ok(r.batch.ads.every((a) => isBrand(a.palette)), r.batch.ads.map((a) => a.palette).join(" "));
    assert.deepEqual([...new Set(r.batch.ads.map((a) => a.palette))].sort(), ["brand", "brand-bold", "brand-light"], "each brand palette is used");
    for (const c of r.results) for (const x of c.renders) assert.ok(x.r.ok, `${c.id}: ${x.r.failures}`);
    for (const ad of r.batch.ads) assert.match(ad.folder, /-brand(-light|-bold)?$/);
    // A free re-render of the same batch keeps the brand palettes (the catalogue is rebuilt from the profile).
    const again = await runBatch({ brandDir: dir, brief: { ...brief, offer: "6 Week Strength Kickstart" }, renderOnly: true, deps, log: () => {} });
    assert.deepEqual(again.batch.ads.map((a) => a.palette), r.batch.ads.map((a) => a.palette));
    assert.ok(again.batch.ads.every((a) => a.words.offer === "6 Week Strength Kickstart"));
    // Both: with six reference pairings switched off, 8 ads over 7 palettes use the brand ones too.
    setMode("both", { exclude_palettes: ["cyan-pink", "red-white", "blue-white", "purple-white", "pink-white", "green-white"] });
    r = await runBatch({ brandDir: dir, brief: { ...brief, batch_id: "palettes-both", looks_per_photo: 4 }, deps, log: () => {} });
    assert.equal(r.batch.failed.length, 0, JSON.stringify(r.batch.failed));
    const used = new Set(r.batch.ads.map((a) => a.palette));
    assert.ok([...used].some(isBrand), `a brand palette is in the spread: ${[...used].join(" ")}`);
    assert.ok([...used].some((id) => !isBrand(id)), `and a reference pairing: ${[...used].join(" ")}`);
    // Reference: none of them, whatever colours the profile has.
    setMode("reference");
    r = await runBatch({ brandDir: dir, brief: { ...brief, batch_id: "palettes-ref" }, deps, log: () => {} });
    assert.ok(r.batch.ads.every((a) => !isBrand(a.palette)));
    // A brand mode with no colours stops the batch before anything is made.
    writeFileSync(pf, JSON.stringify({ ...base, creative_defaults: { palettes: "brand" } }));
    await assert.rejects(runBatch({ brandDir: dir, brief: { ...brief, batch_id: "palettes-none" }, deps, log: () => {} }), /no brand colours/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B11 a formula batch at 4:5 (2026-11-10); every new batch is 4:5 and a square batch from before keeps its shape: the brief's look and feed shape pick the catalogue and the canvas — photos asked for at 4:5, every ad a formula layout, style and pairing, rendered 1080 × 1350 into a 4x5 folder, with the look and ratio on batch.json; the gym's Ad defaults stand in when the brief names neither; a look that is not a family is refused", async () => {
  const dir = brandSetup();
  try {
    const calls = [], logs = [];
    // The figure's face sits a third of the way down, clear of the callout strip; its body runs to the foot of the frame.
    const check = async () => ({ ok: true, failures: [], notes: [], stray_text: [], excluded: [], dismissed: [], faces: [[280, 430, 400, 570]], focus: [0.5, 0.5], placement: { people_box: [240, 300, 980, 700], people_count: 1 } });
    const deps = { ...fakes(calls), check, browser };
    const brief = { ...BRIEF, batch_id: "formula-batch", real: [], generated: 3, max_calls: 4, locations: ["JURONG WEST"], look: "formula", ratio: "4x5" };
    assert.deepEqual(validateBrief({ ...brief, look: "loud" }).filter((e) => /look/.test(e)), ['look "loud" is not one of reference, formula']);
    await assert.rejects(runBatch({ brandDir: dir, brief: { ...brief, look: "loud" }, deps, log: () => {} }), /look "loud" is not one of reference, formula/);
    const r = await runBatch({ brandDir: dir, brief, deps, log: (m) => logs.push(m) });
    assert.deepEqual([...new Set(calls)], ["4:5"], "every photo is asked for at the feed shape");
    assert.deepEqual([r.batch.ratio, r.batch.look, r.batch.ads.length, r.batch.failed.length], ["4x5", "formula", 3 * 2, 0], logs.join(" | "));
    // (Since 2026-11-24 a new formula batch uses the layouts whose words keep off the model, f4–f7; these photos fill the middle of the frame, so each takes the two strip looks.)
    assert.ok(r.batch.ads.every((a) => /^f[45]-strip-/.test(a.treatment) && /^fs[123]-/.test(a.style) && /^f-/.test(a.palette) && a.ratio === "4x5" && /\/4x5\/c\d\d-jurong-west_4x5_v1\.png$/.test(a.file)), JSON.stringify(r.batch.ads.map((a) => [a.treatment, a.style, a.palette, a.file])));
    const png = readFileSync(join(r.out, r.batch.ads[0].file));
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1080, 1350]);
    assert.ok(r.batch.photos.every((p) => (p.primary === null || /^f[4567]-/.test(p.primary)) && Object.keys(p.fit).every((k) => /^f[1-7]-/.test(k))), "each photo is made for a layout of the new set, and fitted against the family's own layouts only");
    assert.ok(r.batch.ads.every((a) => a.body_cover === 0), "no word on the model: " + JSON.stringify(r.batch.ads.map((a) => a.body_cover)));
    // A batch made with the family's first three layouts keeps exactly that set on any later run (the owner: the existing look stays).
    const oldOut = join(dir, "outputs", "formula-old"); mkdirSync(oldOut, { recursive: true });
    writeFileSync(join(oldOut, "visuals.json"), JSON.stringify({ visuals: [{ id: "g01", treatment: "f1-callout-left" }] })); writeFileSync(join(oldOut, "progress.json"), JSON.stringify({ stage: "stopped", ratio: "4x5" }));
    assert.deepEqual(madeLayouts(oldOut), ["f1-callout-left"]);
    const ro = await runBatch({ brandDir: dir, brief: { ...brief, batch_id: "formula-old" }, deps, log: () => {} });
    assert.deepEqual([ro.batch.ads.length, ro.batch.ads.every((a) => /^f[123]-/.test(a.treatment)), ro.batch.photos.every((p) => /^f[123]-/.test(p.primary))], [6, true, true], JSON.stringify(ro.batch.ads.map((a) => a.treatment)));
    const ro2 = await runBatch({ brandDir: dir, brief: { ...brief, batch_id: "formula-old", offer: "8 Week Body Reset" }, renderOnly: true, deps, log: () => {} });
    assert.deepEqual(ro2.batch.ads.map((a) => [a.folder, a.treatment, a.style, a.palette]), ro.batch.ads.map((a) => [a.folder, a.treatment, a.style, a.palette]), "new words on it: the same looks");
    assert.ok(new Set(r.batch.ads.filter((a) => a.photos[0] === "g01").map((a) => a.treatment)).size === 2, "two looks of a photo never share a layout");
    // The gym's Ad defaults stand in for a brief that names neither.
    const pf = join(dir, "gym-profile.json"), profile = JSON.parse(readFileSync(pf, "utf-8"));
    writeFileSync(pf, JSON.stringify({ ...profile, creative_defaults: { look: "formula", ratio: "4x5" } }));
    const { look, ratio, ...plain } = brief;
    const r2 = await runBatch({ brandDir: dir, brief: { ...plain, batch_id: "formula-default" }, deps, log: () => {} });
    assert.deepEqual([r2.batch.ratio, r2.batch.look, r2.batch.ads.every((a) => /^f[4567]-/.test(a.treatment))], ["4x5", "formula", true]);
    // A brief may still ask for the reference set — at 4:5 like every feed ad (the owner's rule, 2026-11-10: 4:5 and 9:16 only).
    const r3 = await runBatch({ brandDir: dir, brief: { ...plain, batch_id: "reference-again", look: "reference" }, deps, log: () => {} });
    assert.deepEqual([r3.batch.ratio, r3.batch.look, r3.batch.ads.every((a) => /^t\d-/.test(a.treatment) && /\/4x5\/c\d\d-jurong-west_4x5_v1\.png$/.test(a.file))], ["4x5", "reference", true]);
    // A batch made as a square before the rule keeps its shape: its words changed, or run again, it is a square still —
    // whatever the brief says now. (Made here the way those batches are on disk: a square batch.json.)
    const sq = { ...plain, batch_id: "old-square", look: "reference" };
    const r4 = await runBatch({ brandDir: dir, brief: { ...sq, ratio: "1x1" }, deps, log: () => {} });
    assert.equal(r4.batch.ratio, "1x1");
    const before = calls.length, said = [];
    const r5 = await runBatch({ brandDir: dir, brief: { ...sq, offer: "8 Week Body Reset" }, renderOnly: true, deps, log: (l) => said.push(l) });
    assert.deepEqual([r5.batch.ratio, calls.length - before, r5.batch.ads.every((a) => /\/1x1\/.*_1x1_v1\.png$/.test(a.file))], ["1x1", 0, true], "no shape on the brief: the batch's own");
    const r6 = await runBatch({ brandDir: dir, brief: { ...sq, ratio: "4x5" }, renderOnly: true, deps, log: (l) => said.push(l) });
    assert.equal(r6.batch.ratio, "1x1");
    assert.ok(said.some((l) => /this batch was made at 1:1 and keeps that shape \(the brief asked for 4:5\)/.test(l)), said.join(" | "));
    // madeShape: nothing made → none; a finished batch says it (one from before shapes were recorded is a square); a
    // run under way says it in progress.json; photos or spend with no shape on record are a square's.
    const shapes = join(dir, "shapes"); mkdirSync(shapes, { recursive: true });
    assert.equal(madeShape(shapes), null);
    writeFileSync(join(shapes, "progress.json"), JSON.stringify({ stage: "photos" })); assert.equal(madeShape(shapes), null, "an old progress file alone says nothing");
    writeFileSync(join(shapes, "spend.json"), "{}"); assert.equal(madeShape(shapes), "1x1");
    writeFileSync(join(shapes, "progress.json"), JSON.stringify({ stage: "photos", ratio: "4x5" })); assert.equal(madeShape(shapes), "4x5");
    writeFileSync(join(shapes, "batch.json"), JSON.stringify({ ads: [] })); assert.equal(madeShape(shapes), "1x1");
    assert.deepEqual([madeShape(join(dir, "outputs", "formula-batch")), madeShape(join(dir, "outputs", "old-square"))], ["4x5", "1x1"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B13 a batch is made in one format (Phase 3, 2026-11-10): a studio-portrait batch draws only from the approved portrait scenes, asks for portraits, attaches the room reference only where the gym is the backdrop, ignores a Spread wish, and says its format on the batch, its photos and its ads; a batch with no format is a workout batch and never takes a portrait scene; the gym's Ad default stands in; a format with no approved scenes is refused in words", async () => {
  const dir = brandSetup();
  try {
    await realPhotos(dir);
    const P = (id, over = {}) => ({ id, audience: "men", format: "studio-portrait", pose: "upright", people: 1, age: "prime", backdrop: "seamless-colour", stance: "easy-posed", expression: "smile", eye_contact: true, scene: `A man in his early thirties in a white t-shirt standing relaxed with his arms crossed and an easy smile, looking into the camera, against a seamless deep teal studio backdrop (${id}).`, ...over });
    const libPath = join(dir, "scenes.json"), workout = JSON.parse(readFileSync(libPath, "utf-8")).scenes;
    const portraits = [P("m-p-teal"), P("m-p-wall", { backdrop: "dark-wall", stance: "holding-equipment", eye_contact: false, scene: "A man in his late twenties in a black t-shirt holding a kettlebell by the horn at his side, grinning past the camera, against a plain dark charcoal wall (m-p-wall)." }), P("m-p-gym", { backdrop: "gym-floor", pose: "compact", scene: "A man in his forties sitting on the end of a flat bench with his forearms on his knees and a towel over one shoulder, a relaxed grin at the camera, the gym softened to a blur behind him (m-p-gym)." })];
    writeFileSync(libPath, JSON.stringify({ approved: true, scenes: [...workout, ...portraits, P("m-p-draft", { draft: true })] }));
    const gen = [], logs = [], f = fakes([]);
    const check = async () => ({ ok: true, failures: [], notes: [], stray_text: [], excluded: [], dismissed: [], faces: [[280, 430, 400, 570]], focus: [0.5, 0.5], placement: { people_box: [240, 300, 980, 700], people_count: 1 } });
    const deps = { ...f, generate: async (prompt, refs, opts) => { gen.push({ prompt, refs: refs.length }); return f.generate(prompt, refs, opts); }, check, browser };
    const brief = { ...BRIEF, batch_id: "portraits", real: [], generated: 3, max_calls: 4, locations: ["JURONG WEST"], look: "formula", format: "studio-portrait", reference: "real/r1.png", must_show: { exercise: ["squat"] } };
    assert.deepEqual(validateBrief({ ...brief, format: "poster" }).filter((e) => /format/.test(e)), ['format "poster" is not one of workout, studio-portrait']);
    const r = await runBatch({ brandDir: dir, brief, deps, log: (m) => logs.push(m) });
    assert.deepEqual([r.batch.format, r.batch.look, r.batch.ratio, r.batch.failed.length], ["studio-portrait", "formula", "4x5", 0], logs.join(" | "));
    assert.deepEqual(r.batch.photos.map((p) => p.scene_id).sort(), ["m-p-gym", "m-p-teal", "m-p-wall"], "the three approved portrait scenes: never the draft, never a workout scene");
    assert.ok(r.batch.photos.every((p) => p.format === "studio-portrait") && r.batch.ads.every((a) => a.format === "studio-portrait"));
    const planned = JSON.parse(readFileSync(join(r.out, "visuals.json"), "utf-8")).visuals;
    assert.deepEqual(planned.map((v) => [v.format, v.tags.backdrop, "exercise" in v.tags]).sort(), [["studio-portrait", "dark-wall", false], ["studio-portrait", "gym-floor", false], ["studio-portrait", "seamless-colour", false]], "one of each backdrop: a portrait batch spreads them by itself");
    assert.ok(logs.some((l) => /must_show is ignored for a studio-portrait batch/.test(l)), logs.join(" | "));
    assert.equal(gen.length, 3);
    for (const g of gen) {
      assert.match(g.prompt, /^A realistic editorial portrait photograph/);
      assert.ok(!/candid and mid-movement/.test(g.prompt));
      const gym = /the gym softened to a blur behind him/.test(g.prompt);
      assert.equal(g.refs, gym ? 1 : 0, "the room reference rides only on the photo that shows the room");
      assert.equal(/reference photo is the real gym/.test(g.prompt), gym);
    }
    // A workout batch: from the workout scenes only.
    gen.length = 0;
    const { format, must_show, ...plain } = brief;
    const w = await runBatch({ brandDir: dir, brief: { ...plain, format: "workout", batch_id: "workouts" }, deps, log: () => {} });
    assert.equal(w.batch.format, "workout");
    assert.ok(w.batch.photos.every((p) => p.format === "workout" && !/^m-p-/.test(p.scene_id)) && w.batch.ads.every((a) => a.format === "workout"));
    assert.ok(gen.every((g) => !/editorial portrait/.test(g.prompt) && g.refs === 1));
    // No kind on the brief and none on the gym (2026-12-02): half workout, half studio portraits, the odd photo a workout
    // photo — and a batch whose photos are planned already keeps the kinds it was planned with, whatever the default is now.
    const half = await runBatch({ brandDir: dir, brief: { ...plain, batch_id: "by-standing" }, deps, log: () => {} });
    const kinds = (b) => b.photos.filter((x) => x.format).reduce((m, x) => ({ ...m, [x.format]: (m[x.format] || 0) + 1 }), {});
    assert.equal(half.batch.format, "mixed");
    assert.ok(kinds(half.batch).workout >= kinds(half.batch)["studio-portrait"] && kinds(half.batch).workout - kinds(half.batch)["studio-portrait"] <= 1, JSON.stringify(kinds(half.batch)));
    const again = await runBatch({ brandDir: dir, brief: { ...plain, batch_id: "workouts" }, deps, log: () => {} });
    assert.equal(again.batch.format, "workout", "planned as workout photos: still workout photos on a run that names no kind");
    // The gym's Ad default stands in for a brief that names none.
    const pf = join(dir, "gym-profile.json"), profile = JSON.parse(readFileSync(pf, "utf-8"));
    writeFileSync(pf, JSON.stringify({ ...profile, creative_defaults: { ...(profile.creative_defaults || {}), format: "studio-portrait" } }));
    const d = await runBatch({ brandDir: dir, brief: { ...plain, batch_id: "by-default" }, deps, log: () => {} });
    assert.deepEqual([d.batch.format, d.batch.photos.every((p) => /^m-p-/.test(p.scene_id))], ["studio-portrait", true]);
    // A format with no approved scenes: refused, with the way out.
    writeFileSync(libPath, JSON.stringify({ approved: true, scenes: [...workout, P("m-p-draft", { draft: true })] }));
    await assert.rejects(runBatch({ brandDir: dir, brief: { ...brief, batch_id: "none-yet" }, deps, log: () => {} }), /no approved studio-portrait scenes yet: draft some on Draft Scenes \(Refresh scenes…, format: studio-portrait\) and approve them/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B14 the mix (Phase 4, 2026-11-10): a batch's photos are shared between the kinds — the brief's own counts, else the gym's default shares turned into photos — each kind drawing from its own approved scenes; the Spread's wish goes to the workout photos; the batch, its photos and its ads say the kinds; a kind in the mix with no approved scenes is refused", async () => {
  const dir = brandSetup();
  try {
    await realPhotos(dir);
    const P = (id, over = {}) => ({ id, audience: "men", format: "studio-portrait", pose: "upright", people: 1, age: "prime", backdrop: "seamless-colour", stance: "easy-posed", expression: "smile", eye_contact: true, scene: `A man in his early thirties in a white t-shirt standing relaxed with his arms crossed and an easy smile, looking into the camera, against a seamless deep teal studio backdrop (${id}).`, ...over });
    const libPath = join(dir, "scenes.json"), workout = JSON.parse(readFileSync(libPath, "utf-8")).scenes.map((s) => (s.id === "m-up" ? { ...s, exercise: "back-squat" } : s));
    writeFileSync(libPath, JSON.stringify({ approved: true, scenes: [...workout, P("m-p-teal"), P("m-p-wall", { backdrop: "dark-wall", stance: "holding-equipment", scene: "A man in his late twenties in a black t-shirt holding a kettlebell by the horn at his side, grinning past the camera, against a plain dark charcoal wall (m-p-wall)." })] }));
    const gen = [], logs = [], f = fakes([]);
    const check = async () => ({ ok: true, failures: [], notes: [], stray_text: [], excluded: [], dismissed: [], faces: [[280, 430, 400, 570]], focus: [0.5, 0.5], placement: { people_box: [240, 300, 980, 700], people_count: 1 } });
    const deps = { ...f, generate: async (prompt, refs, opts) => { gen.push(prompt); return f.generate(prompt, refs, opts); }, check, browser };
    const base = { ...BRIEF, real: [], locations: ["JURONG WEST"], look: "formula" };
    // The brief's own counts: 2 workout + 2 portraits.
    const brief = { ...base, batch_id: "mixed", generated: 4, max_calls: 5, mix: { workout: 2, "studio-portrait": 2 }, must_show: { exercise: ["squat"] } };
    const r = await runBatch({ brandDir: dir, brief, deps, log: (m) => logs.push(m) });
    assert.deepEqual([r.batch.format, r.batch.mix, r.batch.failed.length], ["mixed", { workout: 2, "studio-portrait": 2 }, 0], logs.join(" | "));
    assert.ok(logs.some((l) => /· mix: 2 workout, 2 studio-portrait/.test(l)), logs.join(" | "));
    const kinds = r.batch.photos.map((p) => [p.format, /^m-p-/.test(p.scene_id)]);
    assert.deepEqual(kinds.filter(([k]) => k === "studio-portrait"), [["studio-portrait", true], ["studio-portrait", true]], "portraits from portrait scenes");
    assert.deepEqual(kinds.filter(([k]) => k === "workout"), [["workout", false], ["workout", false]], "workout photos from workout scenes");
    assert.deepEqual([gen.filter((p) => /editorial portrait/.test(p)).length, gen.length], [2, 4], "each photo asked for as its own kind");
    const byKind = (k) => r.batch.ads.filter((a) => a.format === k).length;
    assert.deepEqual([byKind("workout"), byKind("studio-portrait"), r.batch.ads.length], [4, 4, 8], "two looks each; every ad says its kind");
    // The Spread's wish is met by a workout photo (the planner still honours it in a mix).
    const planned = JSON.parse(readFileSync(join(r.out, "visuals.json"), "utf-8")).visuals;
    assert.ok(planned.some((v) => !v.format && /squat/.test(v.tags.exercise || "")), JSON.stringify(planned.map((v) => [v.format, v.tags.exercise])));
    assert.ok(!logs.some((l) => /must_show is ignored/.test(l)));
    // The gym's default shares, turned into photos: 50/50 of 3 → 2 workout, 1 portrait.
    const pf = join(dir, "gym-profile.json"), profile = JSON.parse(readFileSync(pf, "utf-8"));
    writeFileSync(pf, JSON.stringify({ ...profile, creative_defaults: { ...(profile.creative_defaults || {}), mix: { workout: 50, "studio-portrait": 50 } } }));
    const d = await runBatch({ brandDir: dir, brief: { ...base, batch_id: "by-default-mix", generated: 3, max_calls: 4 }, deps, log: () => {} });
    assert.deepEqual([d.batch.format, d.batch.mix], ["mixed", { workout: 2, "studio-portrait": 1 }]);
    // A brief's one format still overrides the gym's mix; all-workout counts are a workout batch.
    const one = await runBatch({ brandDir: dir, brief: { ...base, batch_id: "all-portraits", generated: 2, max_calls: 3, format: "studio-portrait" }, deps, log: () => {} });
    assert.deepEqual([one.batch.format, one.batch.mix], ["studio-portrait", { "studio-portrait": 2 }]);
    const allW = await runBatch({ brandDir: dir, brief: { ...base, batch_id: "all-workout", generated: 2, max_calls: 3, mix: { workout: 2, "studio-portrait": 0 } }, deps, log: () => {} });
    assert.deepEqual([allW.batch.format, allW.batch.mix], ["workout", { workout: 2 }]);
    // Refusals.
    await assert.rejects(runBatch({ brandDir: dir, brief: { ...brief, batch_id: "bad-sum", mix: { workout: 2, "studio-portrait": 1 } }, deps, log: () => {} }), /the mix's photos \(3\) must add up to the batch's generated photos \(4\)/);
    writeFileSync(libPath, JSON.stringify({ approved: true, scenes: workout }));
    await assert.rejects(runBatch({ brandDir: dir, brief: { ...brief, batch_id: "no-portraits" }, deps, log: () => {} }), /no approved studio-portrait scenes yet/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B15 cards in a batch (Phase 5, 2026-11-11): the gym's usable reviews and kept statements and timelines become ads with no photograph and no image call — each at 4:5 with its own 9:16, per location, its kind as its format — after the photo ads; a batch may be cards alone; a kind with too few ready is refused by name; the publish list carries a card's own Stories file", async () => {
  const dir = brandSetup();
  try {
    await realPhotos(dir);
    const { addReview, addStatement, addTimeline } = await import("./cards.mjs");
    const { keptAds } = await import("./meta-publish.mjs");
    addReview(dir, { author: "Mei Ling T.", rating: 5, text: "I was nervous walking in on day one. The coaches knew my name by the second session. I have not missed a week since." });
    addReview(dir, { author: "Low Rating", rating: 3, text: "It was fine. The room was a little warm for me on most days." });
    addStatement(dir, "Getting older is not what slows you down. Losing **strength** and **balance** does.");
    addTimeline(dir, { duration: "12 week", title: "Your twelve weeks, planned.", steps: [{ when: "Week 1", head: "Start where you are", line: "A coach sets your starting weights." }, { when: "Week 6", head: "It is a habit now", line: "Three sessions a week, the same faces." }, { when: "Week 12", head: "Stronger than day one" }] });
    const calls = [], logs = [], deps = { ...fakes(calls), browser };
    const brief = { ...BRIEF, batch_id: "with-cards", real: [], generated: 1, max_calls: 2, locations: ["BISHAN", "ANG MO KIO"], cards: { review: 1, statement: 1, timeline: 1 } };
    assert.deepEqual(validateBrief({ ...brief, cards: { poster: 1, review: 9 } }).filter((e) => /cards/.test(e)), ['cards: "poster" is not one of review, statement, timeline', "cards.review must be 0 to 6"]);
    const r = await runBatch({ brandDir: dir, brief, deps, log: (m) => logs.push(m) });
    const cards = r.batch.ads.filter((a) => a.card), photoAds = r.batch.ads.filter((a) => !a.card);
    assert.deepEqual([calls.length, r.batch.cards, cards.length, r.batch.failed.length], [1, { review: 1, statement: 1, timeline: 1 }, 3 * 2, 0], logs.join(" | "));
    assert.deepEqual(cards.map((a) => [a.format, a.candidate, a.location, a.photos.length]), [["review", "k01", "BISHAN", 0], ["review", "k01", "ANG MO KIO", 0], ["statement", "k02", "BISHAN", 0], ["statement", "k02", "ANG MO KIO", 0], ["timeline", "k03", "BISHAN", 0], ["timeline", "k03", "ANG MO KIO", 0]]);
    assert.ok(Math.min(...cards.map((a) => Number(a.folder.split("-")[0]))) > Math.max(...photoAds.map((a) => Number(a.folder.split("-")[0]))), "numbered on from the photo ads");
    for (const a of cards) {
      assert.match(a.file, /^\d+-k0\d-(bishan|ang-mo-kio)-(review|statement|timeline)-[a-z-]+\/4x5\/k0\d-(bishan|ang-mo-kio)_4x5_v1\.png$/);
      assert.deepEqual(((b) => [b.readUInt32BE(16), b.readUInt32BE(20)])(readFileSync(join(r.out, a.file))), [1080, 1350]);
      assert.equal(a.story_file, a.file.replace("/4x5/", "/9x16/").replace("_4x5_", "_9x16_"));
      assert.deepEqual(((b) => [b.readUInt32BE(16), b.readUInt32BE(20)])(readFileSync(join(r.out, a.story_file))), [1080, 1920]);
      assert.deepEqual([a.words.offer, a.words.location, a.treatment], [brief.offer, a.location, `card-${a.format}`]);
    }
    assert.equal(cards[0].card.source_id.startsWith("r-"), true);
    // The publish list: a card with its own Stories file, no stories.json needed.
    const kept = keptAds(r.out).filter((k) => /-k0\d-/.test(k.folder));
    assert.ok(kept.length === 6 && kept.every((k) => k.story && /\/9x16\//.test(k.story) && ["review", "statement", "timeline"].includes(k.format)));
    // Cards alone: no photograph, no call.
    calls.length = 0;
    const only = await runBatch({ brandDir: dir, brief: { ...brief, batch_id: "cards-only", generated: 0, max_calls: 0, cards: { review: 1 } }, deps, log: () => {} });
    assert.deepEqual([calls.length, only.batch.ads.length, only.batch.ads.every((a) => a.card && a.format === "review"), only.batch.ads[0].folder.startsWith("101-")], [0, 2, true, true]);
    // Too few ready: refused by name (the 3-star review is never an ad; no timeline is kept for a 6 week offer).
    await assert.rejects(runBatch({ brandDir: dir, brief: { ...brief, batch_id: "too-many", cards: { review: 2 } }, deps, log: () => {} }), /2 review cards asked for, 1 ready: paste or pull 5-star Google reviews on Library → Cards/);
    await assert.rejects(runBatch({ brandDir: dir, brief: { ...brief, batch_id: "wrong-length", offer: "6 Week Total Body Reset", cards: { timeline: 1 } }, deps, log: () => {} }), /1 timeline card asked for, 0 ready: draft some for a 6 week offer/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B16 presenter videos in a batch (2026-11-12): a brief may ask for up to three — each one a script the owner kept for this offer, made once for every location, after the photo and card ads, as 9:16 video ads that carry a frame of themselves as their still; a batch may be videos alone; what it would take is said before it runs and the run never asks for more seconds than its cap; a second run reuses everything; too few kept scripts, no presenter and a square batch are refused in words; a video that is refused is a named failure and the others are still made", { skip: !(await import("./presenter-video.mjs")).hasFfmpeg() && "ffmpeg is not installed" }, async () => {
  const dir = brandSetup();
  try {
    await realPhotos(dir);
    process.env.VIDEO_LIBRARY_DIR = join(dir, "video-library"); // the shared library (samples, the closing line) is never the real one in a test
    const { addScript, clipSeconds, fillLine } = await import("./presenter-video.mjs");
    const { execFileSync } = await import("node:child_process");
    const { videoPlan, VIDEO_SPEND, MAX_VIDEO_SECONDS } = await import("./plan-offer-batch.mjs");
    const profile = { ...JSON.parse(readFileSync(join(dir, "gym-profile.json"), "utf-8")), creative_defaults: { presenter: { gender: "man", age: 36 } } };
    writeFileSync(join(dir, "gym-profile.json"), JSON.stringify(profile));
    const LINES = ["People in {AREA}, this one is for you. If you have wanted to get stronger and never knew where to start, keep watching.", "Test Gym's 12 Week Total Body Reset is built for exactly that. A coach beside you, and a plan that fits your week.", "If you are ready to feel stronger every day, now is your time. Click the link below and we'll be in touch!"];
    const brief = { ...BRIEF, batch_id: "with-videos", real: [], generated: 0, max_calls: 0, reference: "real/r1.png", locations: ["BISHAN", "ANG MO KIO"], videos: { presenter: 1 } };
    // The brief's own rules.
    assert.deepEqual(validateBrief({ ...brief, videos: { presenter: 21, talking: 1 }, max_video_seconds: 9999 }).filter((e) => /video/.test(e)), ['videos: "talking" is not a kind of video (presenter, active, paper)', "videos.presenter must be a whole number from 0 to 20", `max_video_seconds must be a whole number from 0 to ${MAX_VIDEO_SECONDS}`]);
    assert.deepEqual(validateBrief(brief, { brandDir: dir }), [], "videos alone are a batch");
    // The models: a still is a small picture; a clip is real video with a tone for speech between two silences; the watching pass hears the line.
    const made = { image: 0, clip: [], watch: 0 }, said = new Map();
    const videoModels = (over = {}) => ({
      async image({ out }) { made.image++; writeFileSync(out, readFileSync(join(dir, "brand-assets", "real", "r1.png"))); },
      async clip({ out, prompt, seconds }) { made.clip.push(seconds); said.set(out, prompt.match(/pace: "([^"]+)"/)[1]);
        execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `color=c=gray:s=180x320:r=24:d=${seconds}`, "-f", "lavfi", "-i", `sine=frequency=330:duration=${seconds - 2}`, "-af", `adelay=700|700,apad=whole_dur=${seconds}`, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-t", String(seconds), out]); },
      async watch(file) { made.watch++; const line = said.get(file); return { spoken: over.say ? over.say(line) : line, on_screen_text: [], people: 1, lips_match_speech: true, faults: [], looks_real: 9 }; },
    });
    const calls = [], logs = [], run = (b, models = videoModels()) => runBatch({ brandDir: dir, brief: b, deps: { ...fakes(calls), browser, videoModels: models }, log: (m) => logs.push(m) });
    // No script kept for this offer yet: refused by name, before any call.
    await assert.rejects(run(brief), /1 presenter video asked for, but no script is kept for "12 Week Total Body Reset": keep 1 more on Draft Scenes → Video scripts/);
    const script = addScript(dir, { lines: LINES, offer: brief.offer }, { profile });
    addScript(dir, { lines: [LINES[0], LINES[1], "If you are ready for more energy than you have had in years, now is your time. Click the link below and we'll be in touch!"], offer: "6 Week Other Thing".length ? brief.offer : "", source: "drafted" }, { profile }); // a draft is not made
    const S = (i, area) => clipSeconds(fillLine(LINES[i], area)), pass = S(0, "BISHAN") + S(0, "ANG MO KIO") + S(1, "") + S(2, "");
    const plan = videoPlan(dir, brief);
    assert.deepEqual([plan.count, plan.videos, plan.seconds, plan.images, plan.takes, plan.max_seconds, plan.scripts.map((x) => x.id), plan.usd], [1, 2, pass, 3, 2, pass * 2, [script.id], Math.round(pass * 0.07 * 100) / 100]);
    const r = await run(brief);
    assert.deepEqual([calls.length, made.image, made.clip.length, made.watch, r.batch.videos, r.batch.video_seconds, r.batch.failed], [0, 3, 4, 4, { presenter: 1 }, pass, []], logs.join(" | "));
    const ads = r.batch.ads;
    assert.deepEqual(ads.map((a) => [a.candidate, a.location, a.location_index, a.format, a.treatment, a.ratio, a.photos.length, a.video.script_id, a.words.offer]), [["v01", "BISHAN", 0, "presenter-video", "video-presenter", "9x16", 0, script.id, brief.offer], ["v01", "ANG MO KIO", 1, "presenter-video", "video-presenter", "9x16", 0, script.id, brief.offer]]);
    for (const a of ads) {
      assert.match(a.video_file, /^10\d-v01-(bishan|ang-mo-kio)-presenter-video\/9x16\/v01-(bishan|ang-mo-kio)_9x16_v1\.mp4$/); assert.equal(a.file, a.video_file.replace(/\.mp4$/, ".jpg"), "the ad's still is a frame of its own video");
      assert.ok(existsSync(join(r.out, a.video_file)) && existsSync(join(r.out, a.file)));
      assert.equal(execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", join(r.out, a.video_file)]).toString().trim(), "720,1280");
      assert.ok(a.video.seconds > 3 && a.video.words[0].includes(a.location === "BISHAN" ? "Bishan" : "Ang Mo Kio"));
    }
    assert.deepEqual(JSON.parse(readFileSync(join(r.out, VIDEO_SPEND), "utf-8")), { seconds: pass, images: 3, checks: 4, max_seconds: pass * 2 });
    assert.ok(logs.some((l) => /· v01: presenter video from script v-[0-9a-f]{10} \(2 locations\)/.test(l)));
    // Again: everything is on disk, so nothing is made and nothing more is spent.
    const before = { ...made, clips: made.clip.length }, r2 = await run(brief);
    assert.deepEqual([made.image - before.image, made.clip.length - before.clips, r2.batch.ads.length, r2.batch.video_seconds], [0, 0, 2, pass]);
    // What is filmed is the script's, not the batch's (2026-11-14: a second batch filmed three lines again, word for word): another batch of the same script films nothing — said before it runs — and a new location films the one line that says the area.
    const fresh = () => rmSync(join(dir, "video-clips"), { recursive: true, force: true }); // a case that needs its lines filmed anew starts with nothing on file
    const bAgain = { ...brief, batch_id: "with-videos-again" }, pAgain = videoPlan(dir, bAgain), nA = made.clip.length, iA = made.image;
    assert.deepEqual([pAgain.seconds, pAgain.reused, pAgain.images, pAgain.allow, pAgain.max_seconds, pAgain.usd], [0, pass, 0, 0, 0, 0]);
    const rAgain = await run(bAgain);
    assert.deepEqual([made.clip.length - nA, made.image - iA, rAgain.batch.ads.length, rAgain.batch.video_seconds, existsSync(join(dir, "video-clips", script.id)), existsSync(join(rAgain.out, rAgain.batch.ads[0].video_file))], [0, 0, 2, 0, true, true]);
    assert.ok(logs.some((l) => l === `· videos: ${pass} s already filmed for this script are reused; 0 s to film`), logs.slice(-12).join(" | "));
    const bArea = { ...brief, batch_id: "with-videos-area", locations: ["BISHAN", "TOA PAYOH"] }, pArea = videoPlan(dir, bArea), nB = made.clip.length;
    assert.deepEqual([pArea.seconds, pArea.reused, pArea.allow], [S(0, "TOA PAYOH"), pass - S(0, "ANG MO KIO"), S(0, "TOA PAYOH") * 2]);
    const rArea = await run(bArea); assert.deepEqual([made.clip.slice(nB), rArea.batch.ads.map((a) => a.location), rArea.batch.video_seconds], [[S(0, "TOA PAYOH")], ["BISHAN", "TOA PAYOH"], S(0, "TOA PAYOH")]);
    // A line that never comes out as written at one location (2026-11-15: "I don't even see the final output"): that video is cut all the same and joins the batch's ads FLAGGED, with the line and why, for the owner to watch and decide on Pick Ads — it is never published until he has; the other is made; the cap is never passed; and the run says what its filming came to.
    fresh();
    const b2 = { ...brief, batch_id: "with-videos-2", max_video_seconds: pass + S(0, "BISHAN") }, n0 = made.clip.length;
    const r3 = await run(b2, videoModels({ say: (line) => (/Bishan/.test(line) ? "People in Bishan, hello." : line) }));
    assert.deepEqual([r3.batch.ads.map((a) => [a.location, a.video.flags]), r3.batch.failed], [[["BISHAN", [{ line: 1, label: "line 1", why: 'it said "People in Bishan, hello."', kind: "words" }]], ["ANG MO KIO", undefined]], []]);
    assert.deepEqual(r3.batch.ads[0].video.parts.map((p) => [p.line, p.takes.length, !!p.flag, !!p.per_area]), [[1, 2, true, true], [2, 1, false, false], [3, 1, false, false]]);
    assert.ok(existsSync(join(r3.out, r3.batch.ads[0].video_file)), "the flagged video is there to watch");
    const { keptAds } = await import("./meta-publish.mjs");
    assert.deepEqual(keptAds(r3.out).map((a) => a.location), ["ANG MO KIO"], "an ad not looked at counts as kept — a flagged video never does");
    assert.ok(logs.some((l) => l === '⚑ v01 BISHAN: cut for you to watch, and waiting for your decision on Pick Ads — line 1: it said "People in Bishan, hello."'), logs.slice(-14).join(" | "));
    assert.deepEqual(r3.batch.video_run, { filmed: pass + S(0, "BISHAN"), in_videos: pass, replaced: 0, failed: S(0, "BISHAN"), waiting: 0 });
    assert.ok(logs.some((l) => l === `· video filmed this run: ${pass + S(0, "BISHAN")} s (US$${((pass + S(0, "BISHAN")) * 0.07).toFixed(2)}) — ${pass} s in the videos, ${S(0, "BISHAN")} s in takes that failed the check`), logs.slice(-14).join(" | "));
    assert.ok(made.clip.slice(n0).reduce((t, x) => t + x, 0) <= b2.max_video_seconds, "never more seconds than the cap");
    // A batch of one video with a line no take passed for is a batch of one flagged ad (before 2026-11-15 it was no ad at all, and the run ended in an error) — the same brief run again, with the line now heard as written, takes the flag off from the clips on disk.
    fresh();
    const b5 = { ...brief, batch_id: "with-videos-5", locations: ["BISHAN"] }, n5 = made.clip.length; let galleries = 0;
    const run5 = (models) => runBatch({ brandDir: dir, brief: b5, deps: { ...fakes(calls), gallery: () => { galleries++; }, browser, videoModels: models }, log: (m) => logs.push(m) });
    const r5a = await run5(videoModels({ say: (line) => (/built for exactly that/.test(line) ? "Something else entirely was said here." : line) }));
    assert.deepEqual([galleries, r5a.batch.ads.length, r5a.batch.ads[0].video.flags.map((f) => [f.line, f.why]), r5a.batch.failed, made.clip.length - n5], [1, 1, [[2, 'it said "Something else entirely was said here."']], [], 4], "three lines, the one that failed twice");
    assert.equal(videoPlan(dir, b5).seconds, 0, "its takes are used up: a run films nothing for it until the owner decides");
    // A name's possessive and spelling are not a different word: "Test Gym's" heard as "Test Gyms" and as "Tess Gym" passes; the saved checks are judged again, so nothing is filmed.
    for (const f of readdirSync(join(dir, "video-clips", script.id)).filter((x) => /^line-2.*check\.json$/.test(x))) { const p = join(dir, "video-clips", script.id, f), c = JSON.parse(readFileSync(p, "utf-8")); writeFileSync(p, JSON.stringify({ ...c, spoken: /take2/.test(f) ? LINES[1].replace("Test Gym's", "Tess Gym") : LINES[1].replace("Test Gym's", "Test Gyms") })); }
    const n6 = made.clip.length, r5 = await run5(videoModels());
    assert.deepEqual([made.clip.length - n6, r5.batch.ads.length, r5.batch.ads[0].location, r5.batch.ads[0].video.flags, r5.batch.failed, galleries], [0, 1, "BISHAN", undefined, [], 2]);
    assert.ok(logs.some((l) => l === "· video filmed this run: none — everything was already on file"));
    // A clip Google refuses every time (2026-11-14: "Request blocked due to prohibited content guidelines" ended a run on the raw JSON): the batch ends in words with what to do, what was made is kept, and a fault that is not a refusal is said in plain words on the progress file.
    fresh();
    const b6 = { ...brief, batch_id: "with-videos-6", locations: ["BISHAN"] }, refuse = (models, err) => ({ ...models, async clip(x) { if (/built for exactly that/.test(x.prompt)) throw err(); return models.clip(x); } });
    const run6 = (b, models) => runBatch({ brandDir: dir, brief: b, deps: { ...fakes(calls), gallery: () => {}, browser, videoModels: models }, log: (m) => logs.push(m) });
    await assert.rejects(run6(b6, refuse(videoModels(), () => new Error('video line-2.mp4 failed (400): {"error":{"message":"Request blocked due to prohibited content guidelines. Please modify your input and retry.","code":"prohibited_content"}}'))), /^Error: no ad was made\. v01 \(BISHAN\): line 2: refused by Google's video model under its content rules, 3 times and on two pictures of the presenter\. Nothing else is lost: Run again tries only this cut; if it is refused again, change its words\. Everything made so far is kept: Run again reuses it\.$/);
    { const p6 = JSON.parse(readFileSync(join(dir, "outputs", "with-videos-6", "progress.json"), "utf-8")); assert.deepEqual([p6.stage, /^no ad was made\. v01 \(BISHAN\)/.test(p6.error)], ["failed", true], "a line with no take at all leaves nothing to cut: no ad, said in words"); }
    fresh();
    await assert.rejects(run6({ ...b6, batch_id: "with-videos-7" }, refuse(videoModels(), () => new Error('video line-2.mp4 failed (429): {"error":{"message":"You exceeded your current quota.","status":"RESOURCE_EXHAUSTED"}}'))), /RESOURCE_EXHAUSTED/);
    assert.equal(JSON.parse(readFileSync(join(dir, "outputs", "with-videos-7", "progress.json"), "utf-8")).error, "Google's limit for this key is used up for now. Wait a few minutes and run again; if it keeps happening, the limit on the Google account needs raising. (Google said: You exceeded your current quota.)");
    // With photo ads: the videos are numbered on after them; a square batch takes none; no presenter is refused in words.
    const r4 = await run({ ...brief, batch_id: "with-videos-3", generated: 1, max_calls: 2 });
    assert.ok(Math.min(...r4.batch.ads.filter((a) => a.video_file).map((a) => Number(a.folder.split("-")[0]))) > Math.max(...r4.batch.ads.filter((a) => !a.video_file).map((a) => Number(a.folder.split("-")[0]))));
    writeFileSync(join(dir, "gym-profile.json"), JSON.stringify({ ...profile, creative_defaults: {} }));
    await assert.rejects(run({ ...brief, batch_id: "with-videos-4" }), /say who presents first \(Ad defaults → Presenter\)/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B17 presenter videos with exercises in a batch (2026-11-15): a brief asks for the two kinds with one total — the scripts picked first are filmed talking, the rest with exercises; what it would take counts the seconds of each move; the ad says its kind and the move of each cut, in batch.json and on to the publish plan", { skip: !(await import("./presenter-video.mjs")).hasFfmpeg() && "ffmpeg is not installed" }, async () => {
  const dir = brandSetup();
  try {
    await realPhotos(dir);
    process.env.VIDEO_LIBRARY_DIR = join(dir, "video-library");
    const { addScript, clipSeconds, fillLine, movesFor, moveLabel, MOVE_LEAD, KIT } = await import("./presenter-video.mjs");
    const { execFileSync } = await import("node:child_process");
    const { videoPlan } = await import("./plan-offer-batch.mjs");
    const { keptAds } = await import("./meta-publish.mjs");
    const profile = { ...JSON.parse(readFileSync(join(dir, "gym-profile.json"), "utf-8")), creative_defaults: { presenter: { gender: "woman", age: 34 } } };
    writeFileSync(join(dir, "gym-profile.json"), JSON.stringify(profile));
    const LINES = ["People in {AREA}, this one is for you. If you have wanted to get stronger and never knew where to start, keep watching.", "Test Gym's 12 Week Total Body Reset is built for exactly that. A coach beside you, and a plan that fits your week.", "If you are ready to feel stronger every day, now is your time. Click the link below and we'll be in touch!"];
    const brief = { ...BRIEF, batch_id: "with-moves", real: [], generated: 0, max_calls: 0, reference: "real/r1.png", locations: ["BISHAN"], videos: { active: 1 } };
    assert.deepEqual(validateBrief(brief, { brandDir: dir }), []);
    assert.deepEqual(validateBrief({ ...brief, videos: { presenter: 12, active: 9 } }, { brandDir: dir }).filter((e) => /video/.test(e)), ["a batch makes at most 20 presenter videos in all, talking, with exercises and white paper together"]);
    const script = addScript(dir, { lines: LINES, offer: brief.offer }, { profile });
    const S = (i) => clipSeconds(fillLine(LINES[i], "BISHAN")), plan = videoPlan(dir, brief);
    assert.deepEqual([plan.kinds, plan.active, plan.count, plan.seconds, plan.images], [["active"], 1, 1, S(0) + S(1) + S(2) + 2 * MOVE_LEAD, 6]);   // each move: its clip and the turn before its line (MOVE_LEAD seconds in all), and two pictures — its start and its end position
    assert.deepEqual(videoPlan(dir, { ...brief, videos: { presenter: 1 } }).seconds, S(0) + S(1) + S(2), "the same script filmed talking is the words alone");
    const made = { image: 0, clip: [] }, said = new Map(), logs = [];
    const videoModels = {
      async image({ out }) { made.image++; writeFileSync(out, readFileSync(join(dir, "brand-assets", "real", "r1.png"))); },
      async clip({ out, prompt, seconds }) { made.clip.push([seconds, /Nobody speaks at any point/.test(prompt)]); said.set(out, prompt.match(/pace: "([^"]+)"/)?.[1] ?? ""); // a move's own clip: silent, no line
        execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `color=c=gray:s=180x320:r=24:d=${seconds}`, "-f", "lavfi", "-i", `sine=frequency=330:duration=${seconds - 2}`, "-af", "adelay=700|700,apad=whole_dur=" + seconds, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-t", String(seconds), out]); },
      async watch(file) { return { spoken: said.get(file), lettering: [], people: 1, lips_match_speech: true, faults: [], looks_real: 9, did_move: true }; },
    };
    const r = await runBatch({ brandDir: dir, brief, deps: { ...fakes([]), browser, videoModels }, log: (m) => logs.push(m) });
    const batch = JSON.parse(readFileSync(join(r.out, "batch.json"), "utf-8")), ad = batch.ads[0], picks = movesFor(script, { kit: KIT }).map(moveLabel);
    assert.ok(logs.some((m) => /· v01: presenter video with exercises from script /.test(m)), logs.join("\n"));
    // A move cut is two clips (2026-11-16): the move alone in silence, then the line. Proper form (2026-12-01): the move is filmed from its start picture to its end picture (3 s), and its line is given a second to turn to the camera.
    assert.deepEqual([made.image, made.clip, MOVE_LEAD], [6, [[3, true], [S(2) + 1, false], [3, true], [S(0) + 1, false], [S(1), false]], 4]);   // the closing cut first (2026-11-22): its move, its line; then the others
    assert.deepEqual([batch.ads.length, batch.videos, /-exercise-video$/.test(ad.folder), ad.treatment, ad.format, ad.video.kind, ad.video.moves, ad.video.parts.map((p) => p.move)], [1, { presenter: 0, active: 1 }, true, "video-presenter-active", "presenter-video", "active", picks.map((move, i) => ({ line: i + 1, move })), picks]);
    assert.equal(keptAds(r.out)[0].video_kind, "active", "the kind goes on to the publish plan");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B18 white-paper videos in a batch (2026-11-15): the third count — a brief asks for it beside the spoken kinds, three videos between them; it takes a sheet script of its own kind, kept for the offer (none: refused by name, with where to draft one); what it would take is one picture and four seconds a sheet; the run makes one picture, writes the words on by software and films each sheet; the ad says its kind, its sheets as parts, in batch.json and on to the publish plan; a second run films nothing", { skip: !(await import("./presenter-video.mjs")).hasFfmpeg() && "ffmpeg is not installed", timeout: 600000 }, async () => {
  const dir = brandSetup();
  try {
    await realPhotos(dir);
    process.env.VIDEO_LIBRARY_DIR = join(dir, "video-library");
    const { addSheetScript, SHEET_SECONDS } = await import("./paper-video.mjs");
    const { fillLine } = await import("./presenter-video.mjs");
    const { execFileSync } = await import("node:child_process");
    const { basename } = await import("node:path");
    const { videoPlan } = await import("./plan-offer-batch.mjs");
    const { keptAds } = await import("./meta-publish.mjs");
    const profile = { ...JSON.parse(readFileSync(join(dir, "gym-profile.json"), "utf-8")), creative_defaults: { presenter: { gender: "woman", age: 34 } } };
    writeFileSync(join(dir, "gym-profile.json"), JSON.stringify(profile));
    const SHEETS = ["Do your work clothes feel tight?", "Live near {AREA}?", "Join our 12 Week Total Body Reset", "You get a coach beside you", "And a plan that fits your week", "Feel strong for everyday things", "Click the link below and we'll be in touch!"];
    const brief = { ...BRIEF, batch_id: "white-paper", real: [], generated: 0, max_calls: 0, reference: "real/r1.png", locations: ["BISHAN"], videos: { paper: 1 } };
    assert.deepEqual(validateBrief(brief, { brandDir: dir }), []);
    assert.deepEqual(validateBrief({ ...brief, videos: { presenter: 8, active: 7, paper: 6 } }, { brandDir: dir }).filter((e) => /video/.test(e)), ["a batch makes at most 20 presenter videos in all, talking, with exercises and white paper together"]);
    assert.throws(() => videoPlan(dir, brief), /1 white-paper video asked for, but no white-paper script is ready for "12 Week Total Body Reset": nothing is written for this offer yet: press Draft sheets… there, or write your own \(Draft Scenes → Video scripts → White-paper scripts\)/);
    const script = addSheetScript(dir, { sheets: SHEETS, offer: brief.offer }, { profile });
    const plan = videoPlan(dir, brief);
    assert.deepEqual([plan.kinds, plan.paper, plan.active, plan.count, plan.videos, plan.seconds, plan.images, plan.scripts.map((x) => x.id)], [["paper"], 1, 0, 1, 1, SHEETS.length * SHEET_SECONDS, 1, [script.id]]);
    // Fakes: a grey picture with a white sheet; a clip made from the written picture it is given, the sheet going blank at 2.7 s (the last is held).
    const made = { image: 0, clip: [], read: 0, watch: 0 }, logs = [], B = { x: 200, y: 400, w: 320, h: 450 }, ffm = (a) => execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...a]);
    const videoModels = {
      async image({ out }) { made.image++; ffm(["-f", "lavfi", "-i", "color=c=0x707070:s=720x1280", "-vf", `drawbox=x=${B.x}:y=${B.y}:w=${B.w}:h=${B.h}:color=white:t=fill`, "-frames:v", "1", "-q:v", "2", out]); },
      async clip({ out, image, prompt, seconds }) { const held = /The sheet is not dropped/.test(prompt); made.clip.push([seconds, held, /^sheet-\d/.test(basename(image))]);
        ffm(["-loop", "1", "-t", String(seconds), "-i", image, "-f", "lavfi", "-i", `sine=frequency=330:duration=${seconds}`, "-vf", held ? "fps=24" : `fps=24,drawbox=x=${B.x}:y=${B.y}:w=${B.w}:h=${B.h}:color=white:t=fill:enable='gte(t,2.7)'`, "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-t", String(seconds), out]); },
      async read(frame) { made.read++; return { written: fillLine(SHEETS[Number(basename(frame).match(/^line-(\d+)/)[1]) - 1], "BISHAN"), clean: true }; },
      async watch() { made.watch++; return { spoken: "", lettering: [], people: 1, lips_match_speech: true, faults: [], looks_real: 9 }; },
    };
    const r = await runBatch({ brandDir: dir, brief, deps: { ...fakes([]), browser, videoModels }, log: (m) => logs.push(m) });
    const batch = JSON.parse(readFileSync(join(r.out, "batch.json"), "utf-8")), ad = batch.ads[0];
    assert.ok(logs.some((m) => /· v01: white-paper video from script p-/.test(m)), logs.join("\n"));
    assert.deepEqual([made.image, made.clip, made.read, made.watch], [1, SHEETS.map((_, i) => [SHEET_SECONDS, i === SHEETS.length - 1, true]), 14, 7]);
    assert.deepEqual([batch.ads.length, batch.videos, /^\d+-v01-bishan-paper-video$/.test(ad.folder), ad.treatment, ad.format, ad.ratio, ad.video.kind, ad.video.script_id, ad.video.words, ad.video.parts.map((p) => p.label), ad.video.flags, batch.video_seconds],
      [1, { presenter: 0, paper: 1 }, true, "video-paper", "presenter-video", "9x16", "paper", script.id, SHEETS.map((s) => fillLine(s, "BISHAN")), SHEETS.map((_, i) => `sheet ${i + 1}`), undefined, 28]);
    assert.ok(existsSync(join(r.out, ad.video_file)) && existsSync(join(r.out, ad.file)), "the video and its poster frame are in the ad's folder");
    assert.equal(keptAds(r.out)[0].video_kind, "paper", "the kind goes on to the publish plan");
    // Everything is on file: the plan says nothing is left to film, and a second run films nothing.
    assert.deepEqual((({ seconds, reused, images }) => [seconds, reused, images])(videoPlan(dir, brief)), [0, 28, 0]);
    await runBatch({ brandDir: dir, brief, deps: { ...fakes([]), browser, videoModels }, log: () => {} });
    assert.deepEqual([made.image, made.clip.length], [1, 7]);
    // Music (2026-12-01): the library had no track, so the video was made without one, and said so.
    assert.ok(logs.some((m) => /no music: the music library has no track ready/.test(m)));
    assert.deepEqual([ad.video.music, existsSync(join(r.out, "video-music.json"))], [undefined, false]);
    // A track that has been read: the next run cuts it under the video and the batch keeps the choice; nothing is filmed for it.
    const { musicDir, syncMusic } = await import("./video-music.mjs"), mdir = musicDir(process.env.VIDEO_LIBRARY_DIR); mkdirSync(mdir, { recursive: true });
    ffm(["-f", "lavfi", "-i", "aevalsrc='0.6*sin(2*PI*70*t)*exp(-9*mod(t,0.5))+0.2*sin(2*PI*440*t)':s=44100:d=50", "-ac", "2", "-c:a", "libmp3lame", "-b:a", "128k", join(mdir, "Some Band - Fast One.mp3")]);
    const lib = syncMusic(process.env.VIDEO_LIBRARY_DIR); lib.tracks[0].clip = { start: 2, gain: -4 }; writeFileSync(join(mdir, "music.json"), JSON.stringify(lib));
    const logs2 = [], r2 = await runBatch({ brandDir: dir, brief, deps: { ...fakes([]), browser, videoModels }, log: (m) => logs2.push(m) });
    const ad2 = JSON.parse(readFileSync(join(r2.out, "batch.json"), "utf-8")).ads[0], picks = JSON.parse(readFileSync(join(r2.out, "video-music.json"), "utf-8")).picks;
    assert.ok(logs2.some((m) => /music: Fast One — Some Band/.test(m)), logs2.join("\n"));
    assert.deepEqual([ad2.video.music, Object.keys(picks), picks[script.id].id, made.clip.length], [{ id: lib.tracks[0].id, title: "Fast One", artist: "Some Band", from: 2, on_beat: 6, changes: 6, key: script.id }, [script.id], lib.tracks[0].id, 7]);   // every change of sheet lands on a beat of the track; the pick's key is kept so the track can be changed later
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B19 more photos for a batch that has its ads (2026-11-17, the owner, on a batch made at the old limit whose ads he had picked: \"backfill the static creatives … I like all the other creatives I've approved so far\"): the photos it has stay as planned, the new ones are planned from scenes it has not used and numbered on, and the next run makes only them — every ad already made keeps its look, its picture and its folder, the new ads are numbered after the last, and a later run changes nothing", async () => {
  const dir = brandSetup();
  try {
    const calls = [], logs = [], f = fakes(calls), say = (m) => { logs.push(m); if (process.env.BDEBUG) console.error(m); };
    const check = async () => ({ ok: true, failures: [], notes: [], stray_text: [], excluded: [], dismissed: [], faces: [[280, 430, 400, 570]], focus: [0.5, 0.5], placement: { people_box: [240, 300, 980, 700], people_count: 1 } });
    const deps = { ...f, check, browser };
    const brief = { ...BRIEF, batch_id: "grow", real: [], locations: ["JURONG WEST"], look: "formula", generated: 2, max_calls: 3, attempts: 1 };
    const sha = (out, a) => createHash("sha256").update(readFileSync(join(out, a.file))).digest("hex");
    const first = await runBatch({ brandDir: dir, brief, deps, log: say });
    const before = first.batch.ads.map((a) => [a.folder, a.candidate, a.treatment, a.style, a.palette, a.photos.join("+"), sha(first.out, a)]);
    assert.deepEqual([first.batch.ads.length, calls.length, before.map((x) => x[0].split("-")[0])], [4, 2, ["101", "102", "103", "104"]]);
    // Without the function: a brief that just asks for more plans every photo afresh (what a re-run always did) — so it is never done that way.
    assert.deepEqual(madeLooks(first.batch, first.batch.photos).map((x) => [x.id, x.visual, x.treatment, x.style, x.palette]), [...new Map(first.batch.ads.map((a) => [a.candidate, [a.candidate, a.photos[0], a.treatment, a.style, a.palette]])).values()]);
    // Nothing to add to, too many, a directed batch: refused in words, and nothing is written.
    assert.throws(() => growBatch({ brandDir: dir, brief: { ...brief, batch_id: "never-run" }, add: { workout: 1 } }), /this batch has no ads yet: run it first/);
    assert.throws(() => growBatch({ brandDir: dir, brief, add: { workout: 49 } }), /a batch makes 50 new photos at most: this one has 2, so 48 more at most/);
    assert.throws(() => growBatch({ brandDir: dir, brief, add: {} }), /photos per kind, one or more in all/);
    assert.throws(() => growBatch({ brandDir: dir, brief: { ...brief, direction: { words: "older couples" } }, add: { workout: 1 } }), /cannot be added to: make a second batch/);
    // One more photo: planned from the one scene the batch has not used, as g03; the first two are word for word what they were.
    const planPath = join(first.out, "visuals.json"), planned = JSON.parse(readFileSync(planPath, "utf-8")).visuals;
    // What the batch can still take (the panel's Add photos dialog), and a dry look at adding: neither writes anything.
    const opts = growOptions({ brandDir: dir, brief }), wk = opts.kinds.find((k) => k.format === "workout");
    assert.deepEqual([opts.have, opts.max_more, opts.why, opts.attempts, wk.unused, wk.approved >= 3], [2, 48, null, 1, wk.approved - 2, true]);
    assert.match(growOptions({ brandDir: dir, brief: { ...brief, batch_id: "never-run" } }).why, /this batch has no ads yet: run it first/);
    assert.match(growOptions({ brandDir: dir, brief: { ...brief, direction: { words: "older couples" } } }).why, /cannot be added to: make a second batch/);
    const planText = readFileSync(planPath, "utf-8"), dry = growBatch({ brandDir: dir, brief, add: { workout: 1 }, dry: true });
    assert.deepEqual([dry.total, dry.calls, dry.added.map((v) => v.id), dry.brief.generated, dry.brief.keep_made, readFileSync(planPath, "utf-8") === planText], [3, 1, ["g03"], 3, true, true], "a dry look says what adding comes to and writes nothing");
    const grown = growBatch({ brandDir: dir, brief, add: { workout: 1 }, log: say });
    const after = JSON.parse(readFileSync(planPath, "utf-8")).visuals;
    assert.deepEqual([after.slice(0, 2), after.length, after[2].id, planned.map((v) => v.scene_id).includes(after[2].scene_id)], [planned, 3, "g03", false]);
    assert.deepEqual([grown.brief.generated, grown.brief.mix, grown.brief.keep_made, grown.brief.max_calls, grown.added.length, grown.spent], [3, { workout: 3 }, true, 3, 1, 2]);
    assert.ok(logs.some((l) => /· 1 photo\(s\) added to the plan \(g03 for /.test(l)), logs.join(" | "));
    // The run: one image call, for the new photo alone.
    const n = calls.length, second = await runBatch({ brandDir: dir, brief: grown.brief, deps, log: say });
    assert.equal(calls.length - n, 1, "only the new photo is made");
    assert.ok(logs.some((l) => /this batch keeps what it has made: the plan on disk \(3 photos\) is used as it is/.test(l)));
    const now = second.batch.ads.map((a) => [a.folder, a.candidate, a.treatment, a.style, a.palette, a.photos.join("+"), sha(second.out, a)]);
    assert.deepEqual(now.slice(0, 4), before, "every ad already made: the same folder, look, photo and picture, byte for byte");
    assert.deepEqual([now.length, now.slice(4).map((x) => [x[0].split("-")[0], x[1], x[5]])], [6, [["105", "c05", "g03"], ["106", "c06", "g03"]]], "the new photo's two ads, numbered on");
    const looks = now.map((x) => x.slice(2, 5).join("|")); assert.equal(new Set(looks).size, looks.length, "no look twice in the batch");
    assert.deepEqual([new Set(now.slice(4).map((x) => x[2])).size, new Set(now.slice(4).map((x) => x[4])).size], [2, 2], "the new photo's two looks differ in layout and pairing");
    assert.deepEqual([second.batch.photos.length, second.batch.mix, second.batch.image_calls], [3, { workout: 3 }, 3]);
    // A later run (a video line filmed again, new words) changes nothing and makes nothing.
    const m = calls.length, third = await runBatch({ brandDir: dir, brief: grown.brief, deps, log: say });
    assert.deepEqual([calls.length - m, third.batch.ads.map((a) => [a.folder, a.candidate, a.treatment, a.style, a.palette, a.photos.join("+"), sha(third.out, a)])], [0, now]);
    // A picture ad's Stories version outlives a run that leaves the ad as it was (2026-11-17: every run used to remove it with the folder).
    const story = join(third.out, now[0][0], "9x16"); mkdirSync(story, { recursive: true }); writeFileSync(join(story, "c01_9x16_v1.png"), "the story");
    // The videos left as they are (--keep-videos): a video ad on record is carried over untouched — its folder, its file, its place in the batch.
    const vfolder = "190-v01-bishan-presenter-video", vfile = join(vfolder, "9x16", "v01-bishan_9x16_v1.mp4"), vposter = join(vfolder, "9x16", "v01-bishan_9x16_v1.jpg");
    mkdirSync(join(third.out, vfolder, "9x16"), { recursive: true }); writeFileSync(join(third.out, vfile), "the video"); writeFileSync(join(third.out, vposter), "its frame");
    const bj = JSON.parse(readFileSync(join(third.out, "batch.json"), "utf-8"));
    const vad = { folder: vfolder, file: vposter, video_file: vfile, candidate: "v01", location: "BISHAN", location_index: 0, photos: [], photo_files: [], treatment: "video-presenter", style: "video", palette: null, ratio: "9x16", format: "presenter-video", video: { kind: "presenter", script_id: "v-1", seconds: 20 }, crop: [], words: {}, replaced: null };
    bj.ads.push(vad); bj.videos = { presenter: 1 }; bj.video_seconds = 20; writeFileSync(join(third.out, "batch.json"), JSON.stringify(bj));
    const held = await runBatch({ brandDir: dir, brief: grown.brief, keepVideos: true, deps, log: say });
    assert.equal(readFileSync(join(held.out, now[0][0], "9x16", "c01_9x16_v1.png"), "utf-8"), "the story", "the Stories version is still with its ad");
    assert.ok(logs.some((l) => /· Stories versions: 1 kept with their ads$/.test(l)) && !existsSync(join(held.out, ".stories-held")), logs.slice(-6).join(" | "));
    assert.deepEqual([held.batch.ads.length, held.batch.ads.at(-1), held.batch.videos, held.batch.video_seconds, readFileSync(join(held.out, vfile), "utf-8")], [7, vad, { presenter: 1 }, 20, "the video"], "the video ad is carried over as it was");
    assert.deepEqual(held.batch.ads.slice(0, 6).map((a) => [a.folder, sha(held.out, a)]), now.map((x) => [x[0], x[6]]), "and the picture ads are what they were");
    // Without it, a run whose brief asks for no video drops a video ad it did not make, as before.
    const dropped = await runBatch({ brandDir: dir, brief: grown.brief, deps, log: say });
    assert.deepEqual([dropped.batch.ads.length, existsSync(join(dropped.out, vfolder))], [6, false]);
    const words = await runBatch({ brandDir: dir, brief: { ...grown.brief, offer: "8 Week Strength Reset" }, renderOnly: true, deps, log: say });
    assert.deepEqual(words.batch.ads.map((a) => [a.folder, a.treatment, a.style, a.palette]), now.map((x) => [x[0], x[2], x[3], x[4]]), "new words: the same looks and folders");
    // New words are a new ad: its old Stories version goes, and the log says so.
    assert.ok(!existsSync(join(words.out, now[0][0], "9x16")) && logs.some((l) => /· Stories versions: 0 kept with their ads, 1 dropped \(the ad changed its look or words, or is gone\)/.test(l)), logs.slice(-6).join(" | "));
    assert.ok(words.batch.ads.every((a) => typeof a.text_cover === "number"), "every picture ad records how much of the picture its words cover");
    // The plan on disk and the brief must agree: a hand-edited number is refused before anything is made.
    await assert.rejects(runBatch({ brandDir: dir, brief: { ...grown.brief, generated: 4, mix: { workout: 4 }, max_calls: 5 }, deps, log: say }), /keeps what it has made, and its plan on disk has 3 photo\(s\) where the brief asks for 4/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B20 a batch presented by the gym's real coaches (2026-11-17): the videos are shared evenly between the coaches who can be filmed, the same on every run, or all given to the one the brief names; no invented presenter and no photo of the room are needed, and no picture is made for a talking video; each video ad says who presents, and the publish list carries it; a white-paper video never goes to a coach whose white top the paper cannot be told from; nobody ready is refused in words", { skip: !(await import("./presenter-video.mjs")).hasFfmpeg() && "ffmpeg is not installed" }, async () => {
  const dir = brandSetup();
  try {
    process.env.VIDEO_LIBRARY_DIR = join(dir, "video-library");
    const { addScript } = await import("./presenter-video.mjs"), { addSheetScript } = await import("./paper-video.mjs"), { setConsent } = await import("./coach-look.mjs");
    const { execFileSync } = await import("node:child_process");
    const { videoPlan, batchCoaches } = await import("./plan-offer-batch.mjs"), { keptAds } = await import("./meta-publish.mjs");
    // The gym presents with its coaches: no presenter is set, and the brief has no photo of the room.
    const profile = { ...JSON.parse(readFileSync(join(dir, "gym-profile.json"), "utf-8")), creative_defaults: { presents: "coaches" } };
    writeFileSync(join(dir, "gym-profile.json"), JSON.stringify(profile));
    const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
    const consent = { face: true, voice: true, by: "signed form", on: "2026-11-17" };
    const coach = (key, name, top) => { const sd = join(dir, "brand-assets", "video-samples", "starts", key); mkdirSync(sd, { recursive: true });
      const starts = ["video-01-4.2-close.jpg", "video-02-6.2-close.jpg"].map((n, i) => { writeFileSync(join(sd, n), Buffer.concat([PNG, Buffer.from([i, key.length])])); return { file: join("starts", key, n), sample: `video-0${i + 1}.mp4`, at: 4.2, framing: "close", spot: "on the turf lane", w: 900, clear: true }; });
      return { id: `coach-${key}`, name, status: "on", consent, frames: [], voice: { description: `the voice of ${name}, clear and warm`, by: "read" }, samples: [], starts, wears: { top, bottom: "black shorts", glasses: false } }; };
    writeFileSync(join(dir, "coaches.json"), JSON.stringify({ coaches: [coach("faye", "Faye", "white T-shirt"), coach("xena", "Xena", "black T-shirt")], uniform: { words: "STRONGER THAN YESTERDAY", logo: "a hexagon", by: "read" } }));
    const LINES = ["People in {AREA}, this one is for you. If you have wanted to get stronger and never knew where to start, keep watching.", "Test Gym's 12 Week Total Body Reset is built for exactly that. A coach beside you, and a plan that fits your week.", "If you are ready to feel stronger every day, now is your time. Click the link below and we'll be in touch!"];
    const s1 = addScript(dir, { lines: LINES, offer: BRIEF.offer }, { profile }), s2 = addScript(dir, { lines: [LINES[0], LINES[1], "If you are ready for more energy every day, now is your time. Click the link below and we'll be in touch!"], offer: BRIEF.offer }, { profile });
    addSheetScript(dir, { sheets: ["Do your work clothes feel tight?", "Live near {AREA}?", `Join our ${BRIEF.offer}`, "You get a coach beside you", "And a plan that fits your week", "Feel strong for everyday things", "Click the link below and we'll be in touch!"], offer: BRIEF.offer }, { profile });
    const brief = { ...BRIEF, batch_id: "with-coaches", real: [], generated: 0, max_calls: 0, locations: ["BISHAN"], videos: { presenter: 2 } };
    // The brief may name one coach, by id.
    assert.deepEqual(validateBrief({ ...brief, coach: "Xena" }).filter((e) => /coach/.test(e)), ["coach must be one of the gym's coaches (its id), or left out to share the videos between them"]);
    assert.deepEqual(validateBrief({ ...brief, coach: "coach-xena" }, { brandDir: dir }), []);
    // The plan: one coach each, the same on every look; no picture to make; one coach for all when the brief says so.
    const plan = videoPlan(dir, brief), names = plan.coaches.map((c) => c.name);
    assert.deepEqual([[...names].sort(), plan.images, videoPlan(dir, brief).coaches.map((c) => c.name), videoPlan(dir, { ...brief, coach: "coach-faye" }).coaches.map((c) => c.name)], [["Faye", "Xena"], 0, names, ["Faye", "Faye"]]);
    // White paper: only a coach the paper can be told from.
    assert.deepEqual(videoPlan(dir, { ...brief, videos: { presenter: 1, paper: 1 } }).coaches.map((c, i) => [i === 1 ? "paper" : "spoken", c.name])[1], ["paper", "Xena"]);
    assert.throws(() => videoPlan(dir, { ...brief, videos: { paper: 1 }, coach: "coach-faye" }), /Faye wears a white top in their samples: white paper cannot be told from it/);
    assert.deepEqual(batchCoaches(dir, brief, { creative_defaults: {} }, ["presenter", "presenter"], "x"), [null, null], "a gym that has not chosen its coaches keeps the invented presenter");
    // The run.
    const made = { image: 0, clip: [], same: 0 }, said = new Map(), logs = [], calls = [];
    const videoModels = {
      async image() { made.image++; throw new Error("no picture is made for a coach's talking video"); },
      async clip({ out, image, prompt, seconds }) { made.clip.push({ image, prompt }); said.set(out, prompt.match(/pace: "([^"]+)"/)[1]);
        execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `color=c=gray:s=180x320:r=24:d=${seconds}`, "-f", "lavfi", "-i", `sine=frequency=330:duration=${seconds - 2}`, "-af", `adelay=700|700,apad=whole_dur=${seconds}`, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-t", String(seconds), out]); },
      async watch(file) { return { spoken: said.get(file), lettering: [{ text: "STRONGER THAN YESTERDAY", on: "clothing" }], people: 1, lips_match_speech: true, faults: [], looks_real: 9 }; },
      async same() { made.same++; return { same_person: true, differences: [], shirt_changed: false, wall_changed: false }; },
    };
    const r = await runBatch({ brandDir: dir, brief, deps: { ...fakes(calls), browser, videoModels }, log: (m) => logs.push(m) });
    const ads = r.batch.ads;
    assert.deepEqual([made.image, made.clip.length, made.same, r.batch.failed, ads.length], [0, 6, 6, [], 2], logs.join(" | "));
    assert.deepEqual([ads.map((a) => a.video.coach.name).sort(), ads.map((a) => a.video.script_id).sort(), ads.every((a) => a.format === "presenter-video" && existsSync(join(dir, "outputs", brief.batch_id, a.video_file)))], [["Faye", "Xena"], [s1.id, s2.id].sort(), true]);
    assert.deepEqual(ads.map((a) => a.video.coach.name), names, "the plan's coach is the coach filmed");
    for (const a of ads) assert.ok(existsSync(join(dir, "video-clips", `${a.video.script_id}--${a.video.coach.id.replace("coach-", "")}`)) && !existsSync(join(dir, "video-clips", a.video.script_id)), "each coach's clips are their own");
    assert.ok(made.clip.every((c) => /a real coach at this gym/.test(c.prompt) && /in this voice — the voice of (Xena|Faye), clear and warm —/.test(c.prompt) && /STRONGER THAN YESTERDAY/.test(c.prompt)));
    assert.ok(logs.some((l) => /presenter video from script .* — (Xena|Faye) presents/.test(l)), logs.join(" | "));
    assert.deepEqual(keptAds(join(dir, "outputs", brief.batch_id)).map((a) => a.video_coach).sort(), ["Faye", "Xena"], "the publish list says who presents");
    // A second run films nothing.
    const before = made.clip.length; await runBatch({ brandDir: dir, brief, deps: { ...fakes(calls), browser, videoModels }, log: () => {} }); assert.equal(made.clip.length, before);
    // Consent taken back: that coach is in no new video; nobody left is said in words.
    setConsent(dir, "coach-faye", { face: false, voice: false, by: "message: please stop" });
    assert.deepEqual(videoPlan(dir, brief).coaches.map((c) => c.name), ["Xena", "Xena"]);
    setConsent(dir, "coach-xena", { face: false, voice: false, by: "message: please stop" });
    assert.throws(() => videoPlan(dir, { ...brief, batch_id: "nobody" }), /no coach can be filmed yet — Faye has not consented to videos in their likeness; Xena has not consented to videos in their likeness/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B21 the filming stops early when Google keeps refusing (2026-11-22: F45 Xinyi's first run went through 13 videos, each one's closing refused in turn): each video's closing cut is asked for first, so a refused video costs nothing; three videos in a row refused outright and the videos left are not filmed, each named with why and what to change; the batch ends in words", { skip: !(await import("./presenter-video.mjs")).hasFfmpeg() && "ffmpeg is not installed" }, async () => {
  const dir = brandSetup();
  try {
    await realPhotos(dir);
    process.env.VIDEO_LIBRARY_DIR = join(dir, "video-library");
    const { addScript } = await import("./presenter-video.mjs");
    const { REFUSALS_STOP } = await import("./plan-offer-batch.mjs");
    const profile = { ...JSON.parse(readFileSync(join(dir, "gym-profile.json"), "utf-8")), creative_defaults: { presenter: { gender: "woman", age: 34 } } };
    writeFileSync(join(dir, "gym-profile.json"), JSON.stringify(profile));
    const brief = { ...BRIEF, batch_id: "refused-run", real: [], generated: 0, max_calls: 0, reference: "real/r1.png", locations: ["BISHAN"], videos: { presenter: 5 } };
    const OPEN = ["If your work clothes have been fitting tighter lately, keep watching.", "If the stairs leave you out of breath these days, this is for you.", "If you start to exercise and stop after two weeks, you are not alone.", "If you feel tired every day after lunch, this one is for you.", "If you want to keep up with your children at the weekend, listen to this."];
    for (const o of OPEN) addScript(dir, { lines: [`People in {AREA}, hello. ${o}`, "Test Gym's 12 Week Total Body Reset is built for exactly that. A coach beside you, and a plan that fits your week.", "If you are ready to feel stronger every day, now is your time. Click the link below and we'll be in touch!"], offer: brief.offer }, { profile });
    assert.equal(REFUSALS_STOP, 3);
    const asked = [], logs = [];
    const videoModels = {
      async image({ out }) { writeFileSync(out, readFileSync(join(dir, "brand-assets", "real", "r1.png"))); },
      async clip({ out, prompt }) { asked.push(/Click the link below/.test(prompt) ? "closing" : "other"); throw new Error('video failed (400): {"error":{"message":"Request blocked due to prohibited content guidelines.","code":"prohibited_content"}}'); },
      async watch() { throw new Error("nothing is watched: nothing was filmed"); },
    };
    await assert.rejects(runBatch({ brandDir: dir, brief, deps: { ...fakes([]), browser, videoModels }, log: (m) => logs.push(m) }), /no ad was made/);
    // Only closing cuts were asked for — three videos' worth — and never another line.
    assert.ok(asked.length > 0 && asked.every((x) => x === "closing"), JSON.stringify(asked));
    assert.ok(logs.some((l) => /■ the filming stopped: 3 videos in a row were refused by Google's video model\. The 2 left are not filmed\./.test(l)), logs.join("\n"));
    assert.equal(logs.filter((l) => /^⚑ v0[45] BISHAN: not filmed: Google's video model refused 3 videos in a row under its content rules, so the filming stopped before this one and nothing was spent on it\./.test(l)).length, 2, logs.join("\n"));
    assert.equal(logs.filter((l) => /^⚑ v0[123] BISHAN: line 3: refused by Google's video model .*The other 2 cuts were not filmed/.test(l)).length, 3, logs.join("\n"));
    const spend = JSON.parse(readFileSync(join(dir, "outputs", "refused-run", "video-spend.json"), "utf-8"));
    assert.equal(spend.seconds, 0, "a refused request films nothing");
  } finally { delete process.env.VIDEO_LIBRARY_DIR; rmSync(dir, { recursive: true, force: true }); }
});

test("B22 the owner's picks follow an ad a run renames (2026-12-02): a Keep or Exclude is kept by folder and a folder is named for its area, so a new name for an area used to leave every pick behind — the kept ads read as not looked at and the excluded ones came back. An area renamed in place is the same area; an ad whose look changed comes back to be looked at; nothing in the picks file is changed or removed", async () => {
  const ad = (folder, candidate, location, location_index, more = {}) => ({ folder, candidate, location, location_index, treatment: "t1", style: "s1", palette: "white", photos: [candidate.replace("c", "g")], ...more });
  const old = [ad("101-c01-bishan-t1-white", "c01", "BISHAN", 0), ad("102-c01-thomson-t1-white", "c01", "THOMSON", 1), ad("103-c02-bishan-t1-white", "c02", "BISHAN", 0), ad("104-c02-thomson-t1-white", "c02", "THOMSON", 1)];
  const picks = { "101-c01-bishan-t1-white": "keep", "102-c01-thomson-t1-white": "exclude", "103-c02-bishan-t1-white": "exclude" };
  // BISHAN becomes ANG MO KIO in place: its picks follow; THOMSON's folders did not change, so nothing is added for them.
  const now = [ad("101-c01-ang-mo-kio-t1-white", "c01", "ANG MO KIO", 0), ad("102-c01-thomson-t1-white", "c01", "THOMSON", 1), ad("103-c02-ang-mo-kio-t1-white", "c02", "ANG MO KIO", 0), ad("104-c02-thomson-t1-white", "c02", "THOMSON", 1)];
  assert.deepEqual(carriedPicks(old, now, picks), { ads: { "101-c01-ang-mo-kio-t1-white": "keep", "103-c02-ang-mo-kio-t1-white": "exclude" }, carried: 2, renamed: { bishan: "ang mo kio" } });
  // A renumbering alone (an earlier look failed, so the numbers moved up): the same ad, the same pick.
  assert.deepEqual(carriedPicks(old, [ad("101-c02-bishan-t1-white", "c02", "BISHAN", 0), ad("102-c02-thomson-t1-white", "c02", "THOMSON", 1)], picks).ads, { "101-c02-bishan-t1-white": "exclude" });
  // A look that changed is another picture: it comes back to be looked at.
  assert.equal(carriedPicks(old, [ad("101-c01-ang-mo-kio-t3-white", "c01", "ANG MO KIO", 0, { treatment: "t3" }), ad("102-c01-thomson-t1-white", "c01", "THOMSON", 1)], picks).carried, 0);
  // An area taken off the list and another kept is no rename: BISHAN's picks never land on THOMSON's ads. Two swapped are still themselves.
  assert.deepEqual(carriedPicks(old, [ad("101-c01-thomson-t1-white", "c01", "THOMSON", 0), ad("102-c02-thomson-t1-white", "c02", "THOMSON", 0)], picks), { ads: { "101-c01-thomson-t1-white": "exclude" }, carried: 1, renamed: {} });
  assert.deepEqual(carriedPicks(old, [ad("101-c01-thomson-t1-white", "c01", "THOMSON", 0), ad("102-c01-bishan-t1-white", "c01", "BISHAN", 1)], picks), { ads: { "101-c01-thomson-t1-white": "exclude", "102-c01-bishan-t1-white": "keep" }, carried: 2, renamed: {} });
  // A pick already on the new folder stands; no picks, nothing to do.
  assert.equal(carriedPicks(old, now, { ...picks, "101-c01-ang-mo-kio-t1-white": "exclude" }).ads["101-c01-ang-mo-kio-t1-white"], undefined);
  assert.equal(carriedPicks(old, now, {}).carried, 0);

  // A real re-render with one area's new name: the run itself carries them, and says so.
  const dir = brandSetup();
  try {
    await realPhotos(dir);
    const deps = { ...fakes([]), browser }, out = join(dir, "outputs", "test-batch");
    const first = await runBatch({ brandDir: dir, brief: BRIEF, deps, log: () => {} });
    const [l0, l1] = BRIEF.locations, at = (l) => first.batch.ads.filter((a) => a.location === l).map((a) => a.folder);
    const mine = { [at(l0)[0]]: "keep", [at(l0)[1]]: "exclude", [at(l0)[2]]: "exclude", [at(l1)[0]]: "exclude", [at(l1)[1]]: "keep" };
    writeFileSync(join(out, "review.json"), JSON.stringify({ ads: mine, photos: { g01: "exclude" }, updated: "2026-12-01T00:00:00.000Z" }));
    const said = [], again = await runBatch({ brandDir: dir, brief: { ...BRIEF, locations: ["NEW TOWN", l1] }, renderOnly: true, deps, log: (m) => said.push(m) });
    const now2 = (l) => again.batch.ads.filter((a) => a.location === l).map((a) => a.folder), rv = JSON.parse(readFileSync(join(out, "review.json"), "utf-8"));
    assert.equal(again.batch.ads.length, first.batch.ads.length);
    assert.ok(now2("NEW TOWN").every((f) => /new-town/.test(f)) && !now2("NEW TOWN").some((f) => at(l0).includes(f)), "the area's ads have new folders");
    assert.deepEqual([rv.ads[now2("NEW TOWN")[0]], rv.ads[now2("NEW TOWN")[1]], rv.ads[now2("NEW TOWN")[2]], rv.ads[now2("NEW TOWN")[3]]], ["keep", "exclude", "exclude", undefined], "each pick is on the renamed ad; an ad not looked at is still not looked at");
    assert.deepEqual([rv.ads[at(l1)[0]], rv.ads[at(l1)[1]], rv.photos], ["exclude", "keep", { g01: "exclude" }], "the other area's picks and the photo picks are as they were");
    assert.ok(said.includes("· your picks: 3 carried to the renamed ads (1 kept, 2 excluded)"), said.join("\n"));
    // The same words again: nothing to carry, nothing said, the file untouched.
    const stamp = rv.updated, quiet = [];
    await runBatch({ brandDir: dir, brief: { ...BRIEF, locations: ["NEW TOWN", l1] }, renderOnly: true, deps, log: (m) => quiet.push(m) });
    assert.equal(JSON.parse(readFileSync(join(out, "review.json"), "utf-8")).updated, stamp);
    assert.ok(!quiet.some((m) => /your picks/.test(m)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
