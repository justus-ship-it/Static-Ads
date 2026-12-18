/**
 * meta-publish.mjs — creating ads in a gym's Meta ad account (E3, first cut: one of everything).
 *
 * `--test-one` makes ONE campaign, ONE ad set and ONE ad from one finished ad of a batch, every object
 * PAUSED, the words as placeholders unless given, to prove the link can write. It is the seed of the
 * real publish (E2 plan → E3 create): the payload builders here are what the plan will show first.
 *
 *   node skills/references/meta-publish.mjs --gym sculpt-society --batch 2026-09-13-men-total-body-reset \
 *        --ad 101-c01-bishan-t3-green-white --test-one [--dry-run]
 *
 * What is created, in order, each step recorded in outputs/{batch}/publish-test.json as it happens:
 *   1 image      POST act_/adimages (the ad's 1:1 PNG as bytes) → image hash
 *   2 campaign   OUTCOME_LEADS · daily budget from the profile (cents) · lowest cost · PAUSED
 *   3 ad set     LEAD_GENERATION on the Page's instant form (destination ON_AD) · the profile's radius pin,
 *                ages, the callout's gender · Advantage+ audience off · 7-day click / 1-day view · PAUSED
 *   4 creative   the Page, the 1:1 image, placeholder primary text / headline / description, SIGN_UP → the
 *                lead form; Advantage+ enhancements opted out where Meta lets this version do so
 *   5 ad         the creative in the ad set · PAUSED
 * Nothing is ever created ACTIVE from here. A dry run prints the payloads and calls nothing.
 */

import { readFileSync, writeFileSync, existsSync, renameSync, statSync } from "fs";
import { createHash } from "crypto";
import { join, resolve, basename } from "path";
import { fileURLToPath } from "url";
import { parseArgs } from "util";
import { metaConfig, graphClient, actId, scrubTokens, MetaError, WHOLE_UNIT_CURRENCIES, budgetUnits } from "./meta-api.mjs";
export { WHOLE_UNIT_CURRENCIES, budgetUnits };
import { calloutGender, pinFor, pinUsable, withPoint, titleCase, BID_STRATEGIES, BUDGET_LEVELS, GENDER_CHOICES } from "./client-config.mjs";
import { readPresets as presetsOf, presetFor, livePresets, specForAdset, summarise, BROAD } from "./meta-targeting.mjs";
import { readLibrary as readTargetingLibrary, libraryEntry, asPreset as libraryPreset } from "./targeting-library.mjs";
import { changedByHand } from "./targeting-drift.mjs";
import { textOptionsFor, MAX_OPTIONS, fillButton, ctaLabel, gymLanguage, ownCopies } from "./draft-copy.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));

export const AD_STATUS = "PAUSED";
const DEFAULT_RADIUS_KM = 5, RADIUS_MIN = 1, RADIUS_MAX = 80;
const CTA = "SIGN_UP";
/** Meta's Advantage+ creative enhancements for a single-image link ad (v25 "Get started with Advantage+ creative");
 *  the blanket `standard_enhancements` switch was deprecated in v22, so each feature is opted out by name. */
export const ENHANCEMENTS = ["image_touchups", "image_brightness_and_contrast", "enhance_cta", "text_optimizations", "image_templates", "inline_comment", "image_uncrop", "adapt_to_placement", "product_extensions", "description_automation", "add_text_overlay", "image_background_gen", "image_animation", "text_translation"];
export const optOut = (features = ENHANCEMENTS) => ({ creative_features_spec: Object.fromEntries(features.map((k) => [k, { enroll_status: "OPT_OUT" }])) });
/** A video creative's own enhancements, opted out by name as well (the names Meta itself lists on the gyms' video
 *  creatives, read 2026-11-12): no added music, no dubbed or translated voice, no auto-subtitles over ours, no crop,
 *  no highlight reel, no still made of it. One Meta refuses by name is dropped and the post retried, as for an image. */
export const VIDEO_ENHANCEMENTS = [...ENHANCEMENTS, "audio", "video_voiceover", "translate_voiceover", "ig_video_native_subtitle", "video_auto_crop", "video_uncrop", "video_highlight", "video_highlights", "video_to_image", "video_filtering", "media_type_automation", "replace_media_text"];
/** The gender Meta targets for an audience callout: men, women, or everyone. */
export const genderFor = (audience, profile = null) => { const g = calloutGender(audience, profile); return g === "men" ? [1] : g === "women" ? [2] : null; };
/** Never Advantage+ audience (the owner's rule): Meta may not widen the audience past what the ad set says. */
export const NEVER_ADVANTAGE = Object.freeze({ advantage_audience: 0 });
/** A pin as Meta's geo_locations: a named place by key, else a dropped point. */
export const geoFor = (pin) => ({
  ...(pin.place_key ? { places: [{ key: String(pin.place_key), radius: pin.radius_km || DEFAULT_RADIUS_KM, distance_unit: "kilometer" }] }
    : { custom_locations: [{ latitude: pin.lat, longitude: pin.lng, radius: pin.radius_km || DEFAULT_RADIUS_KM, distance_unit: "kilometer" }] }),
  location_types: pin.location_types || ["home", "recent"],
});
export const pinWords = (pin, fallback = false) => `${pin.place_name || pin.label || pin.postal_code || "pin"}${pin.place_key ? ` (Meta place ${pin.place_key})` : Number.isFinite(pin.lat) ? ` (${pin.lat}, ${pin.lng})` : ""} · ${pin.radius_km || DEFAULT_RADIUS_KM} km${fallback ? " · the gym's first pin, none names this callout" : ""}`;
const today = () => new Date().toISOString().slice(0, 10);
const writeWhole = (p, text) => { writeFileSync(p + ".tmp", text); renameSync(p + ".tmp", p); };

/** The words on the ad and beside it. Placeholders say so, so nothing invented can pass for copy. */
export function placeholderWords(profile, ad) {
  const gym = profile.display_name || "the gym", w = ad.words || {};
  return {
    message: `[PLACEHOLDER primary text] ${w.offer || "the offer"} at ${gym}${w.location ? `, ${w.location[0] + w.location.slice(1).toLowerCase()}` : ""}. Tap Sign up to apply.`,
    headline: `[PLACEHOLDER headline] ${w.offer || "the offer"}`,
    description: "[PLACEHOLDER description]",
  };
}

/**
 * Countries where Meta requires a regulated category and a verified advertiser (beneficiary and payer) on every ad
 * set delivering there: Singapore since May 2025 (the first live run, 2026-09-13), Taiwan too (F45 Xinyi's first
 * create, 2026-10-08: "Regional regulated categories value required … TAIWAN_UNIVERSAL"; 99 of the account's 106
 * ad sets carry it with one identity). The identity is read from the account's own ad sets, never typed.
 */
export const REGULATED = {
  SG: { name: "Singapore", category: "SINGAPORE_UNIVERSAL", beneficiary: "singapore_universal_beneficiary", payer: "singapore_universal_payer", fields: ["singapore_beneficiary_id", "singapore_payer_id"], label: "singapore_identity" },
  TW: { name: "Taiwan", category: "TAIWAN_UNIVERSAL", beneficiary: "taiwan_universal_beneficiary", payer: "taiwan_universal_payer", fields: ["taiwan_beneficiary_id", "taiwan_payer_id"], label: "taiwan_identity" },
};
export const regulatedFor = (profile) => REGULATED[String(profile?.locale?.country || "SG").toUpperCase()] || null;
export const hasIdentity = (profile, r = regulatedFor(profile)) => !r || r.fields.every((f) => !!profile?.meta_assets?.[f]);
/** The ad set's regulated category and identities for the gym's country; nothing for a country Meta does not gate. */
export const regulatedPayload = (profile, r = regulatedFor(profile)) => (r ? { regional_regulated_categories: [r.category], regional_regulation_identities: { [r.beneficiary]: profile?.meta_assets?.[r.fields[0]], [r.payer]: profile?.meta_assets?.[r.fields[1]] } } : {});

/** Every payload for one campaign / ad set / ad from one finished ad, built from the profile and the batch. */
export function buildTestOne({ profile, batch, ad, words = null, storyFile = null, tag = today() }) {
  const m = profile.meta_assets || {};
  const reg = regulatedFor(profile);
  const missing = ["ad_account_id", "page_id", "lead_form_id", ...(reg ? reg.fields : [])].filter((k) => !m[k]);
  if (missing.length) throw new Error(`the profile's Meta link is missing ${missing.join(", ")} — pick them on the Meta link page first${missing.some((k) => reg && reg.fields.includes(k)) ? " (the verified advertiser identity: read from the account's existing ad sets)" : ""}`);
  const account = actId(m.ad_account_id);
  const abbr = profile.gym_abbr || "GYM", w = ad.words || {}, loc = (w.location || "").toUpperCase();
  const cd = profile.campaign_defaults || {}, budget = cd.budget || {};
  const currency = profile.locale?.currency || "SGD";
  if (budget.currency && budget.currency !== currency) throw new Error(`the budget is in ${budget.currency} but the profile's currency is ${currency}`);
  // The budget sits on the campaign or on each ad set (the owner's choice; ad set by default); the bid strategy with it.
  const level = budget.level === "campaign" ? "campaign" : "adset";
  const strategy = budget.bid_strategy || "LOWEST_COST_WITHOUT_CAP";
  if (!BID_STRATEGIES[strategy]) throw new Error(`bid strategy "${strategy}" is not one Meta knows (Targeting & budget)`);
  // Meta takes budgets in the currency's smallest unit: cents for SGD, whole dollars for TWD, JPY, KRW… (F45 Xinyi's
  // ad sets run NT$100–3,000 a day as 100–3000; a ×100 would have made NT$120,000 of NT$1,200, 2026-10-07).
  const units = budgetUnits(currency);
  const cents = Math.round((budget.amount || 50) * units);
  const capCents = strategy === "LOWEST_COST_WITHOUT_CAP" ? null : Math.round((budget.bid_cap || 0) * units);
  if (strategy !== "LOWEST_COST_WITHOUT_CAP" && !(capCents > 0)) throw new Error(`${BID_STRATEGIES[strategy]} needs an amount (Targeting & budget)`);
  const tg = profile.targeting_defaults || {}, dem = tg.demographics || {};
  const { pin, fallback } = pinFor(profile, w.location);
  if (!pinUsable(pin)) throw new Error(`the profile has no usable radius pin${w.location ? ` for ${w.location}` : ""} — a Meta place, or a point with latitude and longitude (Targeting & budget)`);
  // Meta: "Lead Generation ads should always link to external content" — the Page's own address is refused.
  if (!/^https?:\/\/\S+\.\S+$/.test(profile.website || "")) throw new Error("a lead ad must link to an external website and the profile has none — fill in the website on Identity & locations");
  const genders = genderFor(w.audience, profile);
  const attribution = cd.attribution || {};
  const text = words || placeholderWords(profile, ad);
  const campaignName = `${abbr} | TEST | Leads | ${w.offer || batch.batch_id} | ${tag}`;
  return {
    account, page_id: m.page_id, instagram_user_id: m.instagram_user_id || null, lead_form_id: m.lead_form_id, pixel_id: m.pixel_id || null,
    budget: { level, daily: cents / units, currency, bid_strategy: strategy, bid_cap: capCents ? capCents / units : null },
    pin: { ...pin, fallback, words: pinWords(pin, fallback) },
    image: { file: ad.file, name: `${batch.batch_id}__${basename(ad.file)}` },
    story: storyFile ? { file: storyFile, name: `${batch.batch_id}__${basename(storyFile)}` } : null,
    campaign: {
      name: campaignName, objective: cd.objective || "OUTCOME_LEADS", status: AD_STATUS, special_ad_categories: cd.special_ad_categories || [],
      buying_type: cd.buying_type || "AUCTION", ...(level === "campaign" ? { daily_budget: cents, bid_strategy: strategy } : {}),
    },
    adset: {
      name: `${abbr}_${loc || "ALL"}_TEST_${tag}`, status: AD_STATUS,
      optimization_goal: "LEAD_GENERATION", billing_event: "IMPRESSIONS", destination_type: "ON_AD",
      ...(level === "adset" ? { daily_budget: cents, bid_strategy: strategy } : {}), ...(capCents ? { bid_amount: capCents } : {}),
      promoted_object: { page_id: m.page_id },
      // Meta: ads that include locations in a gated country (REGULATED) must carry its regulated category and name a
      // verified advertiser as beneficiary and payer.
      ...regulatedPayload(profile, reg),
      targeting: {
        geo_locations: geoFor(pin),
        age_min: dem.age_min ?? 25, age_max: dem.age_max ?? 45, ...(genders ? { genders } : {}),
        targeting_automation: { ...NEVER_ADVANTAGE },
      },
      // Lead-generation optimisation only takes a 1-day click window (Meta: "supported combination … (1, 0)");
      // the profile's 7-day click / 1-day view is for conversion campaigns.
      attribution_spec: [{ event_type: "CLICK_THROUGH", window_days: 1 }],
    },
    creative: {
      name: `${abbr}_TEST_${ad.folder}`,
      object_story_spec: {
        page_id: m.page_id, ...(m.instagram_user_id ? { instagram_user_id: m.instagram_user_id } : {}),
        link_data: {
          image_hash: "(the uploaded image's hash)", link: profile.website,
          message: text.message, name: text.headline, description: text.description,
          call_to_action: { type: CTA, value: { lead_gen_form_id: m.lead_form_id } },
        },
      },
      // Meta's Advantage+ creative enhancements rewrite text on images; every one we can name is opted out.
      degrees_of_freedom_spec: optOut(),
    },
    ad: { name: `${abbr}_TEST_${ad.folder}`, status: AD_STATUS },
    words: text,
  };
}


// ── E2: the publish plan for a whole batch ───────────────────────────────────
/** Meta's cap on ads in one ad set, and the point past which spreading budget gets thin. */
export const ADS_PER_ADSET_CAP = 50, ADS_PER_ADSET_MANY = 6;
export const CTA_TYPES = { SIGN_UP: "Sign up", APPLY_NOW: "Apply now", LEARN_MORE: "Learn more", GET_OFFER: "Get offer", BOOK_NOW: "Book now", CONTACT_US: "Contact us" };
/** The button's name as the copy says it, in the gym's language (zh: 立即報名…); Meta shows the button itself in the viewer's language. */
export const ctaLabelFor = (key, language = "en") => ctaLabel(key, language);
const clean1 = (v, max) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");
const num = (v, lo, hi) => (Number.isFinite(v) && v >= lo && v <= hi ? v : null);
const mmdd = (id) => { const m = String(id || "").match(/^\d{4}-(\d{2})-(\d{2})/); return m ? m[1] + m[2] : today().slice(5).replace("-", ""); };
/** The words on the ad and beside it, for the whole campaign: the owner's, or placeholders that say so. */
export function campaignWords(profile, batch, words = {}) {
  const w = { message: clean1(words.message, 2000), headline: clean1(words.headline, 255), description: clean1(words.description, 255), cta: CTA_TYPES[words.cta] ? words.cta : CTA };
  const ph = placeholderWords(profile, { words: { offer: batch.offer || batch.ads?.[0]?.words?.offer || "" } });
  const placeholders = [];
  if (!w.message) { w.message = ph.message; placeholders.push("primary text"); }
  if (!w.headline) { w.headline = ph.headline; placeholders.push("headline"); }
  if (!w.description) { w.description = ph.description; placeholders.push("description"); }
  return { ...w, placeholders };
}
/** The placement rules for one creative: the 9:16 on Stories and Reels, the feed image (4:5; a square on a batch made before 2026-11-10) everywhere else. The labels' names stay "square" and "story": they are part of every creative already on Meta. */
export const PLACEMENT_RULES = (squareLabel, storyLabel, copyLabel = null) => [
  { customization_spec: { publisher_platforms: ["facebook", "instagram"], facebook_positions: ["story", "facebook_reels"], instagram_positions: ["story", "reels"] }, image_label: { name: storyLabel }, ...(copyLabel ? { body_label: { name: copyLabel }, title_label: { name: copyLabel }, description_label: { name: copyLabel } } : {}), priority: 1 },
  { customization_spec: { age_min: 13, age_max: 65 }, image_label: { name: squareLabel }, ...(copyLabel ? { body_label: { name: copyLabel }, title_label: { name: copyLabel }, description_label: { name: copyLabel } } : {}), priority: 2 },
];
/** One ad's creative: two images by placement when the ad has a Stories version, else the 1:1 alone. Hashes are filled in when the images are uploaded. */
/** Multi-advertiser ads (the ad shown beside other advertisers' ads): never — the owner's rule (2026-09-18). */
export const NO_MULTI_ADVERTISER = Object.freeze({ enroll_status: "OPT_OUT" });
/**
 * `texts` = { bodies, titles, descriptions } — plain strings, already filled ({AREA}, {BUTTON}) — or null for the
 * plain words. Several bodies or titles (Meta's text options, up to five each) need asset_feed_spec; so does a
 * Stories version. With one image and several texts the 1:1 carries both placement labels, so the two rules Meta
 * requires still hold.
 */
export function creativeFor({ name, page_id, instagram_user_id, website, form_id, words, story, texts = null }) {
  const identity = { page_id, ...(instagram_user_id ? { instagram_user_id } : {}) };
  const cta = words.cta || CTA;
  const uniq = (list) => [...new Set((list || []).filter((t) => t != null && t !== ""))];
  const bodies = uniq(texts?.bodies?.length ? texts.bodies : [words.message]).slice(0, MAX_OPTIONS);
  const titles = uniq(texts?.titles?.length ? texts.titles : [words.headline]).slice(0, MAX_OPTIONS);
  const descriptions = uniq(texts ? texts.descriptions : [words.description]).slice(0, 1);
  const many = bodies.length > 1 || titles.length > 1;
  if (story || many) {
    const label = many ? "copy" : null;
    const tag = (t) => (label ? { text: t, adlabels: [{ name: label }] } : { text: t });
    return {
      name, object_story_spec: identity, contextual_multi_ads: { ...NO_MULTI_ADVERTISER },
      asset_feed_spec: {
        images: story ? [{ hash: "(1:1 hash)", adlabels: [{ name: "square" }] }, { hash: "(9:16 hash)", adlabels: [{ name: "story" }] }] : [{ hash: "(1:1 hash)", adlabels: [{ name: "square" }, { name: "story" }] }],
        // Meta (2026-09-18): up to five bodies and titles per placement rule, but ONE description — the first, the rest left off.
        bodies: bodies.map(tag), titles: titles.map(tag), descriptions: descriptions.length ? descriptions.map(tag) : [{ text: " " }],
        link_urls: [{ website_url: website }], call_to_action_types: [cta], call_to_actions: [{ type: cta, value: { lead_gen_form_id: form_id } }],
        ad_formats: ["SINGLE_IMAGE"], optimization_type: "PLACEMENT", asset_customization_rules: PLACEMENT_RULES("square", "story", label),
      },
      degrees_of_freedom_spec: optOut(),
    };
  }
  return {
    name, object_story_spec: { ...identity, link_data: { image_hash: "(1:1 hash)", link: website, message: bodies[0] || "", name: titles[0] || "", description: descriptions[0] || "", call_to_action: { type: cta, value: { lead_gen_form_id: form_id } } } },
    contextual_multi_ads: { ...NO_MULTI_ADVERTISER }, degrees_of_freedom_spec: optOut(),
  };
}
/**
 * A video ad's creative (2026-11-12) — the shape the gyms' own video lead ads carry on Meta: the video with its
 * poster image and the lead form in `object_story_spec.video_data`; one body and one title ride there, several
 * (Meta's text options) ride beside it in `asset_feed_spec` with `optimization_type: DEGREES_OF_FREEDOM`. One 9:16
 * video serves every placement, so there are no placement rules. The video's id and the poster's hash are filled in
 * when they are uploaded.
 */
export function videoCreativeFor({ name, page_id, instagram_user_id, website, form_id, words, texts = null }) {
  const cta = words.cta || CTA;
  const uniq = (list) => [...new Set((list || []).filter((t) => t != null && t !== ""))];
  const bodies = uniq(texts?.bodies?.length ? texts.bodies : [words.message]).slice(0, MAX_OPTIONS);
  const titles = uniq(texts?.titles?.length ? texts.titles : [words.headline]).slice(0, MAX_OPTIONS);
  const descriptions = uniq(texts ? texts.descriptions : [words.description]).slice(0, 1);
  const many = bodies.length > 1 || titles.length > 1;
  const video_data = { video_id: "(video id)", image_hash: "(poster hash)", call_to_action: { type: cta, value: { lead_gen_form_id: form_id, link: website } },
    ...(many ? {} : { message: bodies[0] || "", title: titles[0] || "", ...(descriptions[0] ? { link_description: descriptions[0] } : {}) }) };
  return {
    name, object_story_spec: { page_id, ...(instagram_user_id ? { instagram_user_id } : {}), video_data },
    ...(many ? { asset_feed_spec: { optimization_type: "DEGREES_OF_FREEDOM", bodies: bodies.map((text) => ({ text })), titles: titles.map((text) => ({ text })), ...(descriptions.length ? { descriptions: descriptions.map((text) => ({ text })) } : {}) } } : {}),
    contextual_multi_ads: { ...NO_MULTI_ADVERTISER }, degrees_of_freedom_spec: optOut(VIDEO_ENHANCEMENTS),
  };
}
/**
 * The whole plan for a batch, before anything is created: one campaign; one ad set per location callout
 * among the kept ads (its pin, ages, gender, detailed-targeting preset and budget — the profile's defaults
 * under the owner's `settings` for this batch); one ad per kept ad with its 1:1 for feed and its 9:16 for
 * Stories and Reels. Problems stop it; warnings are said. Nothing here calls Meta.
 *   kept:    [{ folder, file, location, words, story: file|null }]
 *   settings: { campaign: { name, level, daily, bid_strategy, bid_cap }, adsets: { [CALLOUT]: { pin, radius_km, age_min, age_max, gender, preset, daily } }, words: { message, headline, description, cta }, destination: { lead_form_id, instagram_user_id } }
 */
export function buildPlan({ profile, batch, kept, presets = { presets: [] }, settings = {}, copies = [], headlines = [], own = {}, tag = today(), library = null }) {
  const problems = [], warnings = [];
  // A video ad (2026-11-12) is an ad like any other: the same campaign, its location's ad set, the same copy and form.
  // Its creative is the video with its poster frame; a video is 9:16 already, so it has no Stories version to miss.
  kept = kept || [];
  const videos = kept.filter((a) => a.video);
  const m = profile.meta_assets || {}, dest = settings.destination || {};
  const reg = regulatedFor(profile);
  const account = m.ad_account_id ? actId(m.ad_account_id) : null;
  // An empty Instagram id in the settings is a choice (none); an absent one takes the profile's.
  const page_id = m.page_id || null, instagram_user_id = dest.instagram_user_id != null ? (dest.instagram_user_id || null) : (m.instagram_user_id || null), lead_form_id = dest.lead_form_id || m.lead_form_id || null;
  for (const [k, v] of [["ad account", account], ["Page", page_id], ["lead form", lead_form_id]]) if (!v) problems.push(`no ${k} chosen (Meta link page)`);
  if (reg && !hasIdentity(profile, reg)) problems.push(`no verified ${reg.name} advertiser identity yet: the Publish Ads screen reads it from the ad account's own ad sets (the beneficiary and payer every ${reg.name} ad must name)`);
  if (!/^https?:\/\/\S+\.\S+$/.test(profile.website || "")) problems.push("a lead ad must link to an external website and the profile has none (Identity & locations)");
  if (!instagram_user_id) warnings.push("no Instagram account chosen: Meta will run the ads under a Page-backed Instagram identity (Meta link page)");
  const abbr = profile.gym_abbr || "GYM", currency = profile.locale?.currency || "SGD";
  const cd = profile.campaign_defaults || {}, bd = cd.budget || {}, sc = settings.campaign || {};
  if (bd.currency && bd.currency !== currency) problems.push(`the budget is in ${bd.currency} but the profile's currency is ${currency}`);
  const level = BUDGET_LEVELS[sc.level] ? sc.level : bd.level === "campaign" ? "campaign" : "adset";
  const strategy = BID_STRATEGIES[sc.bid_strategy] ? sc.bid_strategy : BID_STRATEGIES[bd.bid_strategy] ? bd.bid_strategy : "LOWEST_COST_WITHOUT_CAP";
  const daily = num(sc.daily, 1, 100000) ?? num(bd.amount, 1, 100000) ?? 50;
  const cap = strategy === "LOWEST_COST_WITHOUT_CAP" ? null : num(sc.bid_cap, 0.01, 100000) ?? num(bd.bid_cap, 0.01, 100000);
  if (strategy !== "LOWEST_COST_WITHOUT_CAP" && !cap) problems.push(`${BID_STRATEGIES[strategy]} needs an amount`);
  const offer = kept[0]?.words?.offer || batch.offer || batch.batch_id;
  // The copy: the kept copies (the owner's picks) as text options, `max_options` per ad (five by default); with none kept,
  // the settings' single words, else placeholders that say so.
  const maxOptions = Math.max(1, Math.min(MAX_OPTIONS, Number.isInteger(settings.copy?.max_options) ? settings.copy.max_options : MAX_OPTIONS));
  // The copy names the button as {BUTTON}; here it becomes the chosen call to action's name, so the words and the button never disagree.
  const ctaKey = settings.words?.cta && CTA_TYPES[settings.words.cta] ? settings.words.cta : CTA, ctaLabel = ctaLabelFor(ctaKey, gymLanguage(profile));
  const keptCopy = (copies || []).filter((c) => c && c.message).map((c) => ({ id: c.id, message: fillButton(c.message, ctaLabel), headline: fillButton(c.headline || "", ctaLabel), description: fillButton(c.description || "", ctaLabel), cta: ctaKey }));
  // Headlines are their own list (Meta combines bodies and titles); a batch with none kept falls back to the copies' own headlines (drafts of the old shape carried one), else the placeholder headline.
  const keptHead = (headlines || []).filter((h) => h && h.headline).map((h) => ({ id: h.id, headline: fillButton(h.headline, ctaLabel), description: fillButton(h.description || "", ctaLabel) }));
  const maxHeadlines = Number.isInteger(settings.copy?.max_headlines) ? Math.max(1, Math.min(MAX_OPTIONS, settings.copy.max_headlines)) : MAX_OPTIONS;
  const fillArea = (t, callout) => String(t || "").replace(/\{AREA\}/g, titleCase(callout));
  // The plan's words (the record's facts, the screen): the first kept copy, the first kept headline; a headline from nowhere is the placeholder that says so.
  const ph = placeholderWords(profile, { words: { offer } });
  const words = keptCopy.length
    ? { ...keptCopy[0], headline: keptHead[0]?.headline || keptCopy[0].headline || ph.headline, description: keptHead[0]?.description || keptCopy[0].description || "", placeholders: keptHead.length || keptCopy[0].headline ? [] : ["headline"] }
    : campaignWords(profile, { offer, batch_id: batch.batch_id }, settings.words || {});
  if (words.placeholders.length) warnings.push(`placeholder words for the ${words.placeholders.join(", ")}: draft and keep copy, or type the campaign's words, before the ads go live`);
  if (keptCopy.length > maxOptions) warnings.push(`${keptCopy.length} copies kept, ${maxOptions} per ad: they rotate across the ads so every copy runs`);
  const date = mmdd(batch.batch_id);
  const campaign = {
    name: clean1(sc.name, 120) || `${date} ${offer} | ${abbr} | ${kept[0]?.words?.audience ? titleCase(kept[0].words.audience) : "Leads"}`,
    objective: cd.objective || "OUTCOME_LEADS", status: AD_STATUS, special_ad_categories: cd.special_ad_categories || [], buying_type: cd.buying_type || "AUCTION",
    // Meta (2026-09-18): a campaign whose ad sets carry their own budgets must say whether they may share it; never (their house style).
    ...(level === "campaign" ? { daily_budget: Math.round(daily * budgetUnits(currency)), bid_strategy: strategy } : { is_adset_budget_sharing_enabled: false }),
  };
  if (!kept.length) problems.push("no ads kept: keep at least one on the Pick Ads screen");
  // One ad set per location callout, in the order the callouts appear.
  const tg = profile.targeting_defaults || {}, dem = tg.demographics || {}, pins = tg.geo?.radius_pins || [];
  const callouts = [...new Set(kept.map((a) => String(a.location || a.words?.location || "ALL").toUpperCase()))];
  const adsets = callouts.map((callout) => {
    const own = (settings.adsets || {})[callout] || {};
    const ads = kept.filter((a) => String(a.location || a.words?.location || "ALL").toUpperCase() === callout);
    const audience = ads[0]?.words?.audience || null;
    // The pin: the owner's pick for this ad set, else the pin naming the callout, else the gym's first.
    let pin, fallback = false;
    const pickedPin = own.pin != null ? pins[own.pin] : null;
    if (pickedPin) pin = withPoint(profile, pickedPin); else ({ pin, fallback } = pinFor(profile, callout));
    if (!pinUsable(pin)) problems.push(pin?.postal_code ? `${callout}: the pin "${pin.label || pin.postal_code}" has a postal code but no point on the map — open Targeting & budget and save, which places it, or press Find on the pin` : `${callout}: no usable pin — a Meta place, or a point on the map (Targeting & budget)`);
    else if (fallback && pins.length > 1) warnings.push(`${callout}: no pin names this callout, so the first pin (${pin.label || pin.place_name || "unnamed"}) is used`);
    const radius_km = num(own.radius_km, 1, 80) ?? pin?.radius_km ?? DEFAULT_RADIUS_KM;
    const age_min = num(own.age_min, 18, 65) ?? dem.age_min ?? 25, age_max = num(own.age_max, 18, 65) ?? dem.age_max ?? 60;
    if (age_min > age_max) problems.push(`${callout}: age ${age_min} is above ${age_max}`);
    const gender = GENDER_CHOICES.includes(own.gender) ? own.gender : calloutGender(audience, profile);
    const genders = gender === "men" ? [1] : gender === "women" ? [2] : null;
    // Detailed targeting: the owner's pick for this ad set, else the profile's per-callout choice, else the suggestion.
    let preset, how;
    const live = livePresets(presets);
    if (own.preset && library && libraryEntry(library, own.preset)) { preset = libraryPreset(libraryEntry(library, own.preset)); how = "chosen for this campaign, from the shared library"; }
    else if (own.preset && (own.preset === BROAD || live.some((p) => p.id === own.preset))) { preset = live.find((p) => p.id === own.preset) || { id: BROAD, name: "Broad", spec: {}, summary: summarise({}) }; how = "chosen for this ad set"; }
    else ({ preset, how } = presetFor(presets, profile, { audience, offer, library }));
    const spec = specForAdset(preset);
    const setDaily = num(own.daily, 1, 100000) ?? daily;
    if (ads.length > ADS_PER_ADSET_CAP) problems.push(`${callout}: ${ads.length} ads in one ad set; Meta allows ${ADS_PER_ADSET_CAP} — exclude some, or split the callout`);
    else if (ads.length > ADS_PER_ADSET_MANY) warnings.push(`${callout}: ${ads.length} ads share one budget; past ${ADS_PER_ADSET_MANY} each gets little`);
    const pinName = pin?.label || pin?.place_name || pin?.postal_code || "pin";
    const house_name = `${date} ${titleCase(callout)} | ${offer} | Audience: ${pinName} + ${radius_km}KM, ${gender === "men" ? "Male" : gender === "women" ? "Female" : "All"}, ${preset.name}, ${age_min}-${age_max}`;
    // The ad set's name: the owner's for this campaign (2026-10-10), else the house style the reports read.
    const name = clean1(own.name, 400) || house_name;
    return {
      callout, name, house_name, own_name: name !== house_name, audience, ads: ads.map((a) => a.folder),
      pin: pin ? { ...pin, index: pins.indexOf(pin), radius_km, fallback, words: pinWords({ ...pin, radius_km }, fallback) } : null,
      age_min, age_max, gender, preset: { id: preset.id, name: preset.name, how, summary: preset.summary || summarise(preset.spec || {}) }, spec,
      budget: level === "adset" ? { daily: setDaily, currency, bid_strategy: strategy, bid_cap: cap } : null,
      payload: {
        name: name.slice(0, 400), status: AD_STATUS, optimization_goal: "LEAD_GENERATION", billing_event: "IMPRESSIONS", destination_type: "ON_AD",
        ...(level === "adset" ? { daily_budget: Math.round(setDaily * budgetUnits(currency)), bid_strategy: strategy } : {}), ...(cap ? { bid_amount: Math.round(cap * budgetUnits(currency)) } : {}),
        promoted_object: { page_id },
        ...regulatedPayload(profile, reg),
        targeting: { ...(pin && pinUsable(pin) ? { geo_locations: geoFor({ ...pin, radius_km }) } : {}), age_min, age_max, ...(genders ? { genders } : {}), ...spec, targeting_automation: { ...NEVER_ADVANTAGE } },
        attribution_spec: [{ event_type: "CLICK_THROUGH", window_days: 1 }],
      },
    };
  });
  const withDesc = (keptHead.length ? keptHead : keptCopy).filter((c) => c.description).length;
  if (withDesc > 1) warnings.push(`${withDesc} kept ${keptHead.length ? "headlines" : "copies"} have a description; Meta takes one description per placement rule, so each ad carries only the first of its options' descriptions`);
  if (keptCopy.length && !keptHead.length && !keptCopy.some((c) => c.headline)) warnings.push("no headline kept: draft and keep headlines on the Publish Ads screen; until then every ad carries a placeholder headline that says so");
  if (keptHead.length > maxHeadlines) warnings.push(`${keptHead.length} headlines kept, ${maxHeadlines} per ad: they rotate across the ads so every one runs`);
  const noStory = kept.filter((a) => !a.story && !a.video);
  if (noStory.length) warnings.push(`${noStory.length} of ${kept.length - videos.length} ${videos.length ? "image " : ""}ads have no Stories version: on Stories and Reels Meta will show the feed image (Make Stories versions on the Pick Ads screen first)`);
  const ads = kept.map((a, i) => {
    const callout = String(a.location || a.words?.location || "ALL").toUpperCase();
    const name = `${date} ${titleCase(callout)} | ${offer} | ${a.video ? "Video" : "Image"}: ${a.folder}`;
    // An ad with copy of its own (a testimonial video: testimonial-video.mjs) carries that — all of it, never rotated — and the campaign's shared copy only for the list it has none of.
    const raw = a.video_id ? own?.[a.video_id] : null;
    const mine = raw ? { copies: (raw.copies || []).filter((c) => c && c.message).map((c) => ({ id: c.id, message: fillButton(c.message, ctaLabel), headline: "", description: "", cta: ctaKey })), headlines: (raw.headlines || []).filter((h) => h && h.headline).map((h) => ({ id: h.id, headline: fillButton(h.headline, ctaLabel), description: fillButton(h.description || "", ctaLabel) })) } : null;
    const bodies = mine?.copies?.length ? mine.copies.slice(0, MAX_OPTIONS) : textOptionsFor(keptCopy, maxOptions, i), titles = mine?.headlines?.length ? mine.headlines.slice(0, MAX_OPTIONS) : keptHead.length ? textOptionsFor(keptHead, maxHeadlines, i) : [];
    const texts = bodies.length ? {
      bodies: bodies.map((b) => fillArea(b.message, callout)),
      titles: titles.length ? titles.map((t) => fillArea(t.headline, callout)) : bodies.map((b) => fillArea(b.headline, callout)).filter(Boolean),
      descriptions: (titles.length ? titles.map((t) => t.description) : bodies.map((b) => b.description)).map((d) => fillArea(d, callout)).filter(Boolean),
    } : null;
    return {
      folder: a.folder, ...(a.format ? { format: a.format } : {}), adset: callout, name, copies: bodies.map((t) => t.id), headlines: titles.map((t) => t.id), ...(mine?.copies?.length || mine?.headlines?.length ? { own_copy: { copies: mine.copies?.length || 0, headlines: mine.headlines?.length || 0 } } : {}),
      image: { file: a.file, name: `${batch.batch_id}__${basename(a.file)}` }, // a video's poster frame
      story: !a.video && a.story ? { file: a.story, name: `${batch.batch_id}__${basename(a.story)}` } : null,
      ...(a.video ? { video: { file: a.video, name: `${batch.batch_id}__${basename(a.video)}`, seconds: a.seconds ?? null, ...(a.video_style ? { style: a.video_style } : {}), ...(a.video_kind ? { kind: a.video_kind } : {}), ...(a.video_coach ? { coach: a.video_coach } : {}) } } : {}),
      creative: a.video
        ? videoCreativeFor({ name: name.slice(0, 400), page_id, instagram_user_id, website: profile.website, form_id: lead_form_id, words, texts })
        : creativeFor({ name: name.slice(0, 400), page_id, instagram_user_id, website: profile.website, form_id: lead_form_id, words, story: !!a.story, texts }),
      payload: { name: name.slice(0, 400), status: AD_STATUS },
    };
  });
  return {
    account, page_id, instagram_user_id, lead_form_id, website: profile.website || null, currency, offer,
    budget: { level, daily, bid_strategy: strategy, bid_cap: cap, per_day_total: level === "campaign" ? daily : adsets.reduce((t, s) => t + (s.budget?.daily || 0), 0) },
    campaign, adsets, ads, words, copy: { kept: keptCopy.length, max_options: maxOptions, per_ad: Math.min(maxOptions, keptCopy.length) || 0, rotating: keptCopy.length > maxOptions, descriptions: withDesc, headlines: { kept: keptHead.length, max_options: maxHeadlines, per_ad: Math.min(maxHeadlines, keptHead.length) || 0, rotating: keptHead.length > maxHeadlines } }, counts: { adsets: adsets.length, ads: ads.length, with_story: kept.length - videos.length - noStory.length, videos: videos.length },
    problems, warnings, ready: problems.length === 0,
  };
}
/**
 * Singapore's verified advertiser identity for a gym: the beneficiary and payer the ad account's own ad sets
 * already carry (Meta has no listing a system user can read). `choices` are the distinct identities found, the
 * most used first. One identity → written into `profile.meta_assets` (the caller saves the profile); several or
 * none → nothing is written and the caller says so. A profile that has one already is left alone.
 */
export async function findIdentity(profile, client) {
  const m = (profile.meta_assets ||= {}), r = regulatedFor(profile);
  if (!r) return { needed: false, choices: [] };
  if (hasIdentity(profile, r)) return { needed: false, have: true, choices: [], country: r.name };
  if (!m.ad_account_id) return { needed: true, choices: [], country: r.name, reason: "pick the gym's ad account on the Meta link page first" };
  const choices = (await client.regulationIdentities(m.ad_account_id)).filter((x) => x.category === r.category && x.beneficiary && x.payer);
  if (choices.length === 1) { setIdentity(profile, choices[0]); return { needed: true, set: choices[0], choices, country: r.name }; }
  return { needed: true, choices, country: r.name, reason: choices.length ? `the account's ad sets carry ${choices.length} different ${r.name} identities: choose the one this gym advertises as` : `no ad set in this ad account names a ${r.name} beneficiary and payer yet: publish one ad by hand in Ads Manager (it asks for the verified advertiser), then open this screen again` };
}
/**
 * A callout with no pin gets one from the account (2026-10-07; the owner's rule: the most used). F45 Xinyi's
 * first Publish Ads screen said "信義區: no usable pin" while the account's 106 ad sets pin on three Meta places.
 * The pin the account's ad sets have used most — from the From the ad account reading when there is one
 * (no call), else read from the ad sets — is written into the profile for every callout without one, at the
 * radius it ran with; an account that has never pinned anywhere takes the gym's own location point at the
 * default radius; neither → said, nothing written. The owner changes it on Targeting & budget like any pin.
 */
export async function findPin(profile, client, { callouts = [], reading = null } = {}) {
  const geo = ((profile.targeting_defaults ||= {}).geo ||= {}); geo.radius_pins ||= [];
  const missing = [...new Set(callouts.map((c) => String(c || "").trim()).filter(Boolean))].filter((c) => !pinUsable(pinFor(profile, c).pin));
  if (!missing.length) return { needed: false, filled: [] };
  let pins = Array.isArray(reading?.pins) ? reading.pins : null, from = "the From the ad account reading";
  if (!pins) {
    if (!profile.meta_assets?.ad_account_id) return { needed: true, filled: [], reason: "pick the gym's ad account on the Meta link page first" };
    pins = await client.historyPins(profile.meta_assets.ad_account_id); from = "the ad account's ad sets";
  }
  const usable = pins.filter((p) => (p.kind === "place" ? /^\d{5,20}$/.test(String(p.key || "")) : Number.isFinite(p.lat) && Number.isFinite(p.lng))).sort((a, b) => (b.adsets || 0) - (a.adsets || 0));
  const best = usable[0], filled = [];
  if (best) {
    for (const c of missing) {
      const pin = { label: best.name || `${c} (from the ad account)`, postal_code: "", lat: Number.isFinite(best.lat) ? best.lat : null, lng: Number.isFinite(best.lng) ? best.lng : null, radius_km: Number.isFinite(best.radius_km) ? Math.min(RADIUS_MAX, Math.max(RADIUS_MIN, best.radius_km)) : DEFAULT_RADIUS_KM, location_types: Array.isArray(best.location_types) && best.location_types.length ? best.location_types : ["home", "recent"], place_key: best.kind === "place" ? String(best.key) : "", place_name: best.kind === "place" ? best.name || "" : "", callouts: [c], source: "account-history" };
      geo.radius_pins.push(pin);
      filled.push({ callout: c, pin, from, adsets: best.adsets || 0, example: best.example || null, others: usable.slice(1, 4).map((p) => ({ name: p.name || `${p.lat}, ${p.lng}`, radius_km: p.radius_km, adsets: p.adsets || 0 })) });
    }
    return { needed: true, filled };
  }
  const loc = (profile.locations || []).find((l) => Number.isFinite(l?.lat) && Number.isFinite(l?.lng));
  if (!loc) return { needed: true, filled: [], reason: "no ad set in this account has pinned anywhere yet, and the gym's location has no point on the map: add a pin on Targeting & budget" };
  for (const c of missing) {
    const pin = { label: loc.label || c, postal_code: loc.postal_code || "", lat: loc.lat, lng: loc.lng, radius_km: DEFAULT_RADIUS_KM, location_types: ["home", "recent"], place_key: "", place_name: "", callouts: [c], source: "gym-location" };
    geo.radius_pins.push(pin);
    filled.push({ callout: c, pin, from: "the gym's own location (no ad set in this account has pinned anywhere yet)", adsets: 0, example: null, others: [] });
  }
  return { needed: true, filled };
}
export function setIdentity(profile, c) {
  const m = (profile.meta_assets ||= {}), r = regulatedFor(profile);
  if (!r) return profile;
  m[r.fields[0]] = String(c.beneficiary); m[r.fields[1]] = String(c.payer);
  (m.labels ||= {})[r.label] = `from ${c.adsets} existing ad set(s), e.g. "${c.example}"`;
  return profile;
}
/** The Singapore names, kept for the callers and tests that use them: the rule is per country now (REGULATED). */
export const findSingaporeIdentity = findIdentity, setSingaporeIdentity = setIdentity;

/** The kept ads of a batch from its folder: batch.json, the picks, the Stories versions on disk. */
export function keptAds(batchDir) {
  const batch = JSON.parse(readFileSync(join(batchDir, "batch.json"), "utf-8"));
  const review = existsSync(join(batchDir, "review.json")) ? JSON.parse(readFileSync(join(batchDir, "review.json"), "utf-8")) : { ads: {}, photos: {} };
  const stories = existsSync(join(batchDir, "stories.json")) ? JSON.parse(readFileSync(join(batchDir, "stories.json"), "utf-8")) : null;
  const storyOf = new Map((stories?.ads || []).filter((s) => existsSync(join(batchDir, s.file))).map((s) => [s.folder, s.file]));
  const excludedPhotos = new Set(Object.entries(review.photos || {}).filter(([, v]) => v === "exclude").map(([k]) => k));
  // A video with a line no take passed for (2026-11-15) is shown to the owner flagged and is never published until he has decided that line: an ad not looked at counts as kept, and this one must not.
  // A testimonial that states a weight figure or shows before-and-after (2026-11-22, the owner: "Flag and let me decide") is kept only on his own Keep.
  return batch.ads.filter((a) => review.ads?.[a.folder] !== "exclude" && !a.photos.some((p) => excludedPhotos.has(p)) && !a.video?.flags?.length && !(a.video?.decide?.length && review.ads?.[a.folder] !== "keep"))
    .map((a) => ({ folder: a.folder, file: a.file, location: a.location, words: a.words, story: storyOf.get(a.folder) || (a.story_file && existsSync(join(batchDir, a.story_file)) ? a.story_file : null), ...(a.format ? { format: a.format } : {}), ...(a.video_file ? { video: a.video_file, seconds: a.video?.seconds ?? null, ...(a.video?.style ? { video_style: a.video.style } : {}), ...(a.video?.id ? { video_id: a.video.id } : {}), ...(["active", "paper", "real", "testimonial", "instagram"].includes(a.video?.kind) ? { video_kind: a.video.kind } : {}), ...(a.video?.coach?.name ? { video_coach: a.video.coach.name } : {}) } : {}) }));
}

/** POST a creative; a feature Meta refuses by name is dropped and the post retried; the opt-out as a whole refused → made without it, said so. */
export async function postCreative(client, account, spec, log = console.log) {
  const dropped = [];
  for (;;) {
    try {
      const r = await client.post(`${account}/adcreatives`, spec);
      const kept = Object.keys(spec.degrees_of_freedom_spec?.creative_features_spec || {});
      return { ...r, enhancements: kept.length ? "opted out" : "not opted out — switch Advantage+ creative enhancements off in Ads Manager", opted_out: kept, ...(dropped.length ? { opt_out_refused: dropped } : {}) };
    } catch (e) {
      if (!(e instanceof MetaError) || e.code !== 100 || !spec.degrees_of_freedom_spec) throw e;
      const named = Object.keys(spec.degrees_of_freedom_spec.creative_features_spec).find((k) => e.message.includes(k));
      if (named) { log(`  note: Meta refused the "${named}" opt-out (${e.message}); retrying without it`); dropped.push(named); delete spec.degrees_of_freedom_spec.creative_features_spec[named]; continue; }
      if (!/degrees_of_freedom|creative_features|enhancement/i.test(e.message)) throw e;
      log(`  note: Meta did not accept the enhancements opt-out (${e.message}); creating the creative without it`);
      dropped.push(...Object.keys(spec.degrees_of_freedom_spec.creative_features_spec)); delete spec.degrees_of_freedom_spec;
    }
  }
}

/** A fresh record for a batch's publishing: every Meta id lands here as it is made. */
export const freshRecord = (path, { batch_id, account }) => ({ path, batch_id, account, started: new Date().toISOString(), images: {}, campaign: null, adsets: {}, ads: {}, superseded: [], error: null, done: null, runs: [] });
const sha16 = (buf) => createHash("sha256").update(buf).digest("hex").slice(0, 16);
/** What makes a creative the creative it is: its images, words, form, identity and link. A change → a new creative and ad. */
export const creativeKey = (creative, hashes) => sha16(JSON.stringify({ hashes, afs: creative.asset_feed_spec ? { b: creative.asset_feed_spec.bodies, t: creative.asset_feed_spec.titles, d: creative.asset_feed_spec.descriptions, l: creative.asset_feed_spec.link_urls, c: creative.asset_feed_spec.call_to_actions, r: creative.asset_feed_spec.asset_customization_rules } : creative.object_story_spec.link_data, vd: creative.object_story_spec.video_data || undefined, oss: { page_id: creative.object_story_spec.page_id, instagram_user_id: creative.object_story_spec.instagram_user_id || null }, multi: creative.contextual_multi_ads || null }));
const adsetKey = (payload) => sha16(JSON.stringify({ t: payload.targeting, b: payload.daily_budget ?? null, s: payload.bid_strategy ?? null, a: payload.bid_amount ?? null, n: payload.name }));
/**
 * Create what the plan says, in order — images (once per file, by content), the campaign, the ad sets, then
 * each ad's creative and ad — recording every id in `record` as it lands (`outputs/{batch}/publish.json`).
 * A re-run continues: what exists is reused, never made twice; an ad set whose targeting or budget changed
 * is updated in place; an ad whose creative changed (new words, images, form, identity) gets a new creative
 * and a new ad, the old ones kept under `superseded` (still PAUSED on Meta, never deleted here).
 * `first` limits this run to the first N ads of the plan (the live proof), the rest another run.
 */
/** Meta's limit on the ads in one ad set — paused ones count; archived and deleted ones do not. */
export const ADSET_MAX_ADS = 50;
/**
 * What a create would do to each ad of the plan, worked out from the files alone — no Meta call, nothing written:
 * `same` (on Meta as it is), `fresh` (not on Meta yet), `remade` (on Meta, but its files or words changed: a new
 * creative and ad, the old ad left beside it). And the room in each ad set (2026-11-18: BFIT's ad set held exactly 50,
 * so two remade video ads were refused after their upload): `have` — the ads the app knows it holds (the record's, the
 * replaced ones still there, or Meta's own count when a run has read it) — `adds`, `after`, and when that passes the
 * limit, how many old ads archiving the replaced ones would clear (`replaced`) and how many would still be over (`short`).
 *
 * Ads taken out (2026-11-28, more ads for a merged batch whose ad set held 49 of 50): `removed` — the ads on the
 * record, not archived, that the plan no longer has (excluded on Pick Ads since they were made). They still sit in the
 * ad set and count. Per ad set `taken_out` (how many), and where it would be over: `removed` (the ones the owner's
 * second tick would archive, if they are paused when the run starts) and `short_after` (still over with those gone too).
 */
const SHA_SEEN = new Map();
export function remakePreview(plan, record, batchDir, { first = null } = {}) {
  const rec = record || {}, ads = first ? plan.ads.slice(0, first) : plan.ads;
  // A file's hash is kept while the file is as it was (the publish screen asks on every change of a setting).
  const sha = (file) => { try { const p = join(batchDir, file), st = statSync(p), k = `${p}:${st.mtimeMs}:${st.size}`; if (!SHA_SEEN.has(k)) SHA_SEEN.set(k, sha16(readFileSync(p))); return SHA_SEEN.get(k); } catch { return null; } };
  const out = { same: 0, fresh: [], remade: [], removed: [], by_adset: {}, archive: 0, short: 0, archive_removed: 0, short_after: 0 };
  const inPlan = new Set(plan.ads.map((a) => a.folder));
  out.removed = Object.entries(rec.ads || {}).filter(([folder, a]) => a?.id && !a.archived && !inPlan.has(folder)).map(([folder, a]) => ({ folder, adset: a.adset, ad_id: a.id }));
  for (const ad of ads) {
    const had = rec.ads?.[ad.folder];
    if (!had?.id) { out.fresh.push({ folder: ad.folder, adset: ad.adset }); continue; }
    const square = rec.images?.[sha(ad.image.file)]?.hash || null, story = ad.story ? rec.images?.[sha(ad.story.file)]?.hash || null : null;
    const vkey = ad.video ? sha(ad.video.file) : null, known = square && (!ad.story || story) && (!ad.video || rec.videos?.[vkey]?.id);
    if (known && !had.archived && had.key === creativeKey(ad.creative, { square, story, ...(vkey ? { video: vkey } : {}) })) { out.same++; continue; }
    out.remade.push({ folder: ad.folder, adset: ad.adset, old_id: had.id, why: known ? "its words, form or identity changed" : ad.video && !rec.videos?.[vkey]?.id ? "its video changed" : "its image changed" });
  }
  for (const set of plan.adsets) {
    const c = set.callout, onRecord = Object.values(rec.ads || {}).filter((a) => a.adset === c && !a.archived).length + (rec.superseded || []).filter((s) => s.folder && s.adset === c && !s.archived).length;
    const have = rec.adsets?.[c]?.id ? Math.max(onRecord, rec.adsets[c].on_meta?.ads || 0) : 0;
    const fresh = out.fresh.filter((a) => a.adset === c).length, remade = out.remade.filter((a) => a.adset === c).length, after = have + fresh + remade;
    const over = after > ADSET_MAX_ADS, short = over ? Math.max(0, after - remade - ADSET_MAX_ADS) : 0;
    const takenOut = out.removed.filter((a) => a.adset === c).length, shortAfter = Math.max(0, short - takenOut);
    out.by_adset[c] = { have, adds: fresh + remade, after, over, replaced: over ? remade : 0, short, taken_out: takenOut, removed: over ? takenOut : 0, short_after: over ? shortAfter : 0 };
    out.archive += over ? remade : 0; out.short += short; out.archive_removed += over ? takenOut : 0; out.short_after += over ? shortAfter : 0;
  }
  return out;
}
/** A video is asked about every few seconds until Meta has processed it, for this long at most. */
export const VIDEO_POLL_MS = 4000, VIDEO_READY_MS = 6 * 60000;
/**
 * Meta's temporary errors are tried again (2026-11-22). F45 Xinyi's create stopped at its 17th ad on "Something went
 * wrong. Please try again later", and the run had to be started again by hand. An error Meta itself marks temporary
 * (`is_transient`), its "service temporarily unavailable" (code 2), an "unknown error" from its server (code 1 with a
 * 5xx) or a "try again later" is waited out — `TRANSIENT_WAITS` — and asked again, three times at most; then the run
 * stops in words as before. A connection that dropped is never retried on a write (the object may have been made).
 */
export const TRANSIENT_WAITS = [3000, 10000, 30000];
export const isTransient = (e) => !!e && e.name === "MetaError" && (e.transient === true || e.code === 2 || (e.code === 1 && Number(e.status) >= 500) || /try again later|temporarily unavailable/i.test(String(e.message || "")));
export async function createPlan(plan, { client: given, batchDir, record, log = console.log, first = null, archiveReplaced = false, archiveRemoved = false, wait = (ms) => new Promise((r) => setTimeout(r, ms)), waits = TRANSIENT_WAITS }) {
  if (!plan.ready) throw new Error(`the plan has problems: ${plan.problems.join("; ")}`);
  let retried = 0;
  const again = async (what, fn) => { for (let i = 0; ; i++) { try { return await fn(); } catch (e) { if (!isTransient(e) || i >= waits.length) throw e; retried++; log(`  Meta answered with a temporary error on ${what} (${scrubTokens(e.message)}): trying again in ${Math.round(waits[i] / 1000)} s (${i + 1} of ${waits.length})`); await wait(waits[i]); } } };
  const client = { ...given, post: (...a) => again(String(a[0]), () => given.post(...a)), get: (...a) => again(String(a[0]), () => given.get(...a)) };
  const rec = record, account = plan.account;
  const save = () => writeWhole(rec.path, JSON.stringify({ ...rec, path: undefined }, null, 2) + "\n");
  const run = { started: new Date().toISOString(), made: { images: 0, videos: 0, campaign: 0, adsets: 0, creatives: 0, ads: 0 }, reused: { images: 0, videos: 0, campaign: 0, adsets: 0, ads: 0 }, updated: { campaign: 0, adsets: 0 }, superseded: 0, first: first ?? null };
  rec.runs.push(run); rec.error = null; rec.done = null; save();
  const fail = (step, what, e) => { rec.error = { step, what, message: scrubTokens(e.message), code: e.code ?? null, trace: e.trace ?? null, at: new Date().toISOString() }; save(); throw e; };
  const image = async (img) => {
    const bytes = readFileSync(join(batchDir, img.file));
    const key = sha16(bytes);
    if (rec.images[key]?.hash) { run.reused.images++; return rec.images[key].hash; }
    try {
      const r = await client.post(`${account}/adimages`, { bytes: bytes.toString("base64"), name: img.name });
      const first = Object.values(r.images || {})[0];
      if (!first?.hash) throw new Error(`the image upload answered without a hash: ${JSON.stringify(r).slice(0, 200)}`);
      rec.images[key] = { hash: first.hash, file: img.file, name: img.name, at: new Date().toISOString() }; run.made.images++; save();
      log(`· image ${img.file}: ${first.hash}`);
      return first.hash;
    } catch (e) { fail("image", img.file, e); }
  };
  /**
   * A video: uploaded once per file, by content, into the ad account's library; then Meta processes it, and a creative
   * cannot be made from it until it is ready — so its state is asked every few seconds (`wait`), for a few minutes at
   * most. A video still processing after that stops the run in words, with its id on record: the next create asks
   * again and uploads nothing twice.
   */
  const video = async (vid) => {
    const bytes = readFileSync(join(batchDir, vid.file));
    const key = sha16(bytes);
    rec.videos ||= {};
    try {
      if (rec.videos[key]?.id) run.reused.videos++;
      else {
        const r = await client.uploadVideo(account, { bytes, name: vid.name });
        if (!r?.id) throw new Error(`the video upload answered without an id: ${JSON.stringify(r).slice(0, 200)}`);
        rec.videos[key] = { id: r.id, file: vid.file, name: vid.name, bytes: bytes.length, at: new Date().toISOString(), ready: null }; run.made.videos++; save();
        log(`· video ${vid.file}: ${r.id} (${(bytes.length / 1e6).toFixed(1)} MB) — Meta is processing it`);
      }
      const had = rec.videos[key];
      if (!had.ready) {
        for (let i = 0; ; i++) {
          const s = await client.videoStatus(had.id);
          if (s.state === "ready") { had.ready = new Date().toISOString(); save(); log(`· video ${had.id}: ready`); break; }
          if (s.state === "error") throw new Error(`Meta could not process the video ${vid.file} (${JSON.stringify(s.status).slice(0, 200)})`);
          if (i >= Math.ceil(VIDEO_READY_MS / VIDEO_POLL_MS)) throw new Error(`Meta is still processing the video ${vid.file} after ${Math.round(VIDEO_READY_MS / 60000)} minutes: nothing is lost — press Continue creating in a few minutes`);
          if (i === 0 || i % 5 === 4) log(`  video ${had.id}: ${s.state}…`);
          await wait(VIDEO_POLL_MS);
        }
      }
      return { id: had.id, key };
    } catch (e) { fail("video", vid.file, e); }
  };
  /** Is a recorded object still usable on Meta? A campaign or ad set archived or deleted in Ads Manager cannot take new
   *  ads ("Archived ad sets may only contain archived or deleted ads", Aether Athletics 2026-10-10): it is set aside as
   *  superseded, with what lived under it, and made again. A read that fails leaves the record as it is. */
  const goneOnMeta = async (id) => {
    try { const r = await client.get(id, { fields: "status,effective_status" }); return [r?.status, r?.effective_status].map((x) => String(x || "").toUpperCase()).find((x) => x === "ARCHIVED" || x === "DELETED") || null; }
    catch { return null; }
  };
  const supersedeAds = (callout, why) => { for (const [folder, had] of Object.entries(rec.ads)) if (!callout || had.adset === callout) { rec.superseded.push({ folder, ...had, why, at: new Date().toISOString() }); delete rec.ads[folder]; run.superseded++; } };
  // The campaign: made once; a changed name or budget is updated in place; one archived on Meta is made again, with its ad sets and ads.
  try {
    if (rec.campaign?.id) {
      const gone = await goneOnMeta(rec.campaign.id);
      if (gone) {
        const why = `the campaign was ${gone.toLowerCase()} on Meta`;
        log(`· campaign ${rec.campaign.id}: ${gone.toLowerCase()} on Meta — making a new one, with its ad sets and ads`);
        supersedeAds(null, why);
        for (const [callout, had] of Object.entries(rec.adsets)) { rec.superseded.push({ step: "adset", callout, ...had, why, at: new Date().toISOString() }); delete rec.adsets[callout]; run.superseded++; }
        rec.superseded.push({ step: "campaign", ...rec.campaign, why, at: new Date().toISOString() }); rec.campaign = null; run.superseded++; save();
      }
    }
    if (rec.campaign?.id) {
      const want = { name: plan.campaign.name, ...(plan.campaign.daily_budget != null ? { daily_budget: plan.campaign.daily_budget, bid_strategy: plan.campaign.bid_strategy } : {}) };
      // A budget changed by hand in Ads Manager is never overwritten (2026-11-23): left as it is there until the owner chooses.
      if (want.daily_budget != null && rec.campaign.daily_budget != null && want.daily_budget !== rec.campaign.daily_budget) {
        let liveBudget = null; try { liveBudget = (await client.get(rec.campaign.id, { fields: "daily_budget" }))?.daily_budget ?? null; } catch { /* a read that fails leaves the update as it was */ }
        if (liveBudget != null && Number(liveBudget) !== Number(rec.campaign.daily_budget) && Number(liveBudget) !== Number(want.daily_budget)) {
          const u = budgetUnits(plan.currency || "SGD");
          (run.kept_on_meta ||= []).push({ campaign: true, parts: [{ kind: "campaign_budget", meta: Number(liveBudget) / u, app: want.daily_budget / u }] });
          log(`· campaign: its budget was changed in Ads Manager (${plan.currency} ${Number(liveBudget) / u} a day, the app sent ${plan.currency} ${rec.campaign.daily_budget / u}) — left as it is there; choose on the Publish screen after a pull`);
          delete want.daily_budget; delete want.bid_strategy;
        }
      }
      const changed = Object.entries(want).filter(([k, v]) => rec.campaign[k] !== v);
      if (changed.length) { await client.post(rec.campaign.id, Object.fromEntries(changed)); Object.assign(rec.campaign, Object.fromEntries(changed), { updated: new Date().toISOString() }); run.updated.campaign++; save(); log(`· campaign ${rec.campaign.id}: updated ${changed.map(([k]) => k).join(", ")}`); }
      else { run.reused.campaign++; log(`· campaign: already made (${rec.campaign.id}) — reused`); }
    } else {
      const r = await client.post(`${account}/campaigns`, plan.campaign);
      rec.campaign = { id: r.id, name: plan.campaign.name, daily_budget: plan.campaign.daily_budget ?? null, bid_strategy: plan.campaign.bid_strategy ?? null, at: new Date().toISOString() }; run.made.campaign++; save();
      log(`· campaign: ${r.id} "${plan.campaign.name}"`);
    }
  } catch (e) { fail("campaign", plan.campaign.name, e); }
  // The ad sets this run needs (those with an ad to make): made once per callout; changed targeting or budget updated.
  const adsToMake = first ? plan.ads.slice(0, first) : plan.ads;
  const callouts = [...new Set(adsToMake.map((a) => a.adset))];
  const setFacts = (set) => ({ callout: set.callout, audience: set.audience, pin: set.pin?.label || set.pin?.place_name || null, place_key: set.pin?.place_key || null, radius_km: set.pin?.radius_km ?? null, age_min: set.age_min, age_max: set.age_max, gender: set.gender, preset: set.preset?.name || null, preset_id: set.preset?.id || null, level: plan.budget.level, daily: set.budget?.daily ?? plan.budget.daily, bid_strategy: plan.budget.bid_strategy });
  const adFacts = (ad) => ({ ...(ad.format ? { format: ad.format } : {}), ...(ad.video ? { video: true, seconds: ad.video.seconds ?? null, ...(ad.video.style ? { video_style: ad.video.style } : {}), ...(ad.video.kind ? { video_kind: ad.video.kind } : {}), ...(ad.video.coach ? { video_coach: ad.video.coach } : {}) } : {}), has_story: !!ad.story, form_id: plan.lead_form_id, instagram_user_id: plan.instagram_user_id, cta: plan.words.cta, headline: plan.words.headline, message: plan.words.message, description: plan.words.description, placeholders: plan.words.placeholders.length > 0, copies: ad.copies || [], headlines: ad.headlines || [], text_options: (ad.copies || []).length || 1, title_options: (ad.headlines || []).length || 1, name: ad.name });
  const madeNow = new Set();
  for (const callout of callouts) {
    const set = plan.adsets.find((x) => x.callout === callout);
    const key = adsetKey(set.payload);
    let had = rec.adsets[callout];
    if (!had?.id) madeNow.add(callout);
    try {
      if (had?.id) {
        const gone = await goneOnMeta(had.id);
        if (gone) {
          const why = `the ad set was ${gone.toLowerCase()} on Meta`;
          log(`· ad set ${callout}: ${had.id} ${gone.toLowerCase()} on Meta — making a new one; its ads will be made again`);
          supersedeAds(callout, `its ad set was ${gone.toLowerCase()} on Meta`);
          rec.superseded.push({ step: "adset", callout, ...had, why, at: new Date().toISOString() }); delete rec.adsets[callout]; run.superseded++; had = null; madeNow.add(callout); save();
        }
      }
      if (had?.id) {
        const prevDaily = had.facts?.daily ?? null;
        had.facts = setFacts(set);
        if (had.key === key) { run.reused.adsets++; save(); log(`· ad set ${callout}: already made (${had.id}) — reused`); continue; }
        const { name, targeting, daily_budget, bid_strategy, bid_amount } = set.payload;
        // A change made by hand in Ads Manager is never overwritten (2026-11-22): the ad set keeps its targeting there until the owner chooses (Publish Ads or Review Data).
        let live = null, liveBudget = null; try { const got = await client.get(had.id, { fields: "targeting,daily_budget" }); live = got?.targeting || null; liveBudget = got?.daily_budget ?? null; } catch { /* a read that fails leaves the update as it was */ }
        const hand = changedByHand(had, live, presetsOf(resolve(batchDir, "..", "..")));
        // Its budget too (2026-11-23): what the app last sent (the record's, else its setting then) against Meta's now.
        const u = budgetUnits(plan.currency || "SGD"), sentBudget = had.daily_budget ?? (prevDaily != null ? Math.round(prevDaily * u) : null);
        const handBudget = daily_budget != null && liveBudget != null && sentBudget != null && Number(liveBudget) !== Number(sentBudget) && Number(liveBudget) !== Number(daily_budget);
        if (handBudget) hand.push({ kind: "adset_budget", meta: `${plan.currency} ${Number(liveBudget) / u} a day`, app: `${plan.currency} ${sentBudget / u} a day` });
        if (hand.length) { (run.kept_on_meta ||= []).push({ callout, parts: hand }); log(`· ad set ${callout}: changed in Ads Manager (${hand.map((h) => `${h.meta}, the app sent ${h.app}`).join("; ")}) — left as it is there; choose on the Publish screen after a pull`); }
        const handTargeting = hand.some((h) => h.kind !== "adset_budget");
        await client.post(had.id, { name, ...(handTargeting ? {} : { targeting }), ...(daily_budget != null && !handBudget ? { daily_budget, bid_strategy } : {}), ...(bid_amount != null ? { bid_amount } : {}) });
        Object.assign(had, { key: hand.length ? null : key, name, ...(handTargeting ? {} : { targeting }), ...(handBudget ? { daily_budget: sentBudget } : daily_budget != null ? { daily_budget } : {}), updated: new Date().toISOString() }); run.updated.adsets++; save(); log(`· ad set ${callout}: ${had.id} updated (targeting or budget changed)`);
      } else {
        const r = await client.post(`${account}/adsets`, { ...set.payload, campaign_id: rec.campaign.id });
        rec.adsets[callout] = { id: r.id, key, name: set.payload.name, targeting: set.payload.targeting, ...(set.payload.daily_budget != null ? { daily_budget: set.payload.daily_budget } : {}), facts: setFacts(set), at: new Date().toISOString() }; run.made.adsets++; save();
        log(`· ad set ${callout}: ${r.id}`);
      }
    } catch (e) { fail("adset", callout, e); }
  }
  /*
   * Room in each ad set, before anything is uploaded (2026-11-18). Meta allows ADSET_MAX_ADS ads in an ad set and counts
   * the paused ones; a remade ad is a NEW ad beside the old one. So for every ad set this run adds to (one made in this
   * run is empty), Meta is asked how many ads it holds — a read that fails leaves the record's own count — and when the
   * new ads would not fit: with `archiveReplaced` (the owner's tick on the create confirmation) the old ads being
   * replaced are archived first, only the paused ones, each noted on the record; without it, or when that would not
   * clear enough, the run stops here in words. An archived ad can never be turned on again, so it is never done unasked.
   * The ads the owner took out on Pick Ads after they were made (2026-11-28) still sit in the ad set: with
   * `archiveRemoved` (a second tick) the PAUSED ones are archived too — one that is switched on never is.
   */
  const pre = remakePreview(plan, rec, batchDir, { first });
  for (const callout of callouts) {
    const fresh = pre.fresh.filter((a) => a.adset === callout), remade = pre.remade.filter((a) => a.adset === callout), adds = fresh.length + remade.length;
    if (!adds || madeNow.has(callout)) continue;
    const set = rec.adsets[callout];
    let have = pre.by_adset[callout]?.have ?? 0, live = null;
    try { live = (await client.adsetAds(set.id)).filter((a) => !/^(ARCHIVED|DELETED)$/i.test(String(a.status || "")) && !/^(ARCHIVED|DELETED)$/i.test(String(a.effective_status || ""))); have = live.length; set.on_meta = { ads: have, at: new Date().toISOString() }; save(); }
    catch { /* the record's own count stands */ }
    const over = have + adds - ADSET_MAX_ADS;
    if (over <= 0) continue;
    // The old ads this run replaces that may be archived: paused ones (one switched on is the owner's to pause first).
    const paused = remade.filter((a) => !live || live.some((x) => String(x.id) === String(a.old_id) && String(x.status).toUpperCase() === "PAUSED"));
    const n = (k, w = "ad") => `${k} ${w}${k === 1 ? "" : "s"}`;
    const facts = `the ad set ${callout} holds ${n(have)} on Meta and this run adds ${adds} (${[fresh.length && `${fresh.length} new`, remade.length && `${remade.length} to replace an older version`].filter(Boolean).join(", ")}): Meta allows ${ADSET_MAX_ADS} in an ad set, paused ones included`;
    // The ads taken out of the plan that are still in this ad set: only the paused ones may be archived, and only when Meta said which are.
    const removed = pre.removed.filter((a) => a.adset === callout), pausedRemoved = live ? removed.filter((a) => live.some((x) => String(x.id) === String(a.ad_id) && String(x.status).toUpperCase() === "PAUSED")) : [];
    const stillOn = live ? removed.filter((a) => live.some((x) => String(x.id) === String(a.ad_id) && String(x.status).toUpperCase() !== "PAUSED")).length : 0;
    const could = paused.length + pausedRemoved.length, can = (archiveReplaced ? paused.length : 0) + (archiveRemoved ? pausedRemoved.length : 0);
    try {
      if (removed.length && could < over) throw new Error(`${facts}. ${n(removed.length)} you took out on Pick Ads ${removed.length === 1 ? "is" : "are"} still in it${stillOn ? `, ${stillOn} of them switched on` : ""}${live ? "" : " (Meta could not be asked which are paused)"}: archiving the ${n(could)} that ${could === 1 ? "is" : "are"} paused would still leave it ${over - could} over. Pause ${stillOn ? "the ones still on" : "and take out more"} (Review Data → Pause on Meta, or Ads Manager), or exclude some of the new ads on Pick Ads. Nothing was uploaded.`);
      if (removed.length && can < over) throw new Error(`${facts}. Nothing was uploaded. Press Continue creating and tick ${[!archiveReplaced && paused.length && `"Archive the old ads these replace" (${n(paused.length, "old ad")})`, !archiveRemoved && pausedRemoved.length && `"Archive the ads you took out" (${n(pausedRemoved.length, "paused ad")})`].filter(Boolean).join(" and ")}; an archived ad can never be turned on again.`);
      if (!removed.length && paused.length < over) throw new Error(`${facts}. ${paused.length ? `Archiving the ${n(paused.length, "old ad")} being replaced would still leave it ${over - paused.length} over` : "None of the new ads replaces an old one that could be archived"}: archive ${n(over - (archiveReplaced ? paused.length : 0))} of this ad set in Ads Manager, or exclude some ads on Pick Ads. Nothing was uploaded.`);
      if (!removed.length && !archiveReplaced) throw new Error(`${facts}. Nothing was uploaded. Press Continue creating and tick "Archive the old ads these replace" (${n(paused.length, "old ad")}; an archived ad can never be turned on again), or archive ${n(over)} of this ad set in Ads Manager yourself.`);
    } catch (e) { fail("room", callout, e); }
    for (const a of archiveRemoved ? pausedRemoved : []) {
      try { await client.post(a.ad_id, { status: "ARCHIVED" }); } catch (e) { fail("archive", a.folder, e); }
      Object.assign(rec.ads[a.folder], { archived: new Date().toISOString().slice(0, 10), archived_why: `archived to make room: you took this ad out on Pick Ads, it was paused, and the ad set held ${have} of Meta's ${ADSET_MAX_ADS} ads` });
      run.archived = (run.archived || 0) + 1; run.archived_removed = (run.archived_removed || 0) + 1; save();
      log(`· ad ${a.folder}: ${a.ad_id} archived to make room (you took it out, and it was paused)`);
    }
    for (const a of archiveReplaced ? paused : []) {
      try { await client.post(a.old_id, { status: "ARCHIVED" }); } catch (e) { fail("archive", a.folder, e); }
      Object.assign(rec.ads[a.folder], { archived: new Date().toISOString().slice(0, 10), archived_why: `archived to make room: the ad set held ${have} of Meta's ${ADSET_MAX_ADS} ads and this ad was made again` });
      run.archived = (run.archived || 0) + 1; save();
      log(`· ad ${a.folder}: the old ad ${a.old_id} archived to make room (the ad set held ${have} of ${ADSET_MAX_ADS})`);
    }
  }
  // Each ad: its images, its creative, the ad. A creative that changed means a new creative and ad.
  for (const ad of adsToMake) {
    // A video ad: its poster frame as the image, the video itself by content. (An image ad's hashes are as they always were, so no key of an ad already on Meta changes.)
    const up = ad.video ? await video(ad.video) : null;
    const hashes = { square: await image(ad.image), story: ad.story ? await image(ad.story) : null, ...(up ? { video: up.key } : {}) };
    const key = creativeKey(ad.creative, hashes), had = rec.ads[ad.folder];
    if (had?.id && had.key === key && !had.archived) { had.facts = adFacts(ad); run.reused.ads++; save(); continue; }
    if (had?.id) { rec.superseded.push({ folder: ad.folder, ...had, why: "the creative changed (words, images, form or identity)", at: new Date().toISOString() }); delete rec.ads[ad.folder]; run.superseded++; save(); log(`· ad ${ad.folder}: ${had.id} no longer matches the plan — making a new creative and ad`); }
    const spec = filledSpec(ad, hashes, up ? up.id : null);
    let creative;
    try { creative = await postCreative(client, account, spec, log); run.made.creatives++; } catch (e) { fail("creative", ad.folder, e); }
    try {
      const r = await client.post(`${account}/ads`, { ...ad.payload, adset_id: rec.adsets[ad.adset].id, creative: { creative_id: creative.id } });
      rec.ads[ad.folder] = { id: r.id, creative_id: creative.id, adset: ad.adset, key, hashes, ...(up ? { video_id: up.id } : {}), facts: adFacts(ad), enhancements: creative.enhancements, ...(creative.opt_out_refused ? { opt_out_refused: creative.opt_out_refused } : {}), at: new Date().toISOString() };
      run.made.ads++; save();
      log(`· ad ${ad.folder}: ${r.id} (creative ${creative.id}, ${creative.enhancements})`);
    } catch (e) { rec.orphan_creatives = [...(rec.orphan_creatives || []), { folder: ad.folder, creative_id: creative.id }]; fail("ad", ad.folder, e); }
  }
  run.finished = new Date().toISOString(); if (retried) run.retried = retried;
  rec.done = Object.keys(rec.ads).length >= plan.ads.length ? run.finished : null;
  save();
  return { run, campaign: rec.campaign, adsets: rec.adsets, ads: Object.keys(rec.ads).length, of: plan.ads.length, url: adsManagerUrl(account, rec.campaign.id) };
}

/** An ad's creative as it is posted: the plan's, with its media as Meta knows it (image hashes, the video's id). */
function filledSpec(ad, hashes, videoId = null) {
  const spec = structuredClone(ad.creative);
  if (videoId) { spec.object_story_spec.video_data.video_id = videoId; spec.object_story_spec.video_data.image_hash = hashes.square; }
  // (An ad with several texts and no Stories version lists ONE image under both placement labels: before 2026-11-27 its
  // second, missing image was written to, and a create of such an ad stopped with "Cannot set properties of undefined".)
  else if (spec.asset_feed_spec) { spec.asset_feed_spec.images[0].hash = hashes.square; if (spec.asset_feed_spec.images[1]) spec.asset_feed_spec.images[1].hash = hashes.story; }
  else spec.object_story_spec.link_data.image_hash = hashes.square;
  return spec;
}

// ── One ad first, checked by the owner, then the rest; the WhatsApp number by hand (2026-12-01) ──────────────────────
// Aether's first test ad went up right by the app's lights and wrong in Ads Manager: the form the app had made opened
// the Page's primary WhatsApp number whatever number was sent with it, and the ad's Identity → WhatsApp phone number
// was the Page's too. Neither can be set or read through the API (tried: the form's business_phone_number, the ad
// set's promoted_object.whatsapp_phone_number, Meta's own copy of a hand-fixed ad given another creative — the
// Identity number is lost with the creative). The owner's ruling: ALWAYS one ad first; he checks it in Ads Manager and
// fixes what is wrong; the app makes the rest; he then sets the WhatsApp number on every ad by hand. These are the
// facts the screen's steps are built from, from the files alone.
/** The first ad this app put on Meta for a campaign (the one to check before the rest), or null. */
export function firstAdOf(record) {
  const ads = Object.entries(record?.ads || {}).filter(([, a]) => a?.id && !a.archived).sort((a, b) => String(a[1].at || "").localeCompare(String(b[1].at || "")));
  return ads.length ? { folder: ads[0][0], ad_id: String(ads[0][1].id), creative_id: ads[0][1].creative_id || null, adset: ads[0][1].adset || null } : null;
}
/** The ads on Meta as the app last made them: changes when an ad is added or given another creative (a hand-set WhatsApp number is lost with the creative). */
export const adsSignature = (record) => sha16(Object.entries(record?.ads || {}).filter(([, a]) => a?.id && !a.archived).map(([f, a]) => `${f}:${a.creative_id || ""}`).sort().join("|"));
/**
 * Where a campaign stands on the owner's two checks. `first`: a campaign of more than one ad starts with ONE (`one_first`);
 * once it is on Meta it waits for his tick (`settings.checked.first_ad` = that ad's id). `whatsapp`: where the gym's lead
 * forms end on WhatsApp, every ad's Identity → WhatsApp phone number is set by hand once all are uploaded; his tick is kept
 * with the ads' signature, so an ad made or remade later asks again.
 */
export function uploadChecks(plan, record, settings, { whatsapp = null, formWhatsapp = false } = {}) {
  const made = Object.values(record?.ads || {}).filter((a) => a?.id && !a.archived).length, total = plan?.counts?.ads || 0, first = firstAdOf(record), sig = adsSignature(record), c = settings?.checked || {};
  const left = (plan?.ads || []).filter((a) => !record?.ads?.[a.folder]?.id).length, needed = !!whatsapp || !!formWhatsapp;
  return {
    one_first: !made && total > 1,
    first: first ? { ...first, checked: String(c.first_ad || "") === first.ad_id, by_hand: record.ads[first.folder].by_hand || null } : null,
    made, total, left, complete: !!record?.done,
    whatsapp: { needed, number: whatsapp || null, ads: made, sig, done: needed && made > 0 && c.whatsapp === sig, stale: needed && !!c.whatsapp && c.whatsapp !== sig },
  };
}
/**
 * The first ad as the owner left it in Ads Manager, taken onto the record with no write to Meta: `live` is what Meta holds
 * now ({ creative_id, form_id }). A creative made by hand is the ad's creative from now on; when it points at another form,
 * that form is the one the rest of the campaign must use — the caller sets it on the campaign's settings and passes the
 * plan's ad as rebuilt with it, so the next create finds this ad as the plan has it and makes only the others.
 */
export function adoptHandFix(record, folder, live, planAd) {
  const had = record?.ads?.[folder]; if (!had?.id || !live?.creative_id) return { changed: false };
  const formWas = had.facts?.form_id ? String(had.facts.form_id) : null, form = live.form_id ? String(live.form_id) : null;
  const creative = String(live.creative_id) !== String(had.creative_id || ""), formChanged = !!form && form !== formWas;
  if (!creative && !formChanged) return { changed: false, form };
  had.by_hand = { at: new Date().toISOString(), creative_was: had.creative_id || null, ...(formChanged ? { form_was: formWas } : {}) };
  had.creative_id = String(live.creative_id);
  if (formChanged) { had.facts = { ...(had.facts || {}), form_id: form }; if (planAd?.creative) had.key = creativeKey(planAd.creative, had.hashes); }
  return { changed: true, creative, form, form_changed: formChanged, form_was: formWas };
}

// ── Another lead form on ads already on Meta, in place (2026-11-27) ─────────────────────────────────────────────────
// Aether's 49 running ads pointed at a form whose WhatsApp button opened the wrong number. A form cannot be edited, so
// the owner made a new one — and a create would have answered a changed form the only way it knew: 49 NEW paused ads
// beside the old ones (an ad set of 50), the old ones archived for good, every ad's history left behind. This changes
// the form where the ad is: for each ad whose ONLY difference from the campaign's plan is its lead form, a new creative
// is made — the plan's own, the same words, pictures, video and identity, with the new form — and the ad is given it.
// The ad keeps its id, its place in its ad set, its results and its status (on stays on: no status is ever sent);
// nothing is archived and nothing new is added. Meta reviews an edited ad again and its ad set's learning restarts: no
// way of changing a form avoids that. The old creative stays on Meta, unused. An ad that differs in any other way (its
// words, a picture) is not touched here: that is a remake, the create's business.
const withForm = (creative, from, to) => JSON.parse(JSON.stringify(creative).split(`"lead_gen_form_id":${JSON.stringify(String(from))}`).join(`"lead_gen_form_id":${JSON.stringify(String(to))}`));

/**
 * What a form change comes to for a campaign already on Meta, from the files alone (no Meta call, nothing written):
 * `swap` — the ads on Meta that differ from the plan by their form alone, each with the form it has now; `same` — the
 * ones already on the plan's form; `other` — the ones that differ in another way too (a create makes them again);
 * `missing` — plan ads not on Meta yet. `first` is the ad to try on its own: one with no lead and the least spend
 * when the campaign's numbers are given (`stats { ad id: { leads, spend } }`), else the last of them.
 */
export function formSwapPreview(plan, record, { stats = null } = {}) {
  const rec = record || {}, to = String(plan.lead_form_id || ""), out = { to, from: [], swap: [], same: [], other: [], missing: [], first: null };
  for (const ad of plan.ads) {
    const had = rec.ads?.[ad.folder];
    if (!had?.id || had.archived) { out.missing.push(ad.folder); continue; }
    const hashes = had.hashes || {};
    if (had.key === creativeKey(ad.creative, hashes)) { out.same.push(ad.folder); continue; }
    const from = String(had.facts?.form_id || "");
    if (to && from && from !== to && had.key === creativeKey(withForm(ad.creative, to, from), hashes)) {
      const s = stats?.[had.id] || null;
      out.swap.push({ folder: ad.folder, ad_id: had.id, adset: ad.adset, name: ad.name, from, video: !!ad.video, leads: s ? s.leads ?? 0 : null, spend: s ? s.spend ?? 0 : null });
    } else out.other.push({ folder: ad.folder, ad_id: had.id, why: "its words, pictures or identity changed as well as its form" });
  }
  out.from = [...new Set(out.swap.map((x) => x.from))];
  const quiet = out.swap.filter((x) => x.leads === 0).sort((a, b) => (a.spend ?? 0) - (b.spend ?? 0));
  out.first = (quiet[0] || out.swap.at(-1) || null)?.folder || null;
  return out;
}

/**
 * Give the ads their new form, in place. `only` — the folders to do in this run (the owner's one ad first), else every
 * ad the preview lists. Each ad is recorded as it lands (`publish.json`: its new creative and key, the swap under
 * `swaps`), so a run that stops is continued by the next, and a later create finds every swapped ad as the plan has
 * it and remakes nothing. A refusal stops the run in words with what was done kept. Never sends a status.
 */
export async function swapForm(plan, { client: given, batchDir, record, only = null, log = console.log, wait = (ms) => new Promise((r) => setTimeout(r, ms)), waits = TRANSIENT_WAITS }) {
  if (!plan.ready) throw new Error(`the plan has problems: ${plan.problems.join("; ")}`);
  const again = async (what, fn) => { for (let i = 0; ; i++) { try { return await fn(); } catch (e) { if (!isTransient(e) || i >= waits.length) throw e; log(`  Meta answered with a temporary error on ${what} (${scrubTokens(e.message)}): trying again in ${Math.round(waits[i] / 1000)} s`); await wait(waits[i]); } } };
  const client = { ...given, post: (...a) => again(String(a[0]), () => given.post(...a)) };
  const rec = record, account = plan.account, save = () => writeWhole(rec.path, JSON.stringify({ ...rec, path: undefined }, null, 2) + "\n");
  const pre = formSwapPreview(plan, rec), todo = pre.swap.filter((x) => !only || only.includes(x.folder));
  if (only) { const unknown = only.filter((f) => !pre.swap.some((x) => x.folder === f)); if (unknown.length) throw new Error(`${unknown.join(", ")}: not an ad whose form alone differs from the plan (it may be changed already, or differ in another way)`); }
  if (!todo.length) throw new Error(pre.same.length ? "every ad on Facebook already uses this campaign's form" : "no ad on Facebook differs from the plan by its form alone");
  const run = { started: new Date().toISOString(), to: pre.to, from: pre.from, of: todo.length, swapped: 0, finished: null, error: null };
  (rec.form_swaps ||= []).push(run); save();
  for (const x of todo) {
    const ad = plan.ads.find((a) => a.folder === x.folder), had = rec.ads[x.folder];
    let creative;
    try { creative = await postCreative(client, account, filledSpec(ad, had.hashes || {}, ad.video ? had.video_id : null), log); }
    catch (e) { run.error = { step: "creative", what: x.folder, message: scrubTokens(e.message), at: new Date().toISOString() }; save(); throw e; }
    try { await client.post(had.id, { creative: { creative_id: creative.id } }); }
    catch (e) { rec.orphan_creatives = [...(rec.orphan_creatives || []), { folder: x.folder, creative_id: creative.id }]; run.error = { step: "ad", what: x.folder, message: scrubTokens(e.message), at: new Date().toISOString() }; save(); throw e; }
    const at = new Date().toISOString();
    Object.assign(had, { swaps: [...(had.swaps || []), { at, from_form: x.from, to_form: pre.to, from_creative: had.creative_id, to_creative: creative.id }], creative_id: creative.id, key: creativeKey(ad.creative, had.hashes || {}), facts: { ...(had.facts || {}), form_id: pre.to }, enhancements: creative.enhancements, ...(creative.opt_out_refused ? { opt_out_refused: creative.opt_out_refused } : {}) });
    run.swapped++; save();
    log(`· ad ${x.folder}: ${had.id} now uses form ${pre.to} (creative ${creative.id}; it had ${x.from})`);
  }
  run.finished = new Date().toISOString(); save();
  return { run, swapped: run.swapped, left: pre.swap.length - run.swapped, same: pre.same.length, other: pre.other.length, url: adsManagerUrl(account, rec.campaign?.id) };
}

/** Does a form's name name the offer? The whole offer, or the offer without its leading duration ("6 Week …", "六週…"),
 *  or every word of four letters or more — spacing, case and punctuation aside. */
export function namesOffer(formName, offer) {
  const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9\p{Script=Han}]/gu, "");
  const f = norm(formName), o = norm(offer);
  if (!f || !o) return false;
  if (f.includes(o)) return true;
  const shorter = norm(String(offer).replace(/^\s*(\d+\s*(?:weeks?|wks?|days?|months?)|[一二三四五六七八九十\d]+(?:週|周|天|日|個月))\s*/i, ""));
  if (shorter && shorter !== o && f.includes(shorter)) return true;
  const words = String(offer).toLowerCase().match(/[a-z]{4,}/g) || [];
  return words.length > 0 && words.every((w) => f.includes(w));
}

/** Before you create (2026-10-11): what is not a problem for the plan but is usually a mistake, each said in words with where
 *  to fix it — the form that does not name the offer, an ad set pinned on a pin for another callout, no copy or headline
 *  kept, ads without a Stories version. The owner's call: none of these stops the create. */
export function publishReadiness(plan, { formName = null, formWhatsapp = null } = {}) {
  const checks = [];
  const check = (ok, text, where = null) => checks.push({ ok, text, where });
  const offer = plan.offer || null;
  if (plan.lead_form_id) {
    if (!formName) check(null, `the form ${plan.lead_form_id}'s name is not known here: check it is the one for "${offer}"`, "destination");
    else if (namesOffer(formName, offer)) check(true, `the form "${formName}" names the offer`, "destination");
    else check(false, `the form "${formName}" does not name the offer "${offer}": pick the form for this offer, or make one from the template`, "destination");
    // A WhatsApp button on a form this app made (2026-11-27): Meta never shows which number it opens, and one made
    // before the number was sent with it took a number Meta chose. The owner looks in Ads Manager and ticks it.
    const w = formWhatsapp;
    if (w?.whatsapp && w.made_here) {
      if (w.checked?.number) check(true, `you checked the form's WhatsApp button in Ads Manager: ${w.checked.number}`, "destination");
      else check(false, `this form was made by the app, and a form made through the API opens the Page's PRIMARY WhatsApp number whatever number is sent with it${w.sent ? ` (${w.sent} was sent)` : ""}. If the primary number is not the one leads should reach, make the form in Ads Manager (duplicate this one and pick the number under Chat on WhatsApp) and choose it here; if it is, tick the form as checked on Choose the lead form`, "destination");
    }
  }
  for (const a of plan.adsets || []) {
    const p = a.pin; if (!p) continue;
    const names = (p.callouts || []).map((c) => String(c).toUpperCase());
    const where = p.label || p.place_name || p.postal_code || "its pin";
    if (names.includes(a.callout)) check(true, `${a.callout} pins on ${where} (${p.radius_km} km)`, "targeting");
    else check(false, `${a.callout}'s ad set pins on ${where} (${p.radius_km} km), a pin ${names.length ? `for ${names.join(", ")}` : "with no callout"} — fine if that is where ${a.callout} is; otherwise add a pin for ${a.callout} on Targeting & budget, or pick one on the ad set`, "targeting");
  }
  const c = plan.copy || {};
  if (!c.kept) check(false, "no copy kept: the ads go up with placeholder text — draft or add copy below and keep some", "copy");
  else check(true, `${c.kept} ${c.kept === 1 ? "copy" : "copies"} kept, ${c.per_ad} per ad`, "copy");
  if (!c.headlines?.kept) check(false, "no headline kept: the ads carry the copies' own headlines, or a placeholder — draft or add headlines below and keep some", "copy");
  else check(true, `${c.headlines.kept} headline${c.headlines.kept === 1 ? "" : "s"} kept, ${c.headlines.per_ad} per ad`, "copy");
  const stills = (plan.ads || []).filter((a) => !a.video), nVideo = (plan.ads || []).length - stills.length;
  const noStory = stills.filter((a) => !a.story).length;
  if (noStory) check(false, `${noStory} of ${stills.length} ${nVideo ? "image " : ""}ads ${noStory === 1 ? "has" : "have"} no Stories version: they run the feed image on Stories and Reels too — make the Stories versions on Pick Ads`, "ads");
  else if (stills.length) check(true, `every ${nVideo ? "image " : ""}ad has a Stories version`, "ads");
  if (nVideo) check(true, `${nVideo} video ad${nVideo === 1 ? "" : "s"}: 9:16 already, uploaded to the ad account when you create`, "ads");
  return { ready: plan.ready, blocking: plan.problems || [], checks, to_check: checks.filter((x) => x.ok !== true).length };
}

/** Make them, one after another, recording each answer as it lands. `client` is a graphClient. */
export async function createTestOne(plan, { client, brandDir, record, log = console.log }) {
  const rec = record;
  const save = () => writeWhole(rec.path, JSON.stringify({ ...rec, path: undefined }, null, 2) + "\n");
  const step = async (name, fn, stale = () => false) => {
    const had = rec.created[name];
    if (had && !stale(had)) { log(`· ${name}: already made (${had.id}) — reused`); return had; }
    if (had) { (rec.superseded ||= []).push({ step: name, ...had, why: stale(had) }); delete rec.created[name]; log(`· ${name}: ${had.id} no longer matches the plan (${stale(had)}) — making a new one`); }
    try {
      const r = await fn();
      rec.created[name] = { ...r, at: new Date().toISOString() }; save();
      log(`· ${name}: ${r.id}`);
      return r;
    } catch (e) { rec.error = { step: name, message: scrubTokens(e.message), code: e.code ?? null, trace: e.trace ?? null, at: new Date().toISOString() }; save(); throw e; }
  };
  const img = await step("image", async () => {
    const bytes = readFileSync(join(brandDir, "outputs", rec.batch_id, plan.image.file)).toString("base64");
    const r = await client.post(`${plan.account}/adimages`, { bytes, name: plan.image.name });
    const first = Object.values(r.images || {})[0];
    if (!first?.hash) throw new Error(`the image upload answered without a hash: ${JSON.stringify(r).slice(0, 200)}`);
    return { id: first.hash, hash: first.hash, url: first.url || null, name: plan.image.name };
  });
  const campaign = await step("campaign", () => client.post(`${plan.account}/campaigns`, plan.campaign));
  const adset = await step("adset", () => client.post(`${plan.account}/adsets`, { ...plan.adset, campaign_id: campaign.id }));
  const link = plan.creative.object_story_spec.link_data.link;
  const creative = await step("creative", async () => {
    const spec = structuredClone(plan.creative);
    spec.object_story_spec.link_data.image_hash = img.hash;
    return { ...(await postCreative(client, plan.account, spec, log)), link, instagram: plan.instagram_user_id || null };
  }, (had) => (had.link !== link ? `its link was ${had.link || "the Page"}, the plan's is ${link}` : had.enhancements !== "opted out" ? "its enhancements were not opted out" : (had.instagram || null) !== (plan.instagram_user_id || null) ? `its Instagram identity was ${had.instagram || "the Page's"}, the plan's is ${plan.instagram_user_id || "the Page's"}` : false));
  // An ad carries its creative: a remade creative means a remade ad (the old one stays PAUSED in the account, recorded as superseded).
  const ad = await step("ad", async () => ({ ...(await client.post(`${plan.account}/ads`, { ...plan.ad, adset_id: adset.id, creative: { creative_id: creative.id } })), creative_id: creative.id }),
    (had) => (had.creative_id !== creative.id ? `it used creative ${had.creative_id || "(unrecorded)"}, the plan's is ${creative.id}` : false));
  rec.done = new Date().toISOString(); save();
  return { image: img, campaign, adset, creative, ad };
}

export const adsManagerUrl = (account, campaignId) => `https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=${account.replace(/^act_/, "")}${campaignId ? `&selected_campaign_ids=${campaignId}` : ""}`;

// ── CLI ──────────────────────────────────────────────────────────────────────
const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const { values: v } = parseArgs({ options: { gym: { type: "string" }, "brand-dir": { type: "string" }, batch: { type: "string" }, ad: { type: "string" }, "test-one": { type: "boolean", default: false }, create: { type: "boolean", default: false }, first: { type: "string" }, "archive-replaced": { type: "boolean", default: false }, "archive-removed": { type: "boolean", default: false }, "swap-form": { type: "boolean", default: false }, only: { type: "string" }, "dry-run": { type: "boolean", default: false } } });
  if (!v.gym || !v.batch || !(v["test-one"] ? v.ad : v.create || v["swap-form"])) { console.error("Usage: meta-publish.mjs --gym <slug> --batch <id> (--create [--first N] | --swap-form [--only folder,folder] | --ad <folder> --test-one) [--dry-run] [--brand-dir <dir>]"); process.exit(1); }
  if (v.create || v["swap-form"]) {
    try {
      const brandDir = v["brand-dir"] ? resolve(v["brand-dir"]) : join(REPO_ROOT, "brands", v.gym), out = join(brandDir, "outputs", v.batch);
      const profile = JSON.parse(readFileSync(join(brandDir, "gym-profile.json"), "utf-8"));
      const batch = JSON.parse(readFileSync(join(out, "batch.json"), "utf-8"));
      const { readPresets } = await import("./meta-targeting.mjs");
      const settings = existsSync(join(out, "publish-settings.json")) ? JSON.parse(readFileSync(join(out, "publish-settings.json"), "utf-8")) : {};
      const { keptCopies } = await import("./draft-copy.mjs");
      const plan = buildPlan({ library: readTargetingLibrary(), profile, batch, kept: keptAds(out), presets: readPresets(brandDir), settings, copies: keptCopies(out), headlines: keptCopies(out, "headline"), own: ownCopies(out) });
      for (const c of publishReadiness(plan, { formName: profile.meta_assets?.lead_form_id === plan.lead_form_id ? profile.meta_assets?.labels?.form || null : null }).checks) if (c.ok !== true) console.log(`check: ${c.text}`);
      const first = v.first ? parseInt(v.first, 10) : null;
      if (v.first && !(Number.isInteger(first) && first >= 1)) throw new Error("--first takes a whole number of ads");
      console.log(`plan: ${plan.campaign.name} · ${plan.counts.adsets} ad set(s) · ${plan.counts.ads} ad(s), ${plan.counts.with_story} with a Stories version · ${plan.copy.kept ? `${plan.copy.kept} copies kept, ${plan.copy.per_ad} per ad${plan.copy.rotating ? " (rotating)" : ""}` : "placeholder words"} · ${plan.budget.per_day_total} ${plan.currency}/day in all · every object ${AD_STATUS}${first ? ` · this run: the first ${first} ad(s)` : ""}`);
      for (const w of plan.warnings) console.log(`  warning: ${w}`);
      for (const x of plan.problems) console.log(`  problem: ${x}`);
      if (!plan.ready) throw new Error("the plan has problems — fix them on the Publish Ads screen first");
      if (v["dry-run"]) { console.log(JSON.stringify({ campaign: plan.campaign, adsets: plan.adsets.map((s) => ({ callout: s.callout, payload: s.payload })), ads: plan.ads.slice(0, first || 3).map((a) => ({ folder: a.folder, creative: a.creative, payload: a.payload })) }, null, 2)); process.exit(0); }
      const config = metaConfig({ gym: v.gym });
      if (!config.token) throw new Error(`no ${config.names.META_ACCESS_TOKEN} in .env`);
      const client = graphClient({ config });
      const path = join(out, "publish.json");
      const record = existsSync(path) ? { ...JSON.parse(readFileSync(path, "utf-8")), path } : freshRecord(path, { batch_id: v.batch, account: plan.account });
      if (record.account !== plan.account) throw new Error(`this batch was published to ${record.account}; the profile now says ${plan.account}`);
      // --swap-form: the campaign's form on the ads already on Meta, in place — nothing created, archived or switched.
      if (v["swap-form"]) {
        const only = v.only ? v.only.split(",").map((x) => x.trim()).filter(Boolean) : null, pre = formSwapPreview(plan, record);
        console.log(`form swap: ${pre.swap.length} ad(s) on Meta use another form (${pre.from.join(", ") || "none"}) than this campaign's (${pre.to}); ${pre.same.length} already use it; ${pre.other.length} differ in other ways and are left alone${only ? ` · this run: ${only.join(", ")}` : ""}`);
        const r = await swapForm(plan, { client, batchDir: out, record, only });
        console.log(`\ndone: ${r.swapped} ad(s) now use form ${pre.to}; ${r.left} still to change. Each kept its id and its status; Meta reviews an edited ad again.\n${r.url}\nrecord: ${path}`);
        process.exit(0);
      }
      { const room = remakePreview(plan, record, out, { first }); for (const [c, x] of Object.entries(room.by_adset)) if (x.over) console.log(`room: the ad set ${c} holds ${x.have} ads as far as the record knows and this run adds ${x.adds}; Meta allows ${ADSET_MAX_ADS}${v["archive-replaced"] ? ` — the ${x.replaced} old ad(s) being replaced are archived first if it is still full` : " — without --archive-replaced the run stops before anything is uploaded"}`); }
      const r = await createPlan(plan, { client, batchDir: out, record, first, archiveReplaced: v["archive-replaced"], archiveRemoved: v["archive-removed"] });
      const m = r.run.made, u = r.run.reused;
      console.log(`\ndone: ${r.ads} of ${r.of} ads on Meta (this run made ${m.ads} ad(s), ${m.creatives} creative(s), ${m.adsets} ad set(s), ${m.campaign} campaign, ${m.images} image(s); reused ${u.ads} ad(s), ${u.images} image(s)${r.run.superseded ? `; ${r.run.superseded} remade` : ""}${r.run.archived ? `; ${r.run.archived} old ad(s) archived to make room` : ""}) — all ${AD_STATUS}\n${r.url}\nrecord: ${path}`);
      process.exit(0);
    } catch (e) { console.error(scrubTokens(e.message)); process.exit(1); }
  }
  try {
    const brandDir = v["brand-dir"] ? resolve(v["brand-dir"]) : join(REPO_ROOT, "brands", v.gym), out = join(brandDir, "outputs", v.batch);
    const profile = JSON.parse(readFileSync(join(brandDir, "gym-profile.json"), "utf-8"));
    const batch = JSON.parse(readFileSync(join(out, "batch.json"), "utf-8"));
    const ad = batch.ads.find((a) => a.folder === v.ad);
    if (!ad) throw new Error(`batch ${v.batch} has no ad ${v.ad}`);
    const stories = existsSync(join(out, "stories.json")) ? JSON.parse(readFileSync(join(out, "stories.json"), "utf-8")) : null;
    const storyFile = stories?.ads?.find((s) => s.folder === ad.folder)?.file || null;
    const config = metaConfig({ gym: v.gym });
    if (!config.token && !v["dry-run"]) throw new Error(`no ${config.names.META_ACCESS_TOKEN} in .env`);
    const client = config.token ? graphClient({ config }) : null;
    // The country's verified advertiser identity: the one the account's own ad sets already carry, kept in the profile.
    const m = (profile.meta_assets ||= {}), reg = regulatedFor(profile);
    if (reg && !hasIdentity(profile, reg) && client && m.ad_account_id) {
      const found = await client.regulationIdentities(m.ad_account_id);
      const sg = found.filter((x) => x.category === reg.category);
      if (sg.length !== 1) throw new Error(sg.length ? `the account's ad sets carry ${sg.length} different ${reg.name} identities — choose one and put it in the profile (${reg.fields.join(", ")})` : `no ad set in this account names a ${reg.name} beneficiary and payer yet — verify the advertiser in Business settings and put the identity id in the profile`);
      setIdentity(profile, sg[0]);
      writeWhole(join(brandDir, "gym-profile.json"), JSON.stringify(profile, null, 2) + "\n");
      console.log(`· ${reg.name} identity: beneficiary ${m[reg.fields[0]]}, payer ${m[reg.fields[1]]} (${m.labels[reg.label]}) — kept in the profile`);
    }
    const plan = buildTestOne({ profile, batch, ad, storyFile });
    console.log(`plan: ${plan.campaign.name}\n  ad set ${plan.adset.name} · ${plan.pin.words} · ages ${plan.adset.targeting.age_min}-${plan.adset.targeting.age_max}${plan.adset.targeting.genders ? ` · genders ${plan.adset.targeting.genders.join(",")}` : " · everyone"} · ${plan.budget.daily} ${plan.budget.currency}/day on the ${plan.budget.level === "adset" ? "ad set" : "campaign"} · ${BID_STRATEGIES[plan.budget.bid_strategy]}${plan.budget.bid_cap ? ` ${plan.budget.bid_cap}` : ""}\n  ad ${plan.ad.name} · image ${plan.image.file}${plan.story ? ` (9:16 on disk: ${plan.story.file}, not used by the test)` : ""}\n  lead form ${plan.lead_form_id} on Page ${plan.page_id}${plan.instagram_user_id ? ` · Instagram ${plan.instagram_user_id}` : " · no Instagram account chosen (Meta will use a Page-backed one)"} · every object ${AD_STATUS}`);
    if (v["dry-run"]) { console.log(JSON.stringify({ campaign: plan.campaign, adset: plan.adset, creative: plan.creative, ad: plan.ad }, null, 2)); process.exit(0); }
    const path = join(out, "publish-test.json");
    const record = existsSync(path) ? { ...JSON.parse(readFileSync(path, "utf-8")), path } : { path, test: true, gym: v.gym, batch_id: v.batch, ad: ad.folder, account: plan.account, started: new Date().toISOString(), plan: { campaign: plan.campaign, adset: plan.adset, creative: plan.creative, ad: plan.ad, image: plan.image }, created: {}, error: null };
    record.error = null;
    const r = await createTestOne(plan, { client, brandDir, record });
    console.log(`\ndone: campaign ${r.campaign.id} · ad set ${r.adset.id} · creative ${r.creative.id} (${r.creative.enhancements}) · ad ${r.ad.id} — all ${AD_STATUS}\n${adsManagerUrl(plan.account, r.campaign.id)}\nrecord: ${path}`);
  } catch (e) { console.error(scrubTokens(e.message)); process.exit(1); }
}
