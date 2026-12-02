#!/usr/bin/env node
/**
 * client-config.mjs — Load, merge and validate a gym client's declared configuration.
 *
 * The pipeline used to carry client knowledge in prose (brand-dna.md) and in conversation,
 * which meant every campaign re-asked the same questions and nothing was enforceable.
 * This module makes the client DATA:
 *
 *   brands/{gym}/gym-profile.json          stable identity, brand lock, targeting defaults
 *   brands/{gym}/offers/{offer}.json       one per campaign — the thing being sold
 *   brands/{gym}/.resolved/{offer}.json    generated: the deep-merged, validated brief
 *
 * Phases 2 (prompts), 4 (copy) and 5 (campaign) all read the resolved file, so they cannot
 * disagree about price, CTA, colours or targeting.
 *
 * Usage:
 *   node skills/references/client-config.mjs --gym ironhaus --offer 6wk-challenge
 *   node skills/references/client-config.mjs --gym ironhaus --init          # scaffold starters
 *   node skills/references/client-config.mjs --gym ironhaus --offer x --json # print resolved
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from "fs";
import { join, resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { parseArgs } from "util";
import { loadCatalogue, validateInputs, LOOKS, isWholeCountry, WHOLE_COUNTRY_WHY } from "./render-composites.mjs";
import { SCENE_FORMATS, DEFAULT_MIX, mixProblems, standingMix } from "./scene-library.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

// ── Enums the rest of the pipeline already depends on ────────────────────────
// CTA values must match Ads Uploader exactly (ad-copy-builder/references/csv-format.md).
export const CTA_ENUM = [
  "LEARN_MORE", "SHOP_NOW", "SIGN_UP", "GET_QUOTE",
  "BOOK_NOW", "CONTACT_US", "GET_STARTED", "APPLY_NOW",
];

export const OFFER_TYPES = [
  "challenge", "trial", "intro_pack", "membership",
  "pt_package", "class_pass", "free_session", "referral",
];

export const PRICE_QUALIFIERS = ["one-time", "from", "as_low_as", "per_month", "per_session"];

// ── Small helpers ────────────────────────────────────────────────────────────
const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);

/** Deep merge: `patch` wins. Arrays replace rather than concatenate — a targeting
 *  override that lists two interests means exactly those two, not defaults plus two. */
export function deepMerge(base, patch) {
  if (!isObj(base) || !isObj(patch)) return patch === undefined ? base : patch;
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    out[k] = isObj(v) && isObj(base[k]) ? deepMerge(base[k], v) : v;
  }
  return out;
}

const readJson = (path, label) => {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch (e) {
    throw new Error(`${label} is not valid JSON (${path}): ${e.message}`);
  }
};

const get = (obj, path) => path.split(".").reduce((o, k) => (o == null ? o : o[k]), obj);

// Em dashes break the Ads Uploader importer (ad-copy-builder/SKILL.md bans them outright),
// so they must never reach a field that ends up in a campaign/adset/ad name.
const hasEmDash = (s) => typeof s === "string" && /[—–]/.test(s);

// ── Validation ───────────────────────────────────────────────────────────────
function validate(profile, offer, resolved, gymDir) {
  const errors = [];
  const warnings = [];
  const E = (m) => errors.push(m);
  const W = (m) => warnings.push(m);

  // --- profile: identity ---
  if (!profile) return { errors: ["gym-profile.json not found"], warnings };
  for (const f of ["gym_id", "gym_abbr", "display_name"]) {
    if (!get(profile, f)) E(`gym-profile.json: missing required field "${f}"`);
  }
  if (profile.gym_abbr && !/^[A-Z]{2,4}$/.test(profile.gym_abbr)) {
    E(`gym-profile.json: gym_abbr "${profile.gym_abbr}" must be 2-4 uppercase letters (used in Ad Name)`);
  }

  // --- profile: locale. Singapore is the default market; anything else must be deliberate. ---
  const currency = get(profile, "locale.currency");
  if (!currency) E('gym-profile.json: missing "locale.currency"');
  else { const cr = countryRules(get(profile, "locale.country")); if (cr.currency && currency !== cr.currency && !profile.locale.non_sg_intentional) W(`gym-profile.json: locale.currency is "${currency}" but ${cr.name} uses ${cr.currency}`); }
  if (!get(profile, "locale.timezone")) W(`gym-profile.json: no "locale.timezone" — defaulting to ${countryRules(get(profile, "locale.country")).timezone || "Asia/Singapore"}`);

  // --- profile: locations. Radius targeting is the whole game for a gym. ---
  const locations = profile.locations || [];
  if (!locations.length) E("gym-profile.json: at least one entry in \"locations\" is required (radius targeting needs a pin)");
  locations.forEach((loc, i) => {
    if (!loc.postal_code) E(`gym-profile.json: locations[${i}] ("${loc.label || "unnamed"}") has no postal_code`);
    if (loc.lat == null || loc.lng == null) W(`gym-profile.json: locations[${i}] has no lat/lng — radius targeting will need manual pin placement`);
  });

  // --- offer ---
  if (!offer) return { errors: [...errors, "offer file not found"], warnings };
  if (!offer.offer_id) E('offer: missing "offer_id"');
  if (!offer.name) E('offer: missing "name"');
  if (!OFFER_TYPES.includes(offer.offer_type)) {
    E(`offer: offer_type "${offer.offer_type}" is not one of ${OFFER_TYPES.join(", ")}`);
  }

  // --- offer: price. `display` is the exact string writers must use — never re-derive it. ---
  const price = offer.price || {};
  // Some clients deliberately keep price out of the creative and qualify on the form instead.
  // display_in_ads:false makes price.display optional AND bans price from generated copy.
  const showsPrice = price.display_in_ads !== false;
  if (showsPrice && !price.display) {
    E('offer: missing "price.display" — the exact price string ad copy must use. If price is deliberately kept out of the ads, set price.display_in_ads = false');
  }
  if (!showsPrice && price.display) {
    W('offer: price.display_in_ads is false but price.display is set — copy generation will ignore it');
  }
  if (price.currency && currency && price.currency !== currency) {
    E(`offer: price.currency "${price.currency}" disagrees with gym locale.currency "${currency}"`);
  }
  if (price.qualifier && !PRICE_QUALIFIERS.includes(price.qualifier)) {
    E(`offer: price.qualifier "${price.qualifier}" is not one of ${PRICE_QUALIFIERS.join(", ")}`);
  }
  // SG advertisers must be unambiguous about GST in a displayed price.
  if (showsPrice && !price.gst_treatment) W('offer: no "price.gst_treatment" — SG ads showing a price should state whether it includes GST');
  if (price.compare_at && !price.compare_at.basis) {
    W('offer: price.compare_at has no "basis" — a struck-through price needs a defensible derivation');
  }

  // --- offer: compliance gates. These mirror ad-copy-builder/references/compliance.md. ---
  const g = offer.guarantee || {};
  if (g.outcome_guarantee === true) {
    E('offer: guarantee.outcome_guarantee must be false — outcome guarantees are banned for fitness (compliance.md)');
  }
  if (g.posture && g.posture !== "none" && !g.text) {
    E(`offer: guarantee.posture is "${g.posture}" but guarantee.text is empty`);
  }
  const sc = offer.scarcity || {};
  if (sc.honest === false) {
    E('offer: scarcity.honest is false — fabricated urgency is not shippable. Remove the scarcity block or make it real');
  }
  if (sc.type === "capacity") {
    // "Only N spots left" is only shippable if there is a real N behind it.
    const cap = get(offer, "mechanics.capacity") || {};
    if (cap.limited !== true) E('offer: scarcity.type is "capacity" but mechanics.capacity.limited is not true');
    if (!(cap.spots > 0)) E('offer: scarcity.type is "capacity" but mechanics.capacity.spots is not a positive number');
    if (cap.claim_verifiable !== true) E('offer: scarcity.type is "capacity" but mechanics.capacity.claim_verifiable is not true');
  }
  if (sc.type === "deadline" && !sc.signup_deadline) {
    E('offer: scarcity.type is "deadline" but scarcity.signup_deadline is not set');
  }
  if (sc.type === "cohort_start" && !sc.cohort_start_date) {
    E('offer: scarcity.type is "cohort_start" but scarcity.cohort_start_date is not set');
  }
  for (const [f, v] of [["signup_deadline", sc.signup_deadline], ["cohort_start_date", sc.cohort_start_date]]) {
    if (v && Number.isNaN(Date.parse(v))) E(`offer: scarcity.${f} "${v}" is not a parseable date`);
    else if (v && Date.parse(v) < Date.now()) W(`offer: scarcity.${f} "${v}" is in the past`);
  }

  // --- offer: destination ---
  const dest = offer.destination || {};
  const FLOWS = ["leadgen_form", "calendly", "whatsapp", "form", "phone", "website"];
  if (dest.booking_flow && !FLOWS.includes(dest.booking_flow)) {
    E(`offer: destination.booking_flow "${dest.booking_flow}" is not one of ${FLOWS.join(", ")}`);
  }
  // A Meta instant form is the destination — there is no landing page to validate.
  const isLeadForm = dest.booking_flow === "leadgen_form";
  if (isLeadForm) {
    if (!dest.lead_form_name) {
      E('offer: booking_flow is "leadgen_form" but destination.lead_form_name is not set (the instant form to attach in Ads Manager)');
    }
    if (dest.landing_url) W('offer: booking_flow is "leadgen_form" — destination.landing_url is ignored');
  } else if (!dest.landing_url) {
    E('offer: missing "destination.landing_url" (or set destination.booking_flow = "leadgen_form")');
  } else {
    try {
      const u = new URL(dest.landing_url);
      if (u.protocol !== "https:") W(`offer: destination.landing_url is not https (${u.protocol})`);
    } catch {
      E(`offer: destination.landing_url "${dest.landing_url}" is not a valid URL`);
    }
  }
  if (!CTA_ENUM.includes(dest.primary_cta)) {
    E(`offer: destination.primary_cta "${dest.primary_cta}" is not an Ads Uploader CTA (${CTA_ENUM.join(", ")})`);
  }

  // --- naming safety: em dashes break the importer ---
  for (const [label, val] of [
    ["gym_profile.display_name", profile.display_name],
    ["offer.name", offer.name],
    ["offer.offer_id", offer.offer_id],
  ]) {
    if (hasEmDash(val)) E(`${label} contains an em/en dash — these break the Ads Uploader import. Use a plain hyphen.`);
  }

  // --- brand lock ---
  const lock = profile.brand_lock || {};
  const colors = lock.colors || {};
  const hexes = Object.entries(colors)
    .filter(([, v]) => isObj(v) && v.hex)
    .map(([k, v]) => [k, v.hex]);
  if (!hexes.length) W("gym-profile.json: brand_lock.colors is empty — Phase 2 will fall back to scraped colours");
  for (const [k, hex] of hexes) {
    if (!/^#[0-9A-Fa-f]{6}$/.test(hex)) E(`gym-profile.json: brand_lock.colors.${k}.hex "${hex}" is not a 6-digit hex`);
  }
  const logo = lock.logo || {};
  if (logo.always_include_as_reference && !logo.files?.primary) {
    E("gym-profile.json: brand_lock.logo.always_include_as_reference is true but logo.files.primary is unset");
  }
  if (logo.files?.primary) {
    // Logo paths are relative to the reference-image root, the same way a prompt's
    // reference_images are — not to the brand folder.
    const roots = ["brand-assets", "reference-images", "product-images"];
    const tried = roots.map((r) => join(gymDir, r, logo.files.primary));
    if (!tried.some((t) => existsSync(t)) && !existsSync(join(gymDir, logo.files.primary))) {
      E(`gym-profile.json: brand_lock.logo.files.primary "${logo.files.primary}" not found under ${gymDir}/{${roots.join(",")}}/`);
    }
  }

  // --- reference images: the pipeline cannot generate without them ---
  const refDirs = ["brand-assets", "reference-images", "product-images"].map((d) => join(gymDir, d));
  const found = refDirs.find((d) => existsSync(d));
  if (!found) {
    W(`no reference-image folder yet (looked for brand-assets/, reference-images/, product-images/ in ${gymDir}) — image generation will fail until real photos are added`);
  }

  // --- creative: looks a client has switched off for the offer-first creative (assign-variants.mjs) ---
  const creative = profile.creative || {};
  const cat = loadCatalogue();
  for (const [k, known] of [["exclude_layouts", cat.treatments.treatments], ["exclude_styles", cat.styles.styles], ["exclude_palettes", cat.palettes.palettes]]) {
    if (creative[k] == null) continue;
    if (!Array.isArray(creative[k])) { E(`gym-profile.json: creative.${k} must be a list`); continue; }
    for (const id of creative[k]) if (!known[id]) E(`gym-profile.json: creative.${k} names "${id}", which is not in the catalogue (${Object.keys(known).join(", ")})`);
  }

  // --- targeting ---
  const tg = resolved.targeting || {};
  const dem = tg.demographics || {};
  if (dem.age_min != null && dem.age_max != null && dem.age_min > dem.age_max) {
    E(`targeting: demographics.age_min (${dem.age_min}) is greater than age_max (${dem.age_max})`);
  }
  if (dem.age_min != null && dem.age_min < 18) {
    E(`targeting: demographics.age_min is ${dem.age_min}; Meta requires 18+ for this category`);
  }
  const budget = get(resolved, "campaign.budget") || {};
  if (budget.amount != null && !(budget.amount > 0)) E("campaign.budget.amount must be greater than 0");
  if (budget.currency && currency && budget.currency !== currency) {
    E(`campaign.budget.currency "${budget.currency}" disagrees with locale.currency "${currency}"`);
  }
  if (isLeadForm) {
    const obj = get(resolved, "campaign.objective");
    if (obj && obj !== "OUTCOME_LEADS") {
      E(`campaign.objective is "${obj}" but the destination is a Meta instant form — that requires OUTCOME_LEADS`);
    }
    const goal = get(resolved, "targeting.optimization.goal");
    if (goal === "OFFSITE_CONVERSIONS") {
      E('targeting.optimization.goal is OFFSITE_CONVERSIONS but there is no website to convert on — use LEAD_GENERATION for an instant form');
    }
  }
  if (get(resolved, "campaign.status_on_create") && resolved.campaign.status_on_create !== "PAUSED") {
    E('campaign.status_on_create must be "PAUSED" — ads are always reviewed before going live');
  }

  return { errors, warnings };
}

// ── Gym profiles (schema 3) ──────────────────────────────────────────────────
// A gym's profile is filled in once and remembered: identity and premises, brand and photography,
// the defaults the Generate Creatives screen opens with, the Meta ids for publishing later. Schema 3 only adds
// to 1 and 2 (creative_defaults, meta_assets.business_id / lead_form_id), so older profiles still load.

export const PROFILE_SCHEMA = 3;
const MAX_LOCATION_CALLOUTS = 4; // plan-offer-batch MAX_LOCATIONS: one version of every ad per location
/** What the Generate Creatives screen opens with when a profile says nothing. The offer is never among them. */
/**
 * The most a batch makes (2026-11-16, the owner: "make it such that I can generate more than 12 static creatives at
 * once"): `MAX_PHOTOS` new photos, and `MAX_CALLS_CAP` image calls over the batch's whole life (re-runs replace
 * failed photos from what is left). They were 12 and 40, set while the pipeline was unproven; every figure is still
 * said before a run is confirmed. A real, a card or a video is not a new photo.
 */
// The owner again the next day: "make the default amount of static creatives we create to be 30 … and the maximum to be 50". 150 calls is 50 photos at three tries.
export const MAX_PHOTOS = 50, MAX_CALLS_CAP = 150;
export const CREATIVE_DEFAULTS = { locations: [], audiences: [], real_photos: [], generated: 30, looks_per_photo: 2, attempts: 2, max_calls: null, spread: true, palettes: "reference", image_model: "pro", look: "reference", ratio: "4x5" }; // no `format`: a gym that has chosen no kind takes the standing mix (half workout, half studio portraits)
/** The ages in a batch's photos when the owner sets none on the form: 25 to 45, for every gym (the owner's rule, 2026-12-02; before, the gym's ad-set ages, 25–60 for most). */
export const PHOTO_AGES = Object.freeze([25, 45]);
/** The feed ad's shape: square, or 4:5 (taller in the feed; what F45 Jurong West's running ads use). Stories are always 9:16. */
// The feed ad's shape. One only since 2026-11-10 (the owner's rule): every feed ad is 4:5 and its Stories version 9:16;
// the square is no longer made. A batch made at 1:1 before that keeps its shape (LEGACY_RATIOS, madeShape in plan-offer-batch).
export const FEED_RATIOS = ["4x5"];
/** A gym's default mix of formats, in shares that sum to 100: its own (`creative_defaults.mix`), else all of its one
 *  format (`creative_defaults.format`, Phase 3), else the standing default — half workout, half studio portraits — over
 *  the kinds the gym has approved scenes for (`has`, when the caller knows them). */
export const mixOf = (profile, { has = null } = {}) => { const cd = profile?.creative_defaults || {}; return cd.mix && !mixProblems(cd.mix).length ? cd.mix : SCENE_FORMATS[cd.format] ? { [cd.format]: 100 } : standingMix(has); };
export const LEGACY_RATIOS = ["1x1"];
/**
 * The image model a gym's new photos are made with (batch photos and Stories). Pro by default since the
 * Flash vs Pro test (2026-09-27: 5 of 5 passed the checks first time against 3 of 5, sharper and better lit);
 * Flash is cheaper and faster. The clean-up edit of real photos keeps its own model.
 */
export const IMAGE_MODELS = Object.freeze({ pro: "gemini-3-pro-image-preview", flash: "gemini-3.1-flash-image-preview" });
/**
 * Who presents a gym's talking-to-camera videos (2026-11-12): an invented person who never claims to be staff or a
 * member — a woman or a man, about what age, and any look the owner writes. A gym's own choice, and nothing is made
 * until it is set (Sculpt Society has no female coaches: a woman presenting there would mislead).
 */
/**
 * Who presents a gym's videos (2026-11-17): the invented presenter (as every gym had) or the gym's own real coaches
 * (coach-look.mjs: named by the owner, consent on file, pictures cut from the gym's sample videos).
 */
/**
 * A gym's own wording (2026-11-22, F45 Xinyi: the owner corrected the same phrases on twelve videos, and the
 * corrections were kept nowhere a drafter reads). `brand_lock.voice.say_instead`: lines "avoid => say" — what this gym
 * never says and what it says in its place ("一對一諮詢 => 獨一無二的教練諮詢"); a line ending "[spoken]" holds for
 * words said aloud only (a video script, never a sheet or written copy). Told to every drafter, enforced by every
 * check: a script, a sheet or a copy that says an avoided phrase needs an edit. `brand_lock.voice.name_in_ads`: how
 * the gym is named in what an ad says ("F45信義"), where it is not the profile's display name.
 */
const SAY_LINE = /^(.+?)\s*(?:=>|->|→)\s*(.+?)(\s*\[spoken\])?$/i;
export const SAY_INSTEAD_MAX = 60;
export function parseSayLine(line) {
  const m = String(line ?? "").trim().match(SAY_LINE);
  return m ? { avoid: m[1].trim(), say: m[2].trim(), spoken: !!m[3] } : null;
}
export const sayLine = (r) => `${r.avoid} => ${r.say}${r.spoken ? " [spoken]" : ""}`;
export function sayInsteadProblems(list) {
  if (list == null) return [];
  if (!Array.isArray(list)) return ["say_instead is a list of lines, each \"what is never said => what is said instead\""];
  const errs = [], seen = new Set();
  if (list.length > SAY_INSTEAD_MAX) errs.push(`say_instead holds at most ${SAY_INSTEAD_MAX} lines`);
  list.forEach((l, i) => {
    const r = parseSayLine(l);
    if (typeof l !== "string" || !r) return errs.push(`say_instead line ${i + 1} ("${String(l).slice(0, 40)}") is not "what is never said => what is said instead"`);
    if (r.avoid.length < 2 || r.avoid.length > 60 || r.say.length < 1 || r.say.length > 80) errs.push(`say_instead line ${i + 1}: the phrase is 2 to 60 characters and what is said instead 1 to 80`);
    else if (r.say.toLowerCase().includes(r.avoid.toLowerCase())) errs.push(`say_instead line ${i + 1}: what is said instead ("${r.say}") still holds the phrase that is never said ("${r.avoid}")`);
    const k = r.avoid.toLowerCase(); if (seen.has(k)) errs.push(`say_instead line ${i + 1}: "${r.avoid}" is listed twice`); seen.add(k);
  });
  return errs;
}
/** The gym's rules as { avoid, say, spoken }; `spoken: false` leaves out the ones that hold for speech only. */
export const sayInstead = (profile, { spoken = true } = {}) => (profile?.brand_lock?.voice?.say_instead || []).map(parseSayLine).filter(Boolean).filter((r) => spoken || !r.spoken);
const hasPhrase = (text, phrase) => (/[\u3400-\u9fff]/.test(phrase) ? String(text).includes(phrase) : new RegExp(`(?<![A-Za-z0-9])${phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+")}(?![A-Za-z0-9])`, "i").test(String(text)));
/** The avoided phrases a text says: [{ avoid, say }]. `spoken`: the text is said aloud (a video script). */
export const wordingHits = (text, profile, { spoken = false } = {}) => sayInstead(profile, { spoken }).filter((r) => hasPhrase(text, r.avoid));
export const wordingWhy = (r) => `says "${r.avoid}": at this gym it is "${r.say}"`;
/** The rules as a drafter is told them; an empty string when the gym has none. */
export function wordingRule(profile, { spoken = false } = {}) {
  const rules = sayInstead(profile, { spoken });
  return rules.length ? `THIS GYM'S OWN WORDING, the owner's rulings — never write the phrase on the left; where its meaning is wanted, write the one on the right, exactly:\n${rules.map((r) => `- never "${r.avoid}" → "${r.say}"`).join("\n")}` : "";
}
/**
 * What an edit changed, as rules the owner may want kept ("when you edit a draft, the app offers to make that edit a
 * rule"): for each line that changed, the words taken out and the words put in their place — [{ avoid, say }]. Only a
 * short swap is offered (a phrase for a phrase), never a rewritten line, and never one the gym already has.
 */
const TOKENS = /[A-Za-z0-9']+|[\u3400-\u9fff\uf900-\ufaff]|[^\sA-Za-z0-9\u3400-\u9fff\uf900-\ufaff]/g;
const joinTokens = (ts) => ts.reduce((out, t, i) => out + (i && /[A-Za-z0-9']$/.test(ts[i - 1]) && /^[A-Za-z0-9']/.test(t) ? " " : "") + t, "");
export function wordingSuggestions(before = [], after = [], profile = {}) {
  const have = new Set(sayInstead(profile).map((r) => r.avoid.toLowerCase())), out = [], seen = new Set();
  for (let i = 0; i < Math.min(before.length, after.length); i++) {
    const a = String(before[i] ?? "").match(TOKENS) || [], b = String(after[i] ?? "").match(TOKENS) || [];
    if (a.join("\u0001") === b.join("\u0001")) continue;
    let p = 0; while (p < a.length && p < b.length && a[p] === b[p]) p++;
    let q = 0; while (q < a.length - p && q < b.length - p && a[a.length - 1 - q] === b[b.length - 1 - q]) q++;
    const strip = (t) => t.replace(/^[\s，。！？、；：,.!?;:～~…「」]+|[\s，。！？、；：,.!?;:～~…「」]+$/g, "");
    const avoid = strip(joinTokens(a.slice(p, a.length - q))), say = strip(joinTokens(b.slice(p, b.length - q)));
    const size = (t) => (/[\u3400-\u9fff]/.test(t) ? t.length : t.split(/\s+/).length * 4);
    // A line written afresh (nothing kept before or after the change) is a rewrite, not a swap of a phrase.
    const keptWords = [...a.slice(0, p), ...a.slice(a.length - q)].filter((t) => /[A-Za-z0-9\u3400-\u9fff\uf900-\ufaff]/.test(t)).length;   // punctuation alone kept is nothing kept
    if (keptWords === 0 || avoid.length < 2 || !say || size(avoid) > 24 || size(say) > 40 || say.toLowerCase().includes(avoid.toLowerCase())) continue;
    const k = avoid.toLowerCase(); if (have.has(k) || seen.has(k)) continue; seen.add(k);
    out.push({ avoid, say });
  }
  return out.slice(0, 3);
}
/**
 * The same offer for an edit to WRITTEN ad words (2026-11-28: a copy, a headline, a card's statement or timeline). An
 * edit that swaps a phrase for a phrase is offered back as a rule, where `before` and `after` are the text's fields
 * (each may run over several lines: lines are paired only where their number did not change). Never for a swap that
 * touches what is fixed on an ad — a placeholder ({AREA}, {BUTTON}), an area the ad names, or the offer's own words —
 * and never for one small word ("in" for "near"): as a rule it would flag nearly every sentence the gym writes.
 */
export function adWordSuggestions(before = [], after = [], profile = {}, { offer = "", areas = [] } = {}) {
  const lines = (s) => String(s ?? "").split(/\n/).map((l) => l.trim()).filter(Boolean), A = [], B = [];
  for (let i = 0; i < Math.min(before.length, after.length); i++) {
    if (before[i] == null || after[i] == null) continue;
    const a = lines(before[i]), b = lines(after[i]);
    if (a.length && a.length === b.length) { A.push(...a); B.push(...b); }
  }
  const offerWords = new Set((String(offer).toLowerCase().match(/[a-z0-9']+/g) || []).filter((w) => w.length >= 4)), offerHan = String(offer).replace(/[^\u3400-\u9fff]/g, "");
  const fixed = (text) => {
    const low = String(text).toLowerCase(), han = String(text).replace(/[^\u3400-\u9fff]/g, "");
    if (/[{}]/.test(text)) return true;
    // An area, spacing and signs aside (the words of a swap are joined without them: "Boat Quay&CBD").
    const squash = (v) => String(v || "").toLowerCase().replace(/[^a-z0-9\u3400-\u9fff]/g, ""), sq = squash(text);
    if (areas.some((x) => { const k = squash(x); return k.length >= 2 && (sq.includes(k) || (sq.length >= 3 && k.includes(sq))); })) return true;
    if ((low.match(/[a-z0-9']+/g) || []).some((w) => offerWords.has(w))) return true;
    for (let i = 0; i + 2 <= han.length; i++) if (offerHan.includes(han.slice(i, i + 2))) return true;
    return false;
  };
  // A phrase worth a rule: two words or more, one word of five letters or more, or two Chinese characters.
  const phrase = (text) => { const w = String(text).match(/[A-Za-z0-9']+/g) || []; return /[\u3400-\u9fff]/.test(text) ? String(text).replace(/[^\u3400-\u9fff]/g, "").length >= 2 : w.length >= 2 || (w[0] || "").length >= 5; };
  return wordingSuggestions(A, B, profile).filter((r) => phrase(r.avoid) && !fixed(r.avoid) && !fixed(r.say));
}
/** Add a rule to a profile (in place). Throws in words when the line is not a rule, or the list would break one. */
export function addSayInstead(profile, { avoid, say, spoken = false }) {
  const line = sayLine({ avoid: String(avoid ?? "").trim(), say: String(say ?? "").trim(), spoken: spoken === true });
  const list = [...(profile?.brand_lock?.voice?.say_instead || []), line], errs = sayInsteadProblems(list);
  if (errs.length) throw new Error(errs[errs.length - 1].replace(/^say_instead line \d+:? ?/, "this rule: "));
  ((profile.brand_lock ||= {}).voice ||= {}).say_instead = list;
  return line;
}
/** How the gym is named in what an ad says. */
export const nameInAds = (profile) => (typeof profile?.brand_lock?.voice?.name_in_ads === "string" && profile.brand_lock.voice.name_in_ads.trim()) || profile?.display_name || "the gym";
/**
 * The videos a gym's batch opens with (2026-11-22): `creative_defaults.videos { presenter, active, paper }` — whole
 * numbers, as a brief's (`active` is beside `presenter`, all three at most 20 together). Generate Creatives pre-fills them.
 */
export const DEFAULT_VIDEOS_MAX = 20;
export function defaultVideosProblems(v) {
  if (v == null) return [];
  if (typeof v !== "object" || Array.isArray(v)) return ["videos must say how many of each kind: presenter, active, paper"];
  const errs = [];
  for (const k of Object.keys(v)) if (!["presenter", "active", "paper"].includes(k)) errs.push(`videos.${k} is not a kind of video (presenter, active, paper)`);
  for (const k of ["presenter", "active", "paper"]) if (v[k] != null && !(Number.isInteger(v[k]) && v[k] >= 0 && v[k] <= DEFAULT_VIDEOS_MAX)) errs.push(`videos.${k} must be a whole number from 0 to ${DEFAULT_VIDEOS_MAX}`);
  if (!errs.length && (v.presenter || 0) + (v.active || 0) + (v.paper || 0) > DEFAULT_VIDEOS_MAX) errs.push(`videos: a batch makes at most ${DEFAULT_VIDEOS_MAX} in all`);
  return errs;
}
export const PRESENTS = ["invented", "coaches"];
export const presentsOf = (profile) => (profile?.creative_defaults?.presents === "coaches" ? "coaches" : "invented");
export const PRESENTER_GENDERS = ["woman", "man"];
export function presenterProblems(p) {
  if (p == null) return [];
  if (typeof p !== "object" || Array.isArray(p)) return ["presenter must say who presents: a gender, and optionally an age and a look"];
  const errs = [];
  if (!PRESENTER_GENDERS.includes(p.gender)) errs.push(`presenter.gender must be ${PRESENTER_GENDERS.join(" or ")}`);
  if (p.age != null && !(Number.isInteger(p.age) && p.age >= 20 && p.age <= 65)) errs.push("presenter.age must be a whole number from 20 to 65");
  if (p.look != null && (typeof p.look !== "string" || p.look.length > 200)) errs.push("presenter.look is a few words, up to 200 characters");
  return errs;
}
/**
 * The colour of the word being said in a gym's video captions (2026-11-17, BFIT: "make sure all captions also follow the
 * corporate orange color based on their style guide"): `creative_defaults.caption_accent`, a hex. None = the standard
 * warm yellow. The other words stay white with their dark outline, so the colour must read against that outline and
 * must not be white itself.
 */
const lumOf = (hex) => { const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
export function captionAccentProblems(hex) {
  if (hex == null) return [];
  if (typeof hex !== "string" || !/^#[0-9A-Fa-f]{6}$/.test(hex)) return ["caption_accent must be a colour as #RRGGBB (e.g. #D15334)"];
  const L = lumOf(hex);
  if ((L + 0.05) / 0.05 < 3) return ["caption_accent is too dark to read over a video: the captions sit on a dark outline, so the highlighted word needs a brighter colour"];
  if (1.05 / (L + 0.05) < 1.3) return ["caption_accent is nearly white: the highlighted word would look like the others"];
  return [];
}
/** Music under a gym's spoken videos (talking, with exercises): on unless the gym has switched it off (`creative_defaults.music_under_voice: false`). A white-paper video always has music when a track is ready. */
export const musicUnderVoice = (profile) => profile?.creative_defaults?.music_under_voice !== false;
export const captionAccentOf = (profile) => { const h = profile?.creative_defaults?.caption_accent; return typeof h === "string" && !captionAccentProblems(h).length ? h.toUpperCase() : null; };
export const imageModelFor = (profile) => IMAGE_MODELS[profile?.creative_defaults?.image_model] || IMAGE_MODELS[CREATIVE_DEFAULTS.image_model];
/** Which colour pairings a gym's ads draw from: the reference catalogue (the loud pairings the
 *  high-performing ads use), the gym's own brand colours, or both in the same spread. */
export const PALETTE_MODES = ["reference", "brand", "both"];

// ── Brand palettes ───────────────────────────────────────────────────────────
// The gym's colours as text pairings the renderer can use, built the way the reference palettes
// are written (a fill and an outline per line, a pill, a band, a divider). Three of them, so a
// "brand only" batch still has enough different palettes for two looks per photo. The renderer's
// contrast guard judges every line on the photo as it does for the catalogue's pairings.
const HEX = /^#[0-9A-Fa-f]{6}$/;
const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
const lum = (hex) => { const [r, g, b] = rgb(hex).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const sat = (hex) => { const c = rgb(hex), mx = Math.max(...c), mn = Math.min(...c); return mx === mn ? 0 : (mx - mn) / (1 - Math.abs(mx + mn - 1)); };
/** WCAG contrast ratio between two colours. */
export const contrast = (a, b) => { const [l1, l2] = [lum(a), lum(b)].sort((x, y) => y - x); return (l1 + 0.05) / (l2 + 0.05); };

/** The three roles the brand colours play on an ad: the pop (its most saturated colour), a light
 *  and a dark. A gym with one colour gets white and near-black for the other two. */
export function brandRoles(colors = {}) {
  const given = ["primary", "secondary", "accent"].map((k) => colors?.[k]?.hex).filter((h) => typeof h === "string" && HEX.test(h)).map((h) => h.toUpperCase());
  if (!given.length) return null;
  const pop = [...given].sort((a, b) => sat(b) - sat(a) || lum(a) - lum(b))[0];
  const rest = given.filter((h) => h !== pop);
  const light = rest.filter((h) => lum(h) >= 0.6).sort((a, b) => lum(b) - lum(a))[0] || "#FFFFFF";
  const dark = rest.filter((h) => lum(h) <= 0.15).sort((a, b) => lum(a) - lum(b))[0] || "#111111";
  return { pop, light, dark };
}

export function brandPalettes(profile) {
  const roles = brandRoles(profile?.brand_lock?.colors);
  if (!roles) return {};
  const { pop, light, dark } = roles;
  const shadow = "rgba(0,0,0,0.55)";
  const outlineFor = (fill) => (contrast(fill, light) >= contrast(fill, dark) ? light : dark);
  const line = (fill, outline = outlineFor(fill)) => ({ fill, outline, shadow });
  const onLight = contrast(pop, light) >= 3 ? pop : dark; // a pop that reads on the light colour, else the dark
  const seen_in = [`${profile?.display_name || "the gym"}'s brand colours`];
  return {
    brand: { seen_in, brand: true, blocks: { location: line(pop), audience: line(light, onLight), duration: line(light, onLight), offer_name: line(pop) }, pill: dark, band: dark, scrim: "#000000", divider: pop },
    "brand-light": { seen_in, brand: true, blocks: { location: line(light, dark), audience: line(light, dark), duration: line(light, dark), offer_name: line(light, dark) }, pill: onLight === pop ? pop : dark, band: dark, scrim: "#000000", divider: pop },
    "brand-bold": { seen_in, brand: true, blocks: { location: line(pop), audience: line(pop), duration: line(pop), offer_name: line(pop) }, pill: light, band: dark, scrim: "#000000", divider: light },
  };
}

/** The catalogue a gym's batches use: the reference palettes, its brand palettes, or both, by
 *  creative_defaults.palettes. Layouts and styles are the catalogue's own. */
export function catalogueFor(profile, catalogue = null, { look = null } = {}) {
  // The look family first (a batch's own, else the gym's default): the formula brings its own pairings, so the
  // brand-palette modes apply to the reference family only.
  const family = look || profile?.creative_defaults?.look || CREATIVE_DEFAULTS.look;
  catalogue = catalogue || loadCatalogue({ look: family });
  if (family !== "reference") return catalogue;
  const mode = profile?.creative_defaults?.palettes || CREATIVE_DEFAULTS.palettes;
  if (mode === "reference") return catalogue;
  const brand = brandPalettes(profile);
  if (!Object.keys(brand).length) throw new Error(`creative_defaults.palettes is "${mode}" but the profile has no brand colours (brand_lock.colors)`);
  const palettes = mode === "brand" ? brand : { ...catalogue.palettes.palettes, ...brand };
  return { ...catalogue, palettes: { ...catalogue.palettes, palettes } };
}
// Secret-bearing names (not an ad set's name_token) and what a Meta access token looks like.
const SECRET_KEY = /^(token|access_token|.*_access_token|.*_user_token|app_secret|client_secret|secret|password|api[_-]?key|apikey)$/i;
const SECRET_VALUE = /^(EAA[A-Za-z0-9]{30,}|AIza[0-9A-Za-z_-]{30,})$/;
// singapore_*: the verified advertiser identity Meta requires on every ad set delivering in Singapore (beneficiary and payer).
/** Meta's bid strategies, named as Ads Manager names them. */
/**
 * Countries a gym can be in (2026-10-07: F45 Xinyi is in Taipei, and every rule here had assumed Singapore).
 * The profile's `locale.country` picks the row; a country not listed gets `OTHER`: no map, any postal code.
 * `geocoder` names the free map the panel can place a postal code with (OneMap is Singapore's); elsewhere the
 * point comes from the Facebook Page or a Meta place. `people` is the starter's line for who is in the photos.
 */
export const COUNTRIES = Object.freeze({
  SG: { name: "Singapore", demonym: "Singaporean", postal: /^\d{6}$/, postal_hint: "6 digits", phone: "+65", geocoder: "onemap", lat: [1.1, 1.5], lng: [103.5, 104.2], currency: "SGD", timezone: "Asia/Singapore", languages: ["en_SG"], spelling: "en-SG", people: "Singaporean / SEA mix, real training clothes, ages 20-65", tone: "Singaporean English, no Americanisms." },
  TW: { name: "Taiwan", demonym: "Taiwanese", postal: /^\d{3}(\d{2,3})?$/, postal_hint: "3, 5 or 6 digits", phone: "+886", geocoder: null, lat: [21.5, 25.5], lng: [119.5, 122.5], currency: "TWD", timezone: "Asia/Taipei", languages: ["zh_TW"], spelling: "zh-TW", people: "Taiwanese, real training clothes, ages 25-55", tone: "Traditional Chinese as spoken in Taiwan." },
  MY: { name: "Malaysia", demonym: "Malaysian", postal: /^\d{5}$/, postal_hint: "5 digits", phone: "+60", geocoder: null, lat: [0.8, 7.5], lng: [99.5, 119.5], currency: "MYR", timezone: "Asia/Kuala_Lumpur", languages: ["en_MY"], spelling: "en-MY", people: "Malaysian, real training clothes, ages 20-60", tone: "Malaysian English." },
  OTHER: { name: null, demonym: null, postal: /^[A-Za-z0-9 -]{3,10}$/, postal_hint: "3 to 10 letters or digits", phone: null, geocoder: null, lat: null, lng: null, currency: null, timezone: null, languages: [], spelling: "", people: "Local members, real training clothes, ages 20-60", tone: "" },
});
/** The rules for a country code (the profile's `locale.country`); unknown or missing → OTHER. */
export const countryRules = (country) => COUNTRIES[String(country || "SG").toUpperCase()] || COUNTRIES.OTHER;
export const postalOk = (country, code) => countryRules(country).postal.test(String(code ?? ""));
export const profileCountry = (profile) => String(profile?.locale?.country || "SG").toUpperCase();

export const BID_STRATEGIES = { LOWEST_COST_WITHOUT_CAP: "Highest volume", COST_CAP: "Cost per result goal", LOWEST_COST_WITH_BID_CAP: "Bid cap" };
export const BUDGET_LEVELS = { adset: "Ad set budget", campaign: "Campaign budget (Advantage+ campaign budget)" };
export const GENDER_CHOICES = ["men", "women", "all"];
export const RADIUS_KM = { min: 1, max: 80 };
/** The gender an audience callout targets: the profile's own map first, then the words. */
/** Short names that stay in capitals when a callout is written in words (an acronym read letter by letter). A word of
 *  2–4 letters with no vowel is one by rule — CBD, AMK, JB, KL, MRT, HDB — and these are the exceptions with a vowel. */
export const KEEP_CAPS = ["AMK", "NUS", "NTU", "SMU", "SIM", "SUTD", "SIT", "SUSS", "SEA", "USA", "UK", "UAE"];
/** A callout in words, for copy and names: "ANG MO KIO" → "Ang Mo Kio", but "CBD" stays "CBD" (2026-10-10: Aether Athletics'
 *  copy read "Ladies in Cbd"). Chinese words are left as they are. */
export function titleCase(s) {
  return String(s || "").split(/(\s+)/).map((w) => {
    if (!/[a-z]/i.test(w)) return w;
    const letters = w.replace(/[^a-z]/gi, "");
    if (KEEP_CAPS.includes(letters.toUpperCase()) || (letters.length >= 2 && letters.length <= 4 && !/[aeiouy]/i.test(letters))) return w.toUpperCase();
    return w.toLowerCase().replace(/(^|[^a-z])([a-z])/g, (m, b, c) => b + c.toUpperCase());
  }).join("");
}

export function calloutGender(callout, profile = null) {
  const map = profile?.targeting_defaults?.demographics?.callout_genders || {};
  const key = Object.keys(map).find((k) => k.trim().toUpperCase() === String(callout || "").trim().toUpperCase());
  if (key && GENDER_CHOICES.includes(map[key])) return map[key];
  const a = String(callout || "");
  // English at word boundaries, Chinese anywhere (2026-10-07: "女性" had meant "all genders" on the ad set).
  const men = /\b(men|man|guys|dads?|fathers?|gents|males?)\b/i.test(a) || /男性|男生|男士|男人|男孩|男子|爸爸|老爸|兄弟|型男/.test(a);
  const women = /\b(ladies|women|woman|mums?|moms?|mothers?|girls|females?)\b/i.test(a) || /女性|女生|女士|女人|女孩|女子|媽媽|妈妈|姐妹|辣妹|辣台妹|人妻|姊妹/.test(a);
  return men && women ? "all" : men ? "men" : women ? "women" : "all";
}
/** The radius pin a location callout targets: the pin naming it, else the gym's first pin (a fallback the plan says so). */
export function pinFor(profile, callout) {
  const pins = profile?.targeting_defaults?.geo?.radius_pins || [];
  const want = String(callout || "").trim().toUpperCase();
  const own = want && pins.find((p) => (p.callouts || []).some((c) => String(c).trim().toUpperCase() === want));
  return own ? { pin: withPoint(profile, own), fallback: false } : pins[0] ? { pin: withPoint(profile, pins[0]), fallback: true } : { pin: null, fallback: true };
}
/**
 * A pin saved with a postal code and no point (the owner typed the code and never pressed Find — BFIT's first
 * publish was refused for it, 2026-10-04) takes the point of the gym's own location at that postal code.
 * The pin in the profile is not changed here; the panel's save writes the point in (fillPinPoints in ui/server.mjs).
 */
export function withPoint(profile, pin) {
  if (!pin || pinUsable(pin) || !pin.postal_code || !postalOk(profileCountry(profile), pin.postal_code)) return pin;
  const loc = (profile?.locations || []).find((l) => String(l?.postal_code || "") === String(pin.postal_code) && Number.isFinite(l.lat) && Number.isFinite(l.lng));
  return loc ? { ...pin, lat: loc.lat, lng: loc.lng, point_from: "the gym's location at this postal code" } : pin;
}
/** A typed point → { lat, lng } or null: "1.3522,103.8496", "(1.3522, 103.8496)", "1.3522 103.8496". */
export function parsePoint(text) {
  const m = String(text ?? "").trim().replace(/^[([]\s*|\s*[)\]]$/g, "").match(/^(-?\d{1,3}(?:\.\d+)?)\s*[,;\s]\s*(-?\d{1,3}(?:\.\d+)?)$/);
  if (!m || !/\./.test(m[0])) return null;
  const lat = Number(m[1]), lng = Number(m[2]);
  return Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : null;
}
/**
 * A pin saved with the gym's others (2026-11-22, Sculpt Society: the point its Bishan ad set was moved to in Ads Manager
 * was on no list — the Publish screen offered only the profile's own pins). Always added at the END (a campaign's
 * settings name a pin by its place in the list); the same Meta place, or the same point at the same radius, is not
 * added twice. `callout` with `always`: this pin serves that callout from now on (it leaves the pin that had it).
 * Changes the profile in place; throws in words. Returns the pin's index.
 */
export function addPinTo(profile, { label, lat, lng, place_key = "", place_name = "", radius_km, location_types, callout = null, always = false, source = "owner" }) {
  const geo = ((profile.targeting_defaults ||= {}).geo ||= {}), pins = (geo.radius_pins ||= []), key = String(place_key || ""), R = Number(radius_km);
  if (key ? !/^\d{5,20}$/.test(key) : !(Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180)) throw new Error("a pin is a Meta place, or a point: its latitude and longitude, like 1.3522, 103.8496");
  if (!(R >= RADIUS_KM.min && R <= RADIUS_KM.max)) throw new Error(`the radius is ${RADIUS_KM.min} to ${RADIUS_KM.max} km`);
  const near = (a, b) => Number.isFinite(a) && Math.abs(a - b) < 0.00005;
  let i = pins.findIndex((p) => (key ? String(p.place_key || "") === key && p.radius_km === R : !p.place_key && near(p.lat, lat) && near(p.lng, lng) && p.radius_km === R) && (!Array.isArray(location_types) || !location_types.length || [...(p.location_types || ["home", "recent"])].sort().join() === [...location_types].sort().join()));
  if (i < 0) { pins.push({ label: String(label || place_name || callout || "").trim().slice(0, 40) || `${lat.toFixed(4)}, ${lng.toFixed(4)}`, postal_code: "", lat: Number.isFinite(lat) ? lat : null, lng: Number.isFinite(lng) ? lng : null, radius_km: R, location_types: Array.isArray(location_types) && location_types.length ? location_types : ["home", "recent"], place_key: key, place_name: String(place_name || ""), callouts: [], source }); i = pins.length - 1; }
  if (always && callout) { const want = String(callout).trim().toUpperCase(); for (const p of pins) p.callouts = (p.callouts || []).filter((c) => String(c).trim().toUpperCase() !== want); pins[i].callouts.push(want); }
  return i;
}
/** Is this pin enough to target with: a Meta place, or a point on the map. */
export const pinUsable = (pin) => !!pin && (/^\d{5,20}$/.test(String(pin.place_key || "")) || (Number.isFinite(pin.lat) && Number.isFinite(pin.lng)));
export const META_ID = { ad_account_id: /^(act_)?\d{5,20}$/, page_id: /^\d{5,20}$/, instagram_user_id: /^\d{5,20}$/, instagram_actor_id: /^\d{5,20}$/, pixel_id: /^\d{5,20}$/, business_id: /^\d{5,20}$/, lead_form_id: /^\d{5,20}$/, taiwan_beneficiary_id: /^\d{5,20}$/, taiwan_payer_id: /^\d{5,20}$/, singapore_beneficiary_id: /^\d{5,20}$/, singapore_payer_id: /^\d{5,20}$/ };

/**
 * Format problems in a profile: what would make a saved profile wrong, not what leaves it unfinished
 * (profileCompleteness says what is missing). The panel refuses to save a profile with errors.
 */
export function validateProfile(profile, { gymDir = null } = {}) {
  const errors = [], warnings = [];
  if (!isObj(profile)) return { errors: ["the profile is not a JSON object"], warnings };
  // Access tokens live in .env or the keychain; a profile is shared and copied, so it holds ids only.
  const walk = (o, path) => {
    if (Array.isArray(o)) return o.forEach((v, i) => walk(v, `${path}[${i}]`));
    if (!isObj(o)) return;
    for (const [k, v] of Object.entries(o)) {
      const at = path ? `${path}.${k}` : k;
      if ((SECRET_KEY.test(k) && v != null && v !== "") || (typeof v === "string" && SECRET_VALUE.test(v))) errors.push(`${at}: tokens, secrets and passwords never go in a profile — they live in .env`);
      walk(v, at);
    }
  };
  walk(profile, "");
  if (profile.gym_abbr && !/^[A-Z]{2,4}$/.test(profile.gym_abbr)) errors.push(`abbreviation "${profile.gym_abbr}" must be 2-4 capital letters (it goes into ad names)`);
  for (const [label, v] of [["display name", profile.display_name], ["legal entity", profile.legal_entity]]) if (hasEmDash(v)) errors.push(`${label} contains an em/en dash, which breaks the Ads Uploader import — use a plain hyphen`);
  const currency = profile.locale?.currency, country = profileCountry(profile), cr = countryRules(country);
  if (profile.locale?.country && !/^[A-Za-z]{2}$/.test(String(profile.locale.country))) errors.push(`country "${profile.locale.country}" must be a two-letter code (SG, TW, MY…)`);
  if (currency && cr.currency && currency !== cr.currency && !profile.locale.non_sg_intentional) warnings.push(`currency is "${currency}" but ${cr.name} uses ${cr.currency}; the ad account's currency is what budgets are charged in`);
  if (profile.website && !/^https?:\/\/\S+\.\S+$/.test(profile.website)) errors.push(`website "${profile.website}" is not a web address (https://…)`);
  if (profile.locations != null && !Array.isArray(profile.locations)) errors.push("locations must be a list");
  (Array.isArray(profile.locations) ? profile.locations : []).forEach((l, i) => {
    const name = `location ${i + 1}${l?.label ? ` (${l.label})` : ""}`;
    if (l?.postal_code && !postalOk(country, l.postal_code)) errors.push(`${name}: postal code "${l.postal_code}" must be ${cr.postal_hint}${cr.name ? ` (${cr.name})` : ""}`);
    for (const k of ["lat", "lng"]) if (l?.[k] != null && l[k] !== "" && !Number.isFinite(l[k])) errors.push(`${name}: ${k} must be a number`);
    if (Number.isFinite(l?.lat) && cr.lat && (l.lat < cr.lat[0] || l.lat > cr.lat[1])) warnings.push(`${name}: latitude ${l.lat} is outside ${cr.name}`);
  });
  // The gym's own social accounts (read from its website; the Instagram handle is what the Instagram import asks Meta for).
  const social = profile.social;
  if (social != null && !isObj(social)) errors.push("social must be an object");
  if (isObj(social)) {
    if (social.instagram && !/^[a-z0-9._]{1,30}$/.test(String(social.instagram))) errors.push(`Instagram "${social.instagram}" is not a handle (letters, digits, dots and underscores, no @)`);
    if (social.facebook && !/^https:\/\/(www\.)?facebook\.com\/\S+$/.test(String(social.facebook))) errors.push(`Facebook "${social.facebook}" is not a Facebook Page address`);
  }
  for (const e of sayInsteadProblems(profile.brand_lock?.voice?.say_instead)) errors.push(`brand_lock.voice.${e}`);
  { const n = profile.brand_lock?.voice?.name_in_ads; if (n != null && n !== "" && (typeof n !== "string" || n.length > 60 || /[\r\n]/.test(n))) errors.push("brand_lock.voice.name_in_ads is the gym's name as an ad says it: one line, up to 60 characters"); }
  for (const [k, v] of Object.entries(profile.brand_lock?.colors || {})) {
    if (isObj(v) && v.hex && !/^#[0-9A-Fa-f]{6}$/.test(v.hex)) errors.push(`colour ${k}: "${v.hex}" is not a 6-digit hex like #0A0A0A`);
  }
  const creative = profile.creative || {};
  const cat = loadCatalogue();
  for (const [k, known] of [["exclude_layouts", cat.treatments.treatments], ["exclude_styles", cat.styles.styles], ["exclude_palettes", cat.palettes.palettes]]) {
    if (creative[k] == null) continue;
    if (!Array.isArray(creative[k])) { errors.push(`creative.${k} must be a list`); continue; }
    for (const id of creative[k]) if (!known[id]) errors.push(`creative.${k} names "${id}", which is not in the catalogue`);
  }
  // The Generate Creatives screen's defaults: the same rules the batch applies to the words and counts.
  const cd = profile.creative_defaults;
  if (cd != null) {
    if (!isObj(cd)) errors.push("creative_defaults must be an object");
    else {
      const list = (k) => (cd[k] == null ? [] : Array.isArray(cd[k]) ? cd[k] : (errors.push(`creative_defaults.${k} must be a list`), []));
      const locs = list("locations");
      if (locs.length > MAX_LOCATION_CALLOUTS) errors.push(`up to ${MAX_LOCATION_CALLOUTS} location callouts (one version of every ad per location)`);
      if (new Set(locs).size !== locs.length) errors.push("a location callout repeats");
      for (const l of locs) for (const e of validateInputs({ location: l, audience: null, offer: "x" })) if (e.startsWith("location")) errors.push(`location callout ${JSON.stringify(l)}: ${e.replace(/^location /, "")}`);
      for (const a of list("audiences")) for (const e of validateInputs({ location: "X", audience: a, offer: "x" })) if (e.startsWith("audience")) errors.push(`audience callout ${JSON.stringify(a)}: ${e.replace(/^audience /, "")}`);
      for (const p of list("real_photos")) if (typeof p !== "string" || p.includes("..") || (gymDir && !existsSync(join(gymDir, "brand-assets", p)))) errors.push(`real photo ${JSON.stringify(p)} is not in brand-assets`);
      // The room reference: a cleaned premises photo, or a cleaned coach/member photo (reference-clean), never a raw one.
      // Which of the cleaned photos shows which room (2026-11-11): a photo matched to a room takes that room's own photo as its reference.
      const rooms = cd.room_references;
      if (rooms != null) {
        if (typeof rooms !== "object" || Array.isArray(rooms)) errors.push("creative_defaults.room_references must map a room to one of the cleaned photos");
        else for (const [room, path] of Object.entries(rooms)) {
          if (!ROOM_IDS.includes(room)) errors.push(`creative_defaults.room_references: "${room}" is not a room (use ${ROOM_IDS.join(", ")})`);
          else if (typeof path !== "string" || path.includes("..") || !/^[a-z0-9-]+-clean\//.test(path) || (gymDir && !existsSync(join(gymDir, "brand-assets", path)))) errors.push(`creative_defaults.room_references: the photo for ${room} must be one of the cleaned photos`);
        }
      }
      const rr = cd.room_reference;
      if (rr != null && rr !== "" && (typeof rr !== "string" || rr.includes("..") || !/^[a-z0-9-]+-clean\//.test(rr) || (gymDir && !existsSync(join(gymDir, "brand-assets", rr))))) errors.push(`creative_defaults.room_reference ${JSON.stringify(rr)} must be one of the cleaned photos (facility-clean or reference-clean)`);
      const int = (k, lo, hi) => { if (cd[k] != null && !(Number.isInteger(cd[k]) && cd[k] >= lo && cd[k] <= hi)) errors.push(`creative_defaults.${k} must be a whole number from ${lo} to ${hi}`); };
      int("generated", 0, MAX_PHOTOS); int("looks_per_photo", 1, 6); int("attempts", 1, 5); int("max_calls", 0, MAX_CALLS_CAP);
      if (Number.isInteger(cd.max_calls) && Number.isInteger(cd.generated) && cd.max_calls < cd.generated) errors.push(`creative_defaults.max_calls (${cd.max_calls}) must cover one call per new photo (${cd.generated})`);
      if (cd.spread != null && typeof cd.spread !== "boolean") errors.push("creative_defaults.spread must be true or false");
      if (cd.palettes != null && !PALETTE_MODES.includes(cd.palettes)) errors.push(`creative_defaults.palettes must be one of ${PALETTE_MODES.join(", ")}`);
      if (cd.image_model != null && !IMAGE_MODELS[cd.image_model]) errors.push(`creative_defaults.image_model must be one of ${Object.keys(IMAGE_MODELS).join(", ")}`);
      if (cd.look != null && !LOOKS.includes(cd.look)) errors.push(`creative_defaults.look must be one of ${LOOKS.join(", ")}`);
      for (const e of presenterProblems(cd.presenter)) errors.push(`creative_defaults.${e}`);
      for (const e of captionAccentProblems(cd.caption_accent)) errors.push(`creative_defaults.${e}`);
      if (cd.music_under_voice != null && typeof cd.music_under_voice !== "boolean") errors.push("creative_defaults.music_under_voice must be true or false");
      for (const e of defaultVideosProblems(cd.videos)) errors.push(`creative_defaults.${e}`);
      if (cd.presents != null && !PRESENTS.includes(cd.presents)) errors.push(`creative_defaults.presents must be ${PRESENTS.join(" or ")}`);
      if (cd.format != null && !SCENE_FORMATS[cd.format]) errors.push(`creative_defaults.format must be one of ${Object.keys(SCENE_FORMATS).join(", ")}`);
      if (cd.mix != null) for (const e of mixProblems(cd.mix)) errors.push(`creative_defaults.${e.replace(/^the mix's/, "mix:")}`);
      if (cd.ratio != null && !FEED_RATIOS.includes(cd.ratio)) errors.push(`creative_defaults.ratio must be ${FEED_RATIOS.join(", ")}: feed ads are made at 4:5 and Stories at 9:16 (the square is no longer made)`);
      if (["brand", "both"].includes(cd.palettes) && !brandRoles(profile.brand_lock?.colors)) errors.push(`creative_defaults.palettes is "${cd.palettes}", but the brand has no colours yet (Brand & photography)`);
    }
  }
  for (const [k, re] of Object.entries(META_ID)) {
    const v = profile.meta_assets?.[k];
    if (v != null && v !== "" && !re.test(String(v))) errors.push(`Meta ${k.replace(/_/g, " ")} "${v}" is not an id (digits${k === "ad_account_id" ? ", optionally after act_" : ""})`);
  }
  // The gym's WhatsApp number for its lead forms (2026-11-27): a phone number with its country code. A form with a
  // WhatsApp button is tied to it; without one Meta picks a number by itself (Aether's opened the wrong one).
  { const w = profile.meta_assets?.lead_form_whatsapp; if (w != null && w !== "") { const d = String(w).replace(/\D/g, ""); if (!/^\+[\d\s()-]+$/.test(String(w).trim()) || d.length < 8 || d.length > 15) errors.push(`the WhatsApp number for lead forms "${w}" must be a phone number with its country code, like +65 8000 1234`); } }
  // Publishing defaults: the budget's level and bid strategy, every pin, the callout → gender map.
  const b = profile.campaign_defaults?.budget;
  if (isObj(b)) {
    if (b.level != null && !BUDGET_LEVELS[b.level]) errors.push(`budget level must be one of ${Object.keys(BUDGET_LEVELS).join(", ")}`);
    if (b.bid_strategy != null && !BID_STRATEGIES[b.bid_strategy]) errors.push(`bid strategy must be one of ${Object.keys(BID_STRATEGIES).join(", ")}`);
    if (b.bid_strategy && b.bid_strategy !== "LOWEST_COST_WITHOUT_CAP" && !(b.bid_cap > 0)) errors.push(`${BID_STRATEGIES[b.bid_strategy] || b.bid_strategy} needs an amount (bid_cap)`);
  }
  const pins = profile.targeting_defaults?.geo?.radius_pins;
  if (pins != null && !Array.isArray(pins)) errors.push("targeting: radius_pins must be a list");
  const claimed = {};
  (Array.isArray(pins) ? pins : []).forEach((pin, i) => {
    const name = `pin ${i + 1}${pin?.label ? ` (${pin.label})` : ""}`;
    if (!isObj(pin)) { errors.push(`${name}: not a pin`); return; }
    if (pin.postal_code && !postalOk(country, pin.postal_code)) errors.push(`${name}: postal code "${pin.postal_code}" must be ${cr.postal_hint}${cr.name ? ` (${cr.name})` : ""}`);
    if (pin.place_key && !/^\d{5,20}$/.test(String(pin.place_key))) errors.push(`${name}: place key "${pin.place_key}" is not a Meta place id (digits)`);
    for (const k of ["lat", "lng"]) if (pin[k] != null && pin[k] !== "" && !Number.isFinite(pin[k])) errors.push(`${name}: ${k} must be a number`);
    if (pin.radius_km != null && !(pin.radius_km >= RADIUS_KM.min && pin.radius_km <= RADIUS_KM.max)) errors.push(`${name}: radius must be ${RADIUS_KM.min}-${RADIUS_KM.max} km (Meta's range)`);
    if (pin.location_types != null && (!Array.isArray(pin.location_types) || !pin.location_types.length || pin.location_types.some((t) => !["home", "recent"].includes(t)))) errors.push(`${name}: location types must be home, recent or both`);
    if (pin.callouts != null && !Array.isArray(pin.callouts)) errors.push(`${name}: callouts must be a list`);
    for (const c of Array.isArray(pin.callouts) ? pin.callouts : []) {
      const key = String(c).trim().toUpperCase();
      if (isWholeCountry(c)) errors.push(`${name}: location callout "${c}" ${WHOLE_COUNTRY_WHY}`);
      if (claimed[key] != null) errors.push(`location callout "${c}" is on two pins (${claimed[key]} and ${name}) — one pin per callout`);
      claimed[key] = name;
    }
  });
  for (const [c, g] of Object.entries(profile.targeting_defaults?.demographics?.callout_genders || {})) if (!GENDER_CHOICES.includes(g)) errors.push(`the gender for "${c}" must be one of ${GENDER_CHOICES.join(", ")}`);
  if (profile.targeting_defaults?.detailed_targeting?.default != null && !["shared", "account", "broad"].includes(profile.targeting_defaults.detailed_targeting.default)) errors.push("the detailed targeting by default must be shared, account or broad");
  for (const [c, v] of Object.entries(profile.targeting_defaults?.detailed_targeting?.callout_presets || {})) if (typeof v !== "string" || !/^(suggest|shared|broad|lib:[0-9a-f]{12}|[0-9a-f]{12})$/.test(v)) errors.push(`the detailed targeting for "${c}" must be "suggest", "broad" or a preset id`);
  return { errors, warnings };
}

/**
 * How finished a profile is, section by section: done, partial or missing, with what each still
 * needs. Computed from the profile and what is on disk, never stored, so it cannot go stale.
 * `have` carries what the panel knows beyond the profile file: cleaned photos, the scene library's
 * status, the number of offer wordings.
 */
/** The rooms a photo can be matched to (scene-library's ROOMS: kept as a list here, so this module imports nothing from it). */
export const ROOM_IDS = ["studio-room", "gym-floor"];
export function profileCompleteness(profile, { gymDir = null, cleanPhotos = 0, roomReference = false, scenes = null, wordings = 0 } = {}) {
  const p = profile || {}, loc = (p.locations || [])[0] || {}, lock = p.brand_lock || {}, ph = lock.photography || {}, cd = p.creative_defaults || {};
  const logo = lock.logo?.files?.primary;
  const logoFound = !!logo && !!gymDir && ["brand-assets", "reference-images", "product-images", ""].some((r) => existsSync(join(gymDir, r, logo)));
  const audiences = (cd.audiences || []).map((a) => (/\b(men|man|guys|dads?|gents|males?)\b/i.test(a) ? "men" : /\b(ladies|women|woman|mums?|moms?|girls|females?)\b/i.test(a) ? "women" : "any"));
  const sceneFor = (aud) => !!scenes?.counts && ((scenes.counts[aud] || 0) + (scenes.counts.any || 0) > 0);
  const pin = p.targeting_defaults?.geo?.radius_pins?.[0] || {};
  const dem = p.targeting_defaults?.demographics || {};
  const m = p.meta_assets || {};
  const S = (id, label, page, needs, extra = {}) => {
    const missing = needs.filter(([, ok]) => !ok).map(([what]) => what);
    // `items`: every thing this section needs, done or not, in order — what the panel's setup indicator shows as its parts.
    return { id, label, page, status: !missing.length ? "done" : missing.length === needs.length ? "missing" : "partial", missing, items: needs.map(([what, ok]) => ({ what, ok: !!ok })), ...extra };
  };
  const sections = [
    S("identity", "Identity & locations", "identity", [["display name", !!p.display_name], ["abbreviation", /^[A-Z]{2,4}$/.test(p.gym_abbr || "")], ["website", !!p.website], ["a location's name", !!loc.label], ["its postal code", !!loc.postal_code]],
      { tips: loc.postal_code && (loc.lat == null || loc.lng == null) ? ["add the location's latitude and longitude for radius targeting"] : [] }),
    S("brand", "Brand & photography", "brand", [["a primary colour", !!lock.colors?.primary?.hex], ["what photos must show", (ph.must || []).length > 0], ["what photos must never show", (ph.never || []).length > 0], ["who is in the photos", !!ph.people]],
      { tips: logoFound ? [] : ["add the logo file (brand-assets/logo) — kept for later, not drawn on the ads"] }),
    S("photos", "Real photos", "photos", [["a cleaned photo of the premises, or a room reference", cleanPhotos > 0 || !!roomReference || !!profile.creative_defaults?.room_reference]]),
    // To learn from the results by room (2026-11-11): one click per photo on Photos & assets. Never in the way of creating or publishing.
    S("rooms", "Rooms", "photos", [["which room a premises photo shows", Object.keys(cd.room_references || {}).length > 0]], { for: "learning" }),
    S("scenes", "Scene library", "scenes", [["an approved scene library", !!scenes?.exists && !!scenes?.approved], ...audiences.filter((a, i, all) => all.indexOf(a) === i && a !== "any").map((a) => [`scenes for ${a}`, sceneFor(a)])]),
    S("offers", "Offer wording", "offer", [["at least one offer wording", wordings > 0]]),
    S("defaults", "Ad defaults", "defaults", [["at least one location callout", (cd.locations || []).some((l) => !isWholeCountry(l))]]),
    S("targeting", "Targeting & budget", "targeting", [["a radius pin", pinUsable(pin)], ["an age range", dem.age_min != null && dem.age_max != null], ["a budget", p.campaign_defaults?.budget?.amount > 0]], { for: "publishing" }),
    S("meta", "Meta link", "meta", [["ad account id", !!m.ad_account_id], ["Facebook page id", !!m.page_id], ["business portfolio id", !!m.business_id], ["pixel id", !!m.pixel_id], ["lead form id", !!m.lead_form_id]], { for: "publishing" }),
  ];
  const create = sections.filter((s) => !s.for);
  return { sections, ready_to_create: create.every((s) => s.status === "done"), ready_to_publish: sections.filter((s) => s.for !== "learning").every((s) => s.status === "done"), to_do: create.filter((s) => s.status !== "done").length };
}

// ── Public API ───────────────────────────────────────────────────────────────
export function loadClientConfig(gym, offerSlug, { root = REPO_ROOT } = {}) {
  const gymDir = join(root, "brands", gym);
  if (!existsSync(gymDir)) throw new Error(`No brand folder at ${gymDir}`);

  const profile = readJson(join(gymDir, "gym-profile.json"), "gym-profile.json");
  if (!profile) throw new Error(`No gym-profile.json in ${gymDir} — run with --init to scaffold one`);

  const offerPath = join(gymDir, "offers", `${offerSlug}.json`);
  const offer = readJson(offerPath, `offers/${offerSlug}.json`);
  if (!offer) {
    const avail = existsSync(join(gymDir, "offers"))
      ? readdirSync(join(gymDir, "offers")).filter((f) => f.endsWith(".json")).map((f) => f.replace(/\.json$/, ""))
      : [];
    throw new Error(
      `No offer at ${offerPath}` + (avail.length ? `\nAvailable offers: ${avail.join(", ")}` : "")
    );
  }

  // Resolution order: profile defaults -> offer override -> (per-adset patch, applied later).
  const targeting = deepMerge(profile.targeting_defaults || {}, offer.targeting_override || {});
  const campaign = deepMerge(profile.campaign_defaults || {}, offer.campaign || {});

  const resolved = {
    schema_version: 1,
    resolved_at: new Date().toISOString(),
    gym: {
      gym_id: profile.gym_id,
      gym_abbr: profile.gym_abbr,
      display_name: profile.display_name,
      website: profile.website,
      locale: { timezone: countryRules(profile.locale?.country).timezone || "Asia/Singapore", ...(profile.locale || {}) },
      locations: profile.locations || [],
      business: profile.business || {},
      proof_assets: profile.proof_assets || {},
      meta_assets: profile.meta_assets || {},
    },
    brand_lock: profile.brand_lock || {},
    creative: profile.creative || {},
    offer,
    targeting,
    campaign,
  };

  const { errors, warnings } = validate(profile, offer, resolved, gymDir);
  return { resolved, errors, warnings, gymDir, offerPath };
}

/** Write the resolved brief so every later phase reads one artifact. */
export function writeResolved(gymDir, offerSlug, resolved) {
  const dir = join(gymDir, ".resolved");
  mkdirSync(dir, { recursive: true });
  const out = join(dir, `${offerSlug}.json`);
  writeFileSync(out, JSON.stringify(resolved, null, 2) + "\n");
  return out;
}

// ── Scaffolding ──────────────────────────────────────────────────────────────
/** A new gym's profile. `country` (SG by default) sets the locale, the targeting country and locale, and the photos' people line. */
export const PROFILE_STARTER = (gym, displayName = "", country = "SG") => ({
  schema_version: PROFILE_SCHEMA,
  gym_id: gym,
  gym_abbr: gym.replace(/[^a-z]/g, "").slice(0, 3).toUpperCase(),
  display_name: displayName,
  website: "",
  locale: { country: String(country || "SG").toUpperCase(), currency: countryRules(country).currency || "", timezone: countryRules(country).timezone || "", languages: [...countryRules(country).languages], spelling: countryRules(country).spelling },
  locations: [
    { label: "", address: "", postal_code: "", lat: null, lng: null, nearest_mrt: "", catchment: "", opening_hours: "" },
  ],
  business: {
    type: "boutique_strength",
    class_formats: [],
    member_count: null,
    years_operating: null,
    coaches: [{ name: "", credentials: "", usable_in_ads: true }],
    differentiators: [],
    known_objections: [],
  },
  meta_assets: { business_id: "", ad_account_id: "", page_id: "", instagram_user_id: "", pixel_id: "", lead_form_id: "", primary_conversion_event: "Lead" },
  creative_defaults: { ...CREATIVE_DEFAULTS },
  brand_lock: {
    locked_by: "client",
    locked_at: new Date().toISOString().slice(0, 10),
    source_of_truth: "auto_detected",
    colors: {
      primary: { hex: "", name: "", locked: true, usage: "" },
      secondary: { hex: "", name: "", locked: true, usage: "" },
      accent: { hex: "", name: "", locked: true },
      forbidden: [],
    },
    logo: {
      files: { primary: "", mark_only: "" },
      always_include_as_reference: false,
      placement: "bottom-right, 8% frame width, min 5% clear space",
      never: ["recolour", "stretch", "outline", "regenerate or redraw"],
    },
    typography: {
      headline: { family: "", fallback_description: "heavy condensed all-caps grotesque", case: "UPPERCASE" },
      body: { family: "", fallback_description: "clean neutral geometric sans", case: "Sentence case" },
      never: [],
    },
    photography: {
      must: ["real facility", "real members and coaches", "natural light"],
      never: ["stock gym photos", "oiled fitness models", "body-part crops"],
      people: countryRules(country).people,
    },
    voice: { adjectives: [], never: ["hype", "emoji in headlines", "American slang", "fitspo language"] },
    hard_overrides: { ignore_auto_detected: [], notes: "" },
  },
  targeting_defaults: {
    geo: { countries: [String(country || "SG").toUpperCase()], mode: "radius", radius_pins: [], excluded_pins: [] },
    demographics: { age_min: 25, age_max: 60, genders: "all", locales: [...countryRules(country).languages], callout_genders: {} },
    detailed_targeting: {
      strategy: "broad_first",
      interests: [],
      note: "Meta removed most granular health/fitness detailed-targeting options in 2022. Prefer BROAD plus a strong pixel signal; treat interest labels as advisory until confirmed in Ads Manager.",
    },
    custom_audiences: { include: [], exclude: [] },
    lookalikes: [],
    placements: { mode: "automatic", manual: null },
    optimization: { goal: "OFFSITE_CONVERSIONS", billing_event: "IMPRESSIONS", conversion_event: "Lead", dynamic_creative: false },
    adsets: [
      { stage: "TOF", name_token: "Cold", audience_label: "Broad SG", targeting_patch: {} },
      { stage: "MOF", name_token: "Warm", audience_label: "Engagers 365d", targeting_patch: {} },
      { stage: "BOF", name_token: "Retargeting", audience_label: "Site visitors 30d", targeting_patch: {} },
    ],
  },
  campaign_defaults: {
    objective: "OUTCOME_LEADS",
    buying_type: "AUCTION",
    special_ad_categories: [],
    budget: { level: "adset", type: "daily", amount: 50, currency: "SGD", bid_strategy: "LOWEST_COST_WITHOUT_CAP", bid_cap: null },
    attribution: { click_window_days: 7, view_window_days: 1 },
    status_on_create: "PAUSED",
  },
  proof_assets: { google_rating: null, review_count: null, press: [], testimonials_file: "" },
});

export const OFFER_STARTER = (gym, slug) => ({
  schema_version: 1,
  offer_id: slug,
  gym_id: gym,
  offer_type: "challenge",
  name: "",
  duration: { value: 6, unit: "weeks" },
  price: {
    amount: null,
    currency: "SGD",
    display: "",
    qualifier: "one-time",
    billing: "single_payment",
    instalments: null,
    compare_at: { amount: null, basis: "", claim_defensible: true },
    gst_treatment: "inclusive",
    renewal: { auto_renews: false, renews_to: null, cancellation: "n/a" },
  },
  mechanics: {
    whats_included: [],
    sessions_total: null,
    capacity: { limited: false, spots: null, claim_verifiable: true },
    who_its_for: "",
    who_its_not_for: "",
    onboarding_steps: [],
  },
  scarcity: { type: "none", cohort_start_date: null, signup_deadline: null, countdown_usable: false, honest: true },
  guarantee: { posture: "none", text: "", outcome_guarantee: false },
  destination: { landing_url: "", booking_flow: "form", whatsapp_number: "", primary_cta: "BOOK_NOW", utm_base: "" },
  messaging: {
    primary_promise: "",
    must_say: [],
    must_not_say: ["guaranteed", "transform", "shred", "melt fat", "before and after"],
    tone_notes: "Direct, no hype. Singaporean English, no Americanisms.",
    results_vary_required: true,
  },
  targeting_override: {},
  campaign: {},
});

export function scaffold(gym, offerSlug, { brandsDir = join(REPO_ROOT, "brands"), displayName = "", country = "SG" } = {}) {
  const gymDir = join(brandsDir, gym);
  const written = [];
  for (const d of ["", "offers", "brand-assets/logo", "brand-assets/facility", "brand-assets/coaches", "brand-assets/members", "brand-assets/brand"]) {
    mkdirSync(join(gymDir, d), { recursive: true });
  }
  const pPath = join(gymDir, "gym-profile.json");
  if (existsSync(pPath)) {
    console.log(`  exists   gym-profile.json (left alone)`);
  } else {
    writeFileSync(pPath, JSON.stringify(PROFILE_STARTER(gym, displayName, country), null, 2) + "\n");
    written.push(pPath);
  }
  if (offerSlug) {
    const oPath = join(gymDir, "offers", `${offerSlug}.json`);
    if (existsSync(oPath)) {
      console.log(`  exists   offers/${offerSlug}.json (left alone)`);
    } else {
      writeFileSync(oPath, JSON.stringify(OFFER_STARTER(gym, offerSlug), null, 2) + "\n");
      written.push(oPath);
    }
  }
  for (const w of written) console.log(`  created  ${w.replace(REPO_ROOT + "/", "")}`);
  console.log(`\nDrop real photos into brands/${gym}/brand-assets/{logo,facility,coaches,members}/ then fill the JSON.`);
}

// ── CLI ──────────────────────────────────────────────────────────────────────
const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const { values } = parseArgs({
    options: {
      gym: { type: "string" },
      offer: { type: "string" },
      init: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      "no-write": { type: "boolean", default: false },
    },
  });

  if (!values.gym) {
    console.error("Usage: node skills/references/client-config.mjs --gym <slug> [--offer <slug>] [--init] [--json]");
    process.exit(1);
  }

  if (values.init) {
    scaffold(values.gym, values.offer);
    process.exit(0);
  }

  if (!values.offer) {
    console.error("--offer <slug> is required (or use --init to scaffold)");
    process.exit(1);
  }

  let result;
  try {
    result = loadClientConfig(values.gym, values.offer);
  } catch (e) {
    console.error(`✗ ${e.message}`);
    process.exit(1);
  }

  const { resolved, errors, warnings, gymDir } = result;

  for (const w of warnings) console.log(`  warn   ${w}`);
  for (const e of errors) console.error(`  ERROR  ${e}`);

  if (errors.length) {
    console.error(`\n✗ ${errors.length} error(s) — config is not shippable. Nothing written.`);
    process.exit(1);
  }

  if (values.json) {
    console.log(JSON.stringify(resolved, null, 2));
  } else if (!values["no-write"]) {
    const out = writeResolved(gymDir, values.offer, resolved);
    console.log(`\n✓ ${values.gym} / ${values.offer} valid${warnings.length ? ` (${warnings.length} warning(s))` : ""}`);
    console.log(`  wrote ${out.replace(REPO_ROOT + "/", "")}`);
  }
}
