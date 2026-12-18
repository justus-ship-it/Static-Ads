#!/usr/bin/env node
/**
 * server.mjs — Local control panel for the gym ad pipeline.
 *
 * The pipeline is a set of Node scripts driven from the command line. That is the wrong
 * surface for filling in a gym's brand colours, offer details and targeting, so this puts a
 * form-based UI in front of the same scripts. It is deliberately local-only and zero-dependency.
 *
 * Everything it knows about validation comes from the pipeline's own modules (client-config.mjs for
 * profiles and offers, plan-offer-batch.mjs for batch briefs, render-composites.mjs for the words on
 * an ad) — the UI does not re-implement any rule, so the form and the CLI can never disagree.
 *
 * Safety (Step 7, 2026-09-11 — before it, any web page open while the panel ran could read .env and
 * start runs):
 *   - every request must be addressed to this panel (Host localhost/127.0.0.1 on its own port), which
 *     stops DNS rebinding from reading anything;
 *   - every request that writes or runs must carry the per-launch token the panel puts in its own
 *     page (other sites cannot read it) and, if the browser sends an Origin, the panel's own;
 *   - /files/ serves generated outputs and brand images only — never .env, source, profiles or briefs.
 *
 * Usage:  node ui/server.mjs [--port 4310]
 *   PANEL_BRANDS_DIR overrides the clients folder (tests).
 */

import { createServer } from "http";
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync, mkdirSync, realpathSync, rmSync, renameSync, mkdtempSync, openSync, readSync, closeSync, createReadStream } from "fs";
import { join, resolve, dirname, extname, basename, sep } from "path";
import { tmpdir } from "os";
import { readCoaches, addCoach, setConsent, switchCoach, setSamples, addSample as addCoachSample, samples as coachSamples, extractFrames, groupsOf, buildStarts, setVoice, switchStart, setUniform, coachWhy, paperWhy, soundChecked, soundWhy, approveSound, filmSound, SOUND_LINES, SOUND_LANGUAGES, SAMPLES_DIR as COACH_SAMPLES_DIR, VIDEO_EXT as COACH_VIDEO_EXT, STILL_EXT as COACH_STILL_EXT } from "../skills/references/coach-look.mjs";
import { fileURLToPath } from "url";
import { parseArgs } from "util";
import { spawn, execFileSync } from "child_process";
import { randomBytes, timingSafeEqual, createHash } from "crypto";
import {
  scaffold, validateProfile, profileCompleteness, PROFILE_SCHEMA, CREATIVE_DEFAULTS, PALETTE_MODES,
  catalogueFor, brandPalettes, META_ID, CTA_ENUM, OFFER_TYPES, PRICE_QUALIFIERS, pinUsable, withPoint, countryRules, postalOk, profileCountry, COUNTRIES, pinFor, titleCase, adWordSuggestions, FEED_RATIOS, mixOf, PHOTO_AGES, presentsOf, PRESENTS, wordingSuggestions, addSayInstead, sayInstead, addPinTo } from "../skills/references/client-config.mjs";
import { imageSize, ownerKept, OWNER_KEPT } from "../skills/references/check-visual.mjs";
import { metaConfig, graphClient, checkLink, META_API_VERSION, META_PERMISSIONS, META_ENV_KEYS, scrubTokens } from "../skills/references/meta-api.mjs";
import { readWordings, addWording, editWording, deleteWording, recordUse, wordingProblems } from "../skills/references/ad-wordings.mjs";
import { buildPlan, keptAds, CTA_TYPES, findIdentity, setIdentity, regulatedFor, hasIdentity, findPin, publishReadiness, remakePreview, ADSET_MAX_ADS, formSwapPreview, uploadChecks, firstAdOf, adsSignature, adoptHandFix } from "../skills/references/meta-publish.mjs";
import { readForms, templateFrom, proposeForm, formProblems, createForm, readLeadForms, writeLeadForms, withWhatsapp, whatsappFor, whatsappOf, markWhatsappChecked, normPhone } from "../skills/references/lead-forms.mjs";
import { runImport, importProposal, applyImport, readImport, STEPS as IMPORT_STEPS, HISTORY_TOP } from "../skills/references/import-gym.mjs";
import { TARGETING_LIBRARY_DIR, readLibrary as readTargetingLibrary, seedDrafts as seedTargetingDrafts, liveEntries as liveTargeting, approveEntry as approveTargeting, retireEntry as retireTargeting, restoreEntry as restoreTargeting, addEntry as addTargeting, asPreset as libraryPreset } from "../skills/references/targeting-library.mjs";
/** The shared targeting library, the curated drafts seeded the first time it is read. */
const targetingLibrary = () => seedTargetingDrafts(TARGETING_LIBRARY_DIR).data;
const targetingLibraryView = () => { const d = targetingLibrary(); return { entries: d.entries.map((e) => ({ ...e, preset_id: `lib:${e.id}`, summary: summarise(e.spec) })), approved: d.entries.filter((e) => e.approved_on && !e.retired).length, drafts: d.entries.filter((e) => !e.approved_on && !e.retired).length }; };
import { keptImagesZip } from "../skills/references/ad-images-zip.mjs";
import { exportBatches, exportPlan, listExports, EXPORTS_DIR as ZIP_EXPORTS_DIR } from "../skills/references/gym-export.mjs";
import { importExport } from "../skills/references/ads-export.mjs";
import { readReviews, reviewView, addReview, editReview, findPlace, pullGoogleReviews, placesKey, readWords, addStatement, addTimeline, decideWords, draftCardWords, cardsAvailable, cardCount, durationOf, CARD_KINDS, MAX_CARDS, MIN_STARS, EXCERPT_LIMIT, STATEMENT_LIMIT } from "../skills/references/cards.mjs";
import { renderCard, loadCards } from "../skills/references/render-cards.mjs";
import { buildReview, reviewText, recordAction } from "../skills/references/account-review.mjs";
import { cycleFrom } from "../skills/references/cycle.mjs";
import { portfolioNumbers } from "../skills/references/portfolio-numbers.mjs";
import { buildSurvey, surveyStatus } from "../skills/references/library-survey.mjs";
import { plainGemini } from "../skills/references/gemini-busy.mjs";
import { scarcityOf, SHEETS, SHEET_WORDS, addSheetScript, decideSheetScript, draftSheetScripts, readySheetScripts, keptSheetScripts, readSheetScripts, sheetIssues, sheetCost, proposeSheetEdit } from "../skills/references/paper-video.mjs";
import { filmedScripts, movesFor, moveLabel, knownKit, KIT as VIDEO_KIT, MOVES as VIDEO_MOVES, MOVE_LEAD, USD_PER_IMAGE as VIDEO_USD_PER_IMAGE, factsFor as videoFactsFor, setAside, keepTake, clipStore, coachStore, readyScripts, scriptIssues, filmedLines, proposeEdit, saidAs, setSaid, plainWords, setPlain, LONG_SYLLABLES, readStyle, nameStyle, suggestFacts, closingLine, setClosing, CLOSING_LINE, readPains, addPain, decidePain, suggestPains, PAIN_LIMITS, readScripts, addScript, decideScript, keptScripts, draftScripts, scriptCost, addSample, decideSample, readSamples, adoptSamples, VIDEO_LIBRARY_DIR, setFacts, FACT_LIMITS, presenterOf, presenterProblems, hasFfmpeg, videoCount, MAX_VIDEOS, USD_PER_SECOND, LINES as SCRIPT_LINES, LINE_WORDS as SCRIPT_LINE_WORDS, PRESENTER_GENDERS } from "../skills/references/presenter-video.mjs";
import { videoResults, whatWins, whatWinsAcross, nextWave, mixSuggestion, gymRowsRead, isActive as adIsActive, SCOPES as WIN_SCOPES, TRACKS as WIN_TRACKS } from "../skills/references/what-wins.mjs";
import { pullResults, batchRows, gymRows, resultsCsv, writeGymCsv, pullAccountHistory, readHistory, historyRows, allRows, adsetRows, campaignRows, importFromAccount, readCopyRefs, textRows, gymTextRows, takeMetaValue, putBudgetBack } from "../skills/references/meta-results.mjs";
import { ownCopies, relayoutCopies, flatCopies, draftCopy, readCopy, keptCopies, keepRecommended, addCopy, decideCopy, liveRefs, addCopyRef, editCopyRef, referencesFor, MAX_OPTIONS, ANGLES, KINDS as COPY_KINDS, analyseCopy, ctaLabel, gymLanguage, languageOf as copyLanguageOf, seasonsIn } from "../skills/references/draft-copy.mjs";
import { liveEntries, sendToLibrary, LIBRARY_DIR as COPY_LIBRARY, readLibrary as readCopyLibrary, addEntry, editEntry, retireEntry, restoreEntry, usesIn, PLACEHOLDERS as LIBRARY_PLACEHOLDERS } from "../skills/references/copy-library.mjs";
import { isRetargeting, readPresets, livePresets, importPresets, renamePreset, retirePreset, restorePreset, addPreset, rankPresets, specProblems, summarise, normaliseSpec } from "../skills/references/meta-targeting.mjs";
import { FOOTAGE_NO_RUN, setFootageWords } from "../skills/references/footage-video.mjs";
import { TARGETING_KINDS, takeTargeting, acknowledge as acknowledgeTargeting } from "../skills/references/targeting-drift.mjs";
import { MERGED, MERGED_NO_RUN, mergedInto, addPlan, addToMerged, planView as mergeView, mergeAnyPlan, mergeAny, sourcesView, updatePlan, updateSources, removePlan, removeSource, undoPlan, undoLast, storiesPlan, wordsPlan } from "../skills/references/merge-batches.mjs";
import { correctName as correctTestimonialName, testimonialsView, testimonialAds, readTestimonials, draftTestimonialCopy, readReadings as readTestimonialReadings, USD_PER_VIDEO as TESTIMONIAL_USD, PER_VIDEO as TESTIMONIAL_COPIES } from "../skills/references/testimonial-video.mjs";
/** Why a batch added or merged as it is cannot be run. */
const noRunWhy = (brief) => (brief?.imported === MERGED ? MERGED_NO_RUN : brief?.imported === "instagram" ? INSTAGRAM_NO_RUN : FOOTAGE_NO_RUN);
/** New words for a merged batch, as the page sends them: { offer?, audience? ("" = nobody in particular), areas? { old: new } } → the same, checked for shape. */
function wordsFrom(body) {
  const one = (v) => typeof v === "string" && !/[\r\n]/.test(v) && v.length <= 200, out = {};
  if (body.offer != null) { if (!one(body.offer) || !body.offer.trim()) return { error: "the offer is one line of text" }; out.offer = body.offer.trim(); }
  if (body.audience !== undefined) { if (body.audience !== null && !one(body.audience)) return { error: "the audience is one line of text" }; out.audience = (body.audience || "").trim(); }
  const areas = {};
  for (const [a, b] of Object.entries(body.areas && typeof body.areas === "object" ? body.areas : {})) { if (!one(a) || !one(b) || !b.trim() || a.includes("=") || b.includes("=")) return { error: "an area is one line of text" }; if (a.trim() !== b.trim()) areas[a.trim()] = b.trim(); }
  return { ...out, areas };
}
import { cutShoot, listCuts, hasWhisper } from "../skills/references/footage-cut.mjs";
import { effectsView, setEffect } from "../skills/references/footage-effects.mjs";
import { addFootageBatch, holdVideo, heldVideos, dropHeld, addHeld, HELD_DIR, HELD_LIMITS, FOOTAGE_LIMITS, FOOTAGE_KINDS } from "../skills/references/footage-video.mjs";
import { listShoots, readShoot as readFootageShoot, addShoot, editShoot, dropFile, syncFiles as syncFootage, buildSheet, decideSheet, matchFootage, scriptLines, MEDIA as FOOTAGE_MEDIA, USD_PER_FILE as FOOTAGE_USD_PER_FILE, SHOOT_LIMITS } from "../skills/references/footage-editor.mjs";
import { validateBrief, sceneAudience, spreadFor, SPREAD_WISH, MAX_LOCATIONS, MAX_CALLS_CAP, MAX_PHOTOS, madeShape, batchMix, madeMix, readyKinds, videoPlan, growOptions, growBatch } from "../skills/references/plan-offer-batch.mjs";
import { ROOMS, libraryStatus, readLibrary, loadScenes, approveScenes, rejectScene, copyScenesFrom, isDraft, isRetired, AUDIENCES, SCENE_TAGS, SCENE_FORMATS, formatOf, mixProblems, allocateMix, mixName } from "../skills/references/scene-library.mjs";
import { IMAGE_EXT as REFERENCE_EXT, MAX_WORDS, REFERENCES_DIR } from "../skills/references/refresh-scenes.mjs";
import { launchBrowser, renderComposite, validateInputs, isWholeCountry } from "../skills/references/render-composites.mjs";
import { readReading, checkUrl as checkSiteUrl, MIN_PHOTO_PX, ONBOARDING_DIR } from "../skills/references/read-website.mjs";
import { readInstagramReading, cleanHandle, INSTAGRAM_DIR, DEFAULT_POSTS, MAX_POSTS } from "../skills/references/read-instagram.mjs";
import { readLibrary as readIgVideos, toRead as igToRead, usesWithResults as igUses, batchPlan as igBatchPlan, readiness as igReadiness, offerKey as igOfferKey, INSTAGRAM, INSTAGRAM_NO_RUN, IG_READY, USD_PER_CUT as IGV_USD_CUT, videosForOffer, chooseVideo, dropVideoFile, flagsOf as igFlagsOf, IGV_DIR, USD_PER_VIDEO as IGV_USD, MAX_LISTEN as IGV_MAX_LISTEN, MAX_VIDEO_BYTES as IGV_MAX_BYTES } from "../skills/references/instagram-videos.mjs";
import { readMetaFacts, writeMetaReading, readMetaReading, acceptMetaFacts } from "../skills/references/read-meta.mjs";

const UI_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(UI_DIR, "..");
const BRANDS = resolve(process.env.PANEL_BRANDS_DIR || join(REPO_ROOT, "brands"));
const SWIPE = join(REPO_ROOT, "swipe");
const BATCH_SCRIPT = join(REPO_ROOT, "skills", "references", "plan-offer-batch.mjs");
const IMPORT_SCRIPT = join(REPO_ROOT, "skills", "references", "import-gym.mjs");
const STORIES_SCRIPT = join(REPO_ROOT, "skills", "references", "make-stories.mjs");
const MERGE_SCRIPT = join(REPO_ROOT, "skills", "references", "merge-batches.mjs");
const REFRESH_SCRIPT = join(REPO_ROOT, "skills", "references", "refresh-scenes.mjs");
const CLEAN_SCRIPT = join(REPO_ROOT, "skills", "references", "clean-photo.mjs");
import { syncMusic, adoptMusic, switchTrack as switchMusic, setStart as setMusicStart, musicDir as musicFolder, CLIP as MUSIC_CLIP, setPick as setMusicPick, musicFor, layMusic } from "../skills/references/video-music.mjs";
const COACH_SCRIPT = join(REPO_ROOT, "skills", "references", "coach-look.mjs");
const FOOTAGE_SCRIPT = join(REPO_ROOT, "skills", "references", "footage-editor.mjs");
const FOOTAGE_CUT_SCRIPT = join(REPO_ROOT, "skills", "references", "footage-cut.mjs");
const FOOTAGE_EFFECTS_SCRIPT = join(REPO_ROOT, "skills", "references", "footage-effects.mjs");
/** A sample video of a coach may be large (a minute of phone video is about 120 MB). */
const MAX_SAMPLE_BYTES = 600 * 1024 * 1024;
const READ_SCRIPT = join(REPO_ROOT, "skills", "references", "read-website.mjs");
const IG_SCRIPT = join(REPO_ROOT, "skills", "references", "read-instagram.mjs");
const IGV_SCRIPT = join(REPO_ROOT, "skills", "references", "instagram-videos.mjs");
const EXPORT_SCRIPT = join(REPO_ROOT, "skills", "references", "gym-export.mjs");
const CREATIVES_SCRIPT = join(REPO_ROOT, "skills", "references", "read-creatives.mjs");
const WINS_SCRIPT = join(REPO_ROOT, "skills", "references", "what-wins.mjs");
const NUMBERS_SCRIPT = join(REPO_ROOT, "skills", "references", "portfolio-numbers.mjs");
const SURVEY_SCRIPT = join(REPO_ROOT, "skills", "references", "library-survey.mjs");
// Other operators' ads from the Ad Library (analysis only; gitignored). A test panel names its own clients folder and gets its own beside it.
const SWIPE_DIR = resolve(process.env.PANEL_SWIPE_DIR || (process.env.PANEL_BRANDS_DIR ? join(dirname(BRANDS), "swipe", "gym") : join(REPO_ROOT, "swipe", "gym")));
/** Whether an Apify token is set (the environment, else .env); its value is never read out. */
const hasApify = () => { if (process.env.APIFY_TOKEN) return true; if (process.env.PANEL_BRANDS_DIR) return false; /* a test panel never reads the real .env for this: it must not be able to start a billed pull */ try { return /^APIFY_TOKEN=(?!your-)\S+/m.test(readFileSync(join(REPO_ROOT, ".env"), "utf-8")); } catch { return false; } };
/** Where a gym's country stands in the Ad Library survey, for step 0 of the cycle: the status, the plan, and the run if one is going. */
function surveyFor(gym, { fresh = false } = {}) {
  const country = readJsonFile(join(brandDir(gym), "gym-profile.json"))?.locale?.country || "SG", going = [...runs.values()].find((r) => !r.done && r.kind === "library-survey");
  return { ...surveyStatus(SWIPE_DIR, { country, ours: ownNames(), fresh }), running: going ? going.id : null };
}
/** The names of this app's own gyms: their ads in the Ad Library are theirs, not another operator's. */
const ownNames = () => listClients().flatMap((c) => { const p = readJsonFile(join(brandDir(c.gym), "gym-profile.json")) || {}; return [p.display_name, p.meta_assets?.labels?.page]; }).filter(Boolean);
const REVIEW_SCRIPT = join(REPO_ROOT, "skills", "references", "account-review.mjs");
/** A reading run's cap: one vision call per picture, a portfolio holds a few hundred. */
const MAX_READ_CALLS = 800;
/** An Ads Manager export (CSV) uploaded from Results: its name, and where it is kept. */
const EXPORT_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,100}\.csv$/, MAX_EXPORT_BYTES = 10 * 1024 * 1024, EXPORTS_DIR = join("onboarding", "exports");
// The tests serve a fake gym site from this machine; a real panel reads public websites only.
const ALLOW_LOCAL_SITES = process.env.READ_WEBSITE_ALLOW_LOCAL === "1";
const PUBLISH_SCRIPT = join(REPO_ROOT, "skills", "references", "meta-publish.mjs");
/** A reference image's file name: a slug and an image extension — it becomes a path segment. */
const REFERENCE_NAME = /^[a-z0-9][a-z0-9-]{0,63}\.(png|jpe?g|webp)$/;
const MAX_REFERENCE_BYTES = 10 * 1024 * 1024;
const MAX_REFRESH_COUNT = 12;
// The gym's own assets (brand-assets/): what kind of thing each upload is, and the folder it goes to.
// The folders are the ones the pipeline already reads (facility → clean-photo, logo → the profile).
const ASSET_KINDS = [
  { id: "logo", label: "Logo", folder: "logo" }, { id: "facility", label: "Premises", folder: "facility" }, { id: "coaches", label: "Coaches", folder: "coaches" },
  { id: "members", label: "Members", folder: "members" }, { id: "brand", label: "Brand (screenshots, guidelines)", folder: "brand" }, { id: "other", label: "Other", folder: "other" },
];
const assetKind = (id) => ASSET_KINDS.find((k) => k.id === id) || null;
const ASSET_NAME = /^[a-z0-9][a-z0-9-]{0,63}\.(png|jpe?g|webp|svg|heic)$/;
const MAX_ASSET_BYTES = 25 * 1024 * 1024;
const MAX_CLEAN_PHOTOS = 9;

const { values: argv } = parseArgs({ options: { port: { type: "string", default: "4310" } } });
let PORT = parseInt(argv.port, 10);

// ── Safety ───────────────────────────────────────────────────────────────────
// Slugs become path segments, so they are constrained rather than sanitised.
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
const okSlug = (s) => typeof s === "string" && SLUG.test(s);
const ONEMAP_URL = process.env.ONEMAP_URL || "https://www.onemap.gov.sg";
const isPlainObject = (v) => v && typeof v === "object" && !Array.isArray(v);
/** A new random token every launch. The panel's page carries it; nothing else can read it. */
const TOKEN = randomBytes(24).toString("hex");
const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".webp"]);

const hostOk = (req) => [`localhost:${PORT}`, `127.0.0.1:${PORT}`].includes(String(req.headers.host || "").toLowerCase());
const originOk = (req) => !req.headers.origin || [`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`].includes(req.headers.origin);
function tokenOk(req) {
  const got = Buffer.from(String(req.headers["x-panel-token"] || ""));
  const want = Buffer.from(TOKEN);
  return got.length === want.length && timingSafeEqual(got, want);
}

/** Commands the UI is allowed to run. Nothing is ever passed through a shell, and the
 *  argument shapes are fixed here rather than accepted from the browser. */
const brandDir = (gym) => join(BRANDS, gym);
const briefPath = (gym, batch) => join(BRANDS, gym, "batches", batch, "brief.json");
/**
 * A gym's real coaches (2026-11-17; coach-look.mjs): who is on the list with their consent, the sample videos and who
 * each shows (the owner's click), what a reading found, each coach's starting pictures. Nothing here names anyone
 * from a face: the groups are by what a person wears.
 */
function coachesView(gym) {
  const dir = brandDir(gym), prof = readJsonFile(join(dir, "gym-profile.json")) || {}, d = readCoaches(dir), list = coachSamples(dir);
  const url = (rel) => `/files/brands/${gym}/brand-assets/video-samples/${String(rel).split(sep).join("/")}`;
  const thumb = (s) => {
    if (s.kind !== "video") return url(s.name);
    const base = basename(s.name, extname(s.name)), fd = join(dir, COACH_SAMPLES_DIR, "frames", base); if (!existsSync(fd)) return null;
    const f = readdirSync(fd).filter((x) => /^at-.*\.jpg$/.test(x)).sort(), small = f.filter((x) => /\.look\.jpg$/.test(x)), pick = small[Math.min(1, small.length - 1)] || f[Math.min(2, f.length - 1)];
    return pick ? url(join("frames", base, pick)) : null;
  };
  const whose = (name) => d.coaches.find((c) => (c.samples || []).includes(name))?.id || null;
  // The video ads that show each coach, by batch, with how many of them are on Meta: what the owner pauses when a coach's consent is taken back (the app pauses nothing by itself).
  const shown = new Map(), outs = join(dir, "outputs");
  for (const b of existsSync(outs) ? readdirSync(outs).filter((x) => !x.startsWith("_")) : []) {
    const batch = readJsonFile(join(outs, b, "batch.json")), pub = readJsonFile(join(outs, b, "publish.json"));
    for (const a of batch?.ads || []) { const id = a.video?.coach?.id; if (!id) continue; const row = (shown.get(id) || shown.set(id, new Map()).get(id)).get(b) || { batch: b, ads: 0, on_meta: 0, spoken: 0 }; row.ads++; if (a.video?.kind !== "paper") row.spoken++; if (pub?.ads?.[a.folder]?.id) row.on_meta++; shown.get(id).set(b, row); }
  }
  // The sound check (2026-11-22): in the gym's own language — whether the owner has heard this coach's voice as it is described now, and the test lines filmed.
  const lang = gymLanguage(prof), voiceNow = (c) => createHash("sha256").update(String(c.voice?.description || "").replace(/\s+/g, " ").trim()).digest("hex").slice(0, 12);
  const sound = (c) => ({ lang, language: SOUND_LANGUAGES[lang], line: SOUND_LINES[lang], checked: soundChecked(c, lang), on: c.voice?.checks?.[lang]?.on || null, why: c.voice?.description ? soundWhy(c, lang) : null, tests: (c.voice?.tests || []).filter((t) => t.lang === lang).map((t) => ({ ...t, url: url(t.file), current: t.voice === voiceNow(c) })).reverse() });
  return { presents: presentsOf(prof), ffmpeg: hasFfmpeg(), uniform: d.uniform || null, language: lang, sound_usd: Math.round(6 * USD_PER_SECOND * 100) / 100,
    coaches: d.coaches.map((c) => ({ sound: sound(c), shown_in: [...(shown.get(c.id)?.values() || [])], id: c.id, name: c.name, note: c.note || null, status: c.status, off: c.off || null, consent: c.consent || null, voice: c.voice || null, wears: c.wears || null, samples: c.samples || [], why: coachWhy(c), paper_why: paperWhy(c), starts: (c.starts || []).map((s) => ({ ...s, url: url(s.file) })) })),
    samples: list.map((s) => ({ name: s.name, kind: s.kind, original: s.original, seconds: s.seconds ?? null, coach: whose(s.name), thumb: thumb(s), read: s.read ? { top: s.read.top, glasses: s.read.glasses, spot: s.read.spot, words: s.read.heard?.words ?? 0, per_second: s.read.heard?.per_second ?? null, shirt_words: s.read.shirt_words } : null })),
    groups: groupsOf(dir), unread: list.filter((s) => s.kind === "video" && !s.read).length,
    reading: [...runs.values()].find((r) => !r.done && r.kind === "coach-read" && r.gym === gym)?.id || null };
}
const RUNNABLE = {
  // Reading a gym's coach samples: two small check calls a video (the sound, the frames), then the starting pictures. No image call.
  // The raw-footage editor (2026-11-19): every file of a shoot not read yet is listened to and looked at (two small calls a file; the owner's click).
  "footage-read": { label: "Listen to the shoot's files", argv: ({ gym, shoot }) => [FOOTAGE_SCRIPT, "--brand-dir", brandDir(gym), "--shoot", shoot, "--read"] },
  // Stage 2: the video cut from the sheet, with captions. No model is called: ffmpeg, headless Chrome and whisper.cpp on this Mac.
  "footage-cut": { label: "Cut the video from the sheet", argv: ({ gym, shoot }) => [FOOTAGE_CUT_SCRIPT, "--brand-dir", brandDir(gym), "--shoot", shoot] },
  // The cut with effects (footage-effects.mjs): the agent plans them when the shoot has no plan, its plan is stale or the owner asks again (one text call), then the video is cut (free).
  "footage-effects": { label: "Cut the video with effects", argv: ({ gym, shoot, again }) => [FOOTAGE_EFFECTS_SCRIPT, "--brand-dir", brandDir(gym), "--shoot", shoot, "--auto", ...(again ? ["--again"] : [])] },
  "music-read": { label: "Listen to the new tracks", argv: () => [MUSIC_SCRIPT, "--read"] },
  "coach-read": { label: "Read the coach videos", argv: ({ gym }) => [COACH_SCRIPT, "--brand-dir", brandDir(gym), "--read"] },
  checksync: { label: "Check skill/command sync", argv: () => ["skills/references/check-sync.mjs"] },
  // Offer-first batches (Step 6). Built from the gym and batch id only; the brief is the file on disk.
  "batch-plan": { label: "Plan batch (free)", needsBrief: true, argv: ({ gym, batch }) => [BATCH_SCRIPT, "--brand-dir", brandDir(gym), "--brief", briefPath(gym, batch), "--dry-run"] },
  // A directed batch's drafted scenes are approved by the Run confirmation (approveScenes is set by the
  // server once the confirmed ids match the drafts on disk — never taken from the browser).
  batch: { label: "Run batch", needsBrief: true, spends: true, argv: ({ gym, batch, approveScenes, keepVideos }) => [BATCH_SCRIPT, "--brand-dir", brandDir(gym), "--brief", briefPath(gym, batch), ...(approveScenes === true ? ["--approve-scenes"] : []), ...(keepVideos === true ? ["--keep-videos"] : [])] },
  "batch-rerender": { label: "Re-render batch with its words (free)", needsBrief: true, argv: ({ gym, batch }) => [BATCH_SCRIPT, "--brand-dir", brandDir(gym), "--brief", briefPath(gym, batch), "--render-only"] },
  // Stories/Reels (9:16) versions of the selected ads (Step 8): the batch id and the confirmed call cap only.
  "batch-stories": { label: "Make Stories versions", needsBrief: true, spends: "stories", argv: ({ gym, batch, confirm, only }) => [STORIES_SCRIPT, "--brand-dir", brandDir(gym), "--batch", batch, "--max-calls", String(confirm.max_calls), ...(only ? ["--only", only, "--fresh"] : [])] },
  // Publishing (E3): the plan on disk is created on Meta, every object paused. The confirmation names what
  // the plan holds now (ad sets, ads, the day's budget) so what is created is what was read; `first` limits a run.
  "batch-publish": { label: "Create on Facebook (paused)", needsBrief: true, spends: "publish", argv: ({ gym, batch, confirm }) => [PUBLISH_SCRIPT, "--gym", gym, "--brand-dir", brandDir(gym), "--batch", batch, "--create", ...(confirm.first ? ["--first", String(confirm.first)] : []), ...(confirm.archive ? ["--archive-replaced"] : []), ...(confirm.archive_removed ? ["--archive-removed"] : [])] },
  // Another lead form on the ads already on Facebook, in place (2026-11-27): each ad keeps its id and its status and is
  // given the same creative with the campaign's form. The confirmation names the form and the ads as the files say now.
  "batch-form-swap": { label: "Change the form on the ads on Facebook", needsBrief: true, spends: "form-swap", argv: ({ gym, batch, confirm }) => [PUBLISH_SCRIPT, "--gym", gym, "--brand-dir", brandDir(gym), "--batch", batch, "--swap-form", ...(confirm.only ? ["--only", confirm.only.join(",")] : [])] },
  // From inside a merged batch (2026-12-02; merge-batches.mjs): Stories versions are made in the batches the images came
  // from, under one confirmed cap, and brought back; new words re-render those batches (free) and bring the ads back.
  "merged-stories": { label: "Make Stories versions (in the batches the ads came from)", needsBrief: true, spends: "merged-stories", argv: ({ gym, batch, confirm }) => [MERGE_SCRIPT, "--brand-dir", brandDir(gym), "--stories", batch, "--max-calls", String(confirm.max_calls)] },
  "merged-words": { label: "Change the words (re-render the batches the ads came from)", needsBrief: true, spends: "merged-words", argv: ({ gym, batch, words }) => [MERGE_SCRIPT, "--brand-dir", brandDir(gym), "--words", batch, ...(words.offer != null ? ["--offer", words.offer] : []), ...(words.audience === undefined ? [] : words.audience ? ["--audience", words.audience] : ["--no-audience"]), ...Object.entries(words.areas || {}).flatMap(([a, b]) => ["--area", `${a}=${b}`])] },
  "batch-stories-rerender": { label: "Re-render Stories versions (free)", needsBrief: true, argv: ({ gym, batch }) => [STORIES_SCRIPT, "--brand-dir", brandDir(gym), "--batch", batch, "--render-only"] },
  // A scene refresh (text calls only): the audience, the count and the direction — words and/or an
  // uploaded reference image — each checked for shape before it becomes an argument.
  "scenes-refresh": { label: "Refresh scenes (drafts for approval)", argv: ({ gym, audience, count, words, reference, cover, format, from_results }) => [REFRESH_SCRIPT, "--brand-dir", brandDir(gym), "--audience", audience, "--count", String(count), ...(format && format !== "workout" ? ["--format", format] : []), ...(words ? ["--words", words] : []), ...(reference ? ["--reference", reference] : []), ...(cover?.length ? ["--cover", cover.join(",")] : []), ...(from_results ? ["--from-results"] : [])] },
  // The premises photos' clean-up (Step 5): a free survey of what an edit would remove, and the edit
  // itself under a confirmed call cap. Photos are names in brand-assets/facility, checked before they
  // become arguments; the clean copies land in brand-assets/facility-clean as the CLI's do.
  // Photos are "kind/name" under brand-assets (facility, coaches or members; a bare name is a premises photo). Coach and
  // member photos are cleaned into reference-clean/ — a room reference only, never an ad — so one run takes one kind of folder.
  "photo-survey": { label: "Survey photos (free)", argv: ({ gym, photos }) => [CLEAN_SCRIPT, "--brand-dir", brandDir(gym), "--survey-only", ...photos.flatMap((p) => ["--photo", join(brandDir(gym), "brand-assets", p.includes("/") ? p : `facility/${p}`)])] },
  // Onboarding, part one: read the gym's website into a proposal (model calls for the sort and the colours;
  // no image generation). The address is checked for shape before it becomes an argument.
  "website-read": { label: "Read the website", argv: ({ gym, url }) => [READ_SCRIPT, "--brand-dir", brandDir(gym), "--url", url] },
  "profile-import": { label: "Import from Meta", argv: ({ gym, skip }) => [IMPORT_SCRIPT, "--brand-dir", brandDir(gym), ...(skip?.length ? ["--skip", skip.join(",")] : [])] },
  // Onboarding, part two: a gym's Instagram photos through Meta's Business Discovery (read-only; model calls
  // for the sort). The handle is checked for shape before it becomes an argument.
  "instagram-read": { label: "Read Instagram", argv: ({ gym, handle, posts }) => [IG_SCRIPT, "--brand-dir", brandDir(gym), "--handle", handle, "--posts", String(posts)] },
  "instagram-videos-read": { label: "Read Instagram videos", argv: ({ gym, handle, posts }) => [IGV_SCRIPT, "--brand-dir", brandDir(gym), "--handle", handle, "--posts", String(posts)] },
  "instagram-videos-listen": { label: "Listen to Instagram videos", argv: ({ gym, max }) => [IGV_SCRIPT, "--brand-dir", brandDir(gym), "--listen", "--max", String(max)] },
  // A gym's ads as a zip (2026-12-18): the chosen batches' kept ads (or every ad), with each batch's ads.csv and copy.txt, written to brands/{gym}/exports/. Free.
  "gym-export": { label: "Export the ads (zip)", argv: ({ gym, batches, all }) => [EXPORT_SCRIPT, "--brand-dir", brandDir(gym), "--batches", batches.join(","), ...(all ? ["--all-ads"] : [])] },
  "instagram-videos-batch": { label: "Add Instagram videos as a batch", argv: ({ gym, offer, locations, audience }) => [IGV_SCRIPT, "--brand-dir", brandDir(gym), "--add-batch", "--offer", offer, "--locations", locations.join(","), ...(audience ? ["--audience", audience] : [])] },
  // What wins (2026-11-09): the vision model reads each picture in the gym's history once (format, subject, backdrop, pose…); one call per unread picture under the confirmed cap.
  "creatives-read": { label: "Read the creatives", argv: ({ gym, max }) => [CREATIVES_SCRIPT, "--brand-dir", brandDir(gym), "--max", String(max)] },
  // Every gym at once (2026-11-10): each account pulled again with its delivered ads' pictures (read-only on Meta, no model call), and every gym's unread pictures read under one cap.
  // Review the account (Phase 6, 2026-11-11): this gym's account read again (read-only on Meta), up to `max` new pictures read (one vision call each), the review built.
  "account-review": { label: "Review the account (read-only)", argv: ({ gym, max }) => [REVIEW_SCRIPT, "--brand-dir", brandDir(gym), "--read-max", String(max)] },
  "portfolio-refresh": { label: "Refresh every gym's account (read-only)", argv: () => [WINS_SCRIPT, "--refresh", "--brands-dir", BRANDS] },
  // All gyms (2026-11-12): every linked account's numbers day by day for the last 180 days (read-only on Meta, 8 calls a gym, no model call).
  "portfolio-numbers": { label: "Read every gym's numbers (read-only)", argv: () => [NUMBERS_SCRIPT, "--refresh", "--brands-dir", BRANDS] },
  // The Ad Library survey (2026-11-12): other operators' ads pulled through Apify (the owner's click, the scraper's notice agreed to) and their pictures read (one vision call each, under the cap). Analysis only.
  "library-survey": { label: "Survey the Ad Library", argv: ({ country, fresh, pulls }) => [SURVEY_SCRIPT, "--swipe-dir", SWIPE_DIR, "--auto", "--country", country, ...(fresh ? ["--fresh"] : []), ...(pulls ? ["--i-understand-tos"] : []), "--ours", ownNames().join("|")] },
  "portfolio-read": { label: "Read every gym's creatives", argv: ({ max }) => [WINS_SCRIPT, "--read", "--max", String(max), "--brands-dir", BRANDS] },
  "photo-clean": { label: "Clean photos", spends: "clean", argv: ({ gym, photos, confirm }) => [CLEAN_SCRIPT, "--brand-dir", brandDir(gym), "--max-calls", String(confirm.max_calls), "--attempts", "2", ...(photos.some((p) => p.includes("/") && !p.startsWith("facility/")) ? ["--clean-dir", join(brandDir(gym), "brand-assets", "reference-clean")] : []), ...photos.flatMap((p) => ["--photo", join(brandDir(gym), "brand-assets", p.includes("/") ? p : `facility/${p}`)])] },
};

// ── Once a week, by itself (the owner's rule, 2026-11-10) ─────────────────────
// Every gym's account is read again and its new pictures read, without a click: the refresh (read-only on Meta, no
// model call), then the reading under a small cap (one vision call per NEW picture). It runs while the panel is up,
// checked an hour apart; a panel that was down when the week came round does it when it next starts. Never beside
// another run (a batch being made keeps the machine), never without the Meta link. Off in the tests' panels (they
// name their own clients folder) unless PANEL_WEEKLY=1; PANEL_WEEKLY=0 turns it off for a real one.
const WEEK_MS = 7 * 86400000, WEEKLY_READ_CAP = 150;
const WEEKLY_ON = process.env.PANEL_WEEKLY === "1" || (process.env.PANEL_WEEKLY !== "0" && !process.env.PANEL_BRANDS_DIR);
const SCHEDULE_FILE = join(COPY_LIBRARY, "portfolio-schedule.json");
const readSchedule = () => { try { return JSON.parse(readFileSync(SCHEDULE_FILE, "utf-8")); } catch { return {}; } };
const saveSchedule = (patch) => { mkdirSync(COPY_LIBRARY, { recursive: true }); writeFileSync(SCHEDULE_FILE, JSON.stringify({ ...readSchedule(), ...patch }, null, 2) + "\n"); };
function weeklyState() {
  const s = readSchedule(), last = s.last_started ? Date.parse(s.last_started) : null;
  return { weekly: WEEKLY_ON, last_started: s.last_started || null, last_finished: s.last_finished || null, last_result: s.last_result || null, next_due: last ? new Date(last + WEEK_MS).toISOString() : null, read_cap: WEEKLY_READ_CAP };
}
/** Start the week's refresh when it is due. Answers what it did, in a word (for the log and the tests). */
function weeklyTick(now = Date.now()) {
  if (!WEEKLY_ON) return "off";
  const s = readSchedule();
  if (s.last_started && now - Date.parse(s.last_started) < WEEK_MS) return "not due";
  if (!metaConfig().token) return "no Meta link";
  if ([...runs.values()].some((r) => !r.done)) return "a run is going";
  saveSchedule({ last_started: new Date(now).toISOString(), last_finished: null, last_result: "running" });
  startRun("portfolio-refresh", {}, { onDone: (r1) => {
    if (r1.code !== 0) return saveSchedule({ last_finished: new Date().toISOString(), last_result: `the refresh ended with code ${r1.code}` });
    startRun("portfolio-read", { max: WEEKLY_READ_CAP }, { onDone: (r2) => saveSchedule({ last_finished: new Date().toISOString(), last_result: r2.code === 0 ? "refreshed and read" : `refreshed; the reading ended with code ${r2.code}` }) });
  } });
  return "started";
}

// ── Once a day, by itself: the numbers for the All gyms screen (the owner's yes, 2026-11-12) ──
// Every linked account's numbers are read again (read-only on Meta, no model call, 8 calls a gym) when the last read
// on record is 20 hours old — checked with the weekly refresh, under the same switch, never beside another run and
// never without the Meta link. A read started by hand ("Refresh the numbers") counts as the day's.
const NUMBERS_MS = 20 * 3600000;
function numbersState() {
  const s = readSchedule(), last = s.numbers_started ? Date.parse(s.numbers_started) : null;
  return { daily: WEEKLY_ON, last_started: s.numbers_started || null, last_finished: s.numbers_finished || null, last_result: s.numbers_result || null, next_due: last ? new Date(last + NUMBERS_MS).toISOString() : null };
}
function numbersTick(now = Date.now()) {
  if (!WEEKLY_ON) return "off";
  const s = readSchedule();
  if (s.numbers_started && now - Date.parse(s.numbers_started) < NUMBERS_MS) return "not due";
  if (!metaConfig().token) return "no Meta link";
  if ([...runs.values()].some((r) => !r.done)) return "a run is going";
  saveSchedule({ numbers_started: new Date(now).toISOString(), numbers_finished: null, numbers_result: "running" });
  startRun("portfolio-numbers", {}, { onDone: (r) => saveSchedule({ numbers_finished: new Date().toISOString(), numbers_result: r.code === 0 ? "read" : `the read ended with code ${r.code}` }) });
  return "started";
}

// ── Helpers ──────────────────────────────────────────────────────────────────
const json = (res, code, body) => {
  const s = JSON.stringify(body);
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(s);
};
const readJsonFile = (p) => (existsSync(p) ? JSON.parse(readFileSync(p, "utf-8")) : null);

const readBody = (req) =>
  new Promise((res, rej) => {
    let b = "";
    req.on("data", (c) => {
      b += c;
      if (b.length > 2e6) { rej(new Error("body too large")); req.destroy(); }
    });
    req.on("end", () => { try { res(b ? JSON.parse(b) : {}); } catch (e) { rej(e); } });
    req.on("error", rej);
  });
/** The raw bytes of an upload, refused past `max` — the rest is drained, not reset, so the refusal is read. */
const readRaw = (req, max) =>
  new Promise((res, rej) => {
    const tooBig = () => Object.assign(new Error(`the file is over ${Math.round(max / 1048576)} MB`), { status: 413 });
    if (Number(req.headers["content-length"]) > max) { req.resume(); return rej(tooBig()); }
    const chunks = []; let size = 0, failed = false;
    req.on("data", (c) => { if (failed) return; size += c.length; if (size > max) { failed = true; chunks.length = 0; rej(tooBig()); } else chunks.push(c); });
    req.on("end", () => { if (!failed) res(Buffer.concat(chunks)); });
    req.on("error", rej);
  });
/** What an image file starts with — the extension alone is not trusted. */
function imageKind(buf) {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
  if (buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") return "webp";
  return null;
}
const isHeic = (buf) => buf.length >= 12 && buf.subarray(4, 8).toString("ascii") === "ftyp" && ["heic", "heix", "hevc", "hevx", "mif1", "msf1"].includes(buf.subarray(8, 12).toString("ascii"));
const isSvg = (buf) => /^﻿?\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE[^>]*>\s*)?<svg[\s>]/i.test(buf.subarray(0, 2048).toString("utf8"));
let sipsOk = null;
/** Whether this Mac can turn an iPhone's HEIC into a JPEG (sips ships with macOS). */
function hasSips() { if (sipsOk === null) { try { execFileSync("sips", ["--help"], { stdio: "ignore" }); sipsOk = true; } catch { sipsOk = false; } } return sipsOk; }
function heicToJpeg(buf) {
  const d = mkdtempSync(join(tmpdir(), "heic-"));
  try {
    writeFileSync(join(d, "in.heic"), buf);
    execFileSync("sips", ["-s", "format", "jpeg", "-s", "formatOptions", "92", join(d, "in.heic"), "--out", join(d, "out.jpg")], { stdio: "ignore" });
    return readFileSync(join(d, "out.jpg"));
  } finally { rmSync(d, { recursive: true, force: true }); }
}

// ── Brand assets (the gym's own files, uploaded from the panel) ──────────────
// brand-assets/{kind folder}/{name}, with a manifest.json beside them recording where each came
// from (an upload, later a web address), when, and its content hash — so a file is never uploaded
// twice under two names, and a file that arrived by hand still lists (source "folder").
const assetsDir = (gym) => join(brandDir(gym), "brand-assets");
const manifestPath = (gym) => join(assetsDir(gym), "manifest.json");
const readManifest = (gym) => { const m = readJsonFile(manifestPath(gym)); return { assets: Array.isArray(m?.assets) ? m.assets : [] }; };
const writeManifest = (gym, m) => { mkdirSync(assetsDir(gym), { recursive: true }); writeWhole(manifestPath(gym), JSON.stringify({ ...m, updated: new Date().toISOString() }, null, 2) + "\n"); };
const ASSET_FILE = /\.(png|jpe?g|webp)$/i, LOGO_FILE = /\.(png|jpe?g|webp|svg)$/i;
const sizeOf = (buf) => { try { const s = imageSize(buf); return Array.isArray(s) && s.every(Number.isFinite) ? s : null; } catch { return null; } };
const stem = (f) => f.replace(/\.[^.]+$/, "");

/** Every asset the gym has, by kind, with its manifest row where there is one. */
function listAssets(gym) {
  const base = assetsDir(gym), rows = readManifest(gym).assets;
  const cleanStems = new Set(cleanPhotos(gym).map((p) => stem(basename(p.path))));
  const logo = readJsonFile(join(brandDir(gym), "gym-profile.json"))?.brand_lock?.logo?.files?.primary || null;
  const out = [];
  for (const k of ASSET_KINDS) {
    const dir = join(base, k.folder);
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).filter((f) => (k.id === "logo" ? LOGO_FILE : ASSET_FILE).test(f) && !f.startsWith(".")).sort()) {
      const path = `${k.folder}/${f}`, row = rows.find((r) => r.path === path && !r.removed) || {};
      const st = statSync(join(dir, f));
      out.push({ path, name: f, kind: k.id, url: `/files/brands/${gym}/brand-assets/${path}`, bytes: st.size, size: row.size || null, source: row.source || "folder", original_name: row.original_name || null, added: row.added || st.mtime.toISOString().slice(0, 10),
        ...(PHOTO_KIND_IDS.has(k.id) ? { cleaned: cleanStems.has(stem(f)) } : {}), ...(k.id === "logo" ? { in_use: logo === path || logo === f } : {}) });
    }
  }
  return out;
}

const fail = (status, message) => Object.assign(new Error(message), { status });
/** Keep an uploaded file as one of the gym's assets: an image by its first bytes (an iPhone's HEIC
 *  is converted here; an SVG only as a logo, and only a plain one), named as asked, never twice. */
// Photos of the gym (premises, coaches, members) are refused under MIN_PHOTO_PX on the long side unless the
// owner keeps one anyway: a soft photo makes a soft ad, and the room reference passes its softness on.
const PHOTO_KIND_IDS = new Set(["facility", "coaches", "members"]);
function saveAsset(gym, kindId, name, buf, originalName = null, { source = "upload", sourceUrl = null, keepLowRes = false } = {}) {
  const kind = assetKind(kindId);
  if (!kind) throw fail(400, `the kind must be one of ${ASSET_KINDS.map((k) => k.id).join(", ")}`);
  if (!ASSET_NAME.test(name)) throw fail(400, "the file name must be lower-case letters, digits and hyphens, ending in .png, .jpg, .webp, .heic or (for a logo) .svg");
  let found = imageKind(buf) || (isHeic(buf) ? "heic" : null) || (isSvg(buf) ? "svg" : null);
  if (!found) throw fail(400, "not an image file (png, jpg, webp or heic; svg for a logo)");
  if (found === "svg" && kind.id !== "logo") throw fail(400, "an SVG can only be a logo; photos are png, jpg, webp or heic");
  if (found === "svg" && /<script|\bon[a-z]+\s*=|javascript:|<foreignObject|<iframe|<embed|<object/i.test(buf.toString("utf8"))) throw fail(400, "this SVG carries scripts or embedded content; export a plain one");
  const ext = extname(name).toLowerCase();
  if (!(found === "jpg" ? [".jpg", ".jpeg"] : [`.${found}`]).includes(ext)) throw fail(400, `this is a ${found} file; name it .${found}`);
  if (found === "heic") {
    if (!hasSips()) throw fail(400, "HEIC photos are converted with sips, which this machine does not have — export the photo as JPEG first");
    buf = heicToJpeg(buf); name = name.replace(/\.heic$/i, ".jpg"); found = "jpg";
  }
  const size = found === "svg" ? null : sizeOf(buf);
  const lowRes = PHOTO_KIND_IDS.has(kind.id) && size && Math.max(...size) < MIN_PHOTO_PX;
  if (lowRes && !keepLowRes) throw Object.assign(fail(422, `this photo is ${size[0]}×${size[1]}: under ${MIN_PHOTO_PX} px on its long side it looks soft on a 1080 px ad. Keep it only if there is no larger copy`), { low_res: true, size });
  const sha256 = createHash("sha256").update(buf).digest("hex");
  const manifest = readManifest(gym);
  const dup = manifest.assets.find((a) => a.sha256 === sha256 && !a.removed && existsSync(join(assetsDir(gym), a.path)));
  if (dup) throw fail(409, `this file is already here as ${dup.path}`);
  const dir = join(assetsDir(gym), kind.folder);
  mkdirSync(dir, { recursive: true });
  let final = name, n = 2;
  while (existsSync(join(dir, final))) final = `${stem(name)}-${n++}${extname(name)}`;
  writeFileSync(join(dir, final), buf);
  const row = { path: `${kind.folder}/${final}`, kind: kind.id, original_name: originalName || name, sha256, bytes: buf.length, size, source, ...(sourceUrl ? { source_url: sourceUrl } : {}), ...(lowRes ? { low_res_kept: true } : {}), added: new Date().toISOString().slice(0, 10) };
  manifest.assets = manifest.assets.filter((a) => a.path !== row.path).concat(row);
  writeManifest(gym, manifest);
  // The first logo uploaded becomes the profile's logo file, unless one is already named.
  if (kind.id === "logo") {
    const pf = join(brandDir(gym), "gym-profile.json"), profile = readJsonFile(pf);
    if (profile && !profile.brand_lock?.logo?.files?.primary) {
      const lock = (profile.brand_lock ||= {}); const logo = (lock.logo ||= {}); (logo.files ||= {}).primary = row.path;
      writeWhole(pf, JSON.stringify(profile, null, 2) + "\n");
      row.logo_set = true;
    }
  }
  return row;
}

/** An asset the owner no longer wants: moved to brand-assets/_trash (never deleted), noted in the manifest. */
function removeAsset(gym, kindId, name) {
  const kind = assetKind(kindId);
  if (!kind || !ASSET_NAME.test(name)) throw fail(404, "no such asset");
  const path = `${kind.folder}/${name}`, abs = join(assetsDir(gym), path);
  if (!existsSync(abs)) throw fail(404, "no such asset");
  const profile = readJsonFile(join(brandDir(gym), "gym-profile.json"));
  const logo = profile?.brand_lock?.logo?.files?.primary;
  if (kind.id === "logo" && (logo === path || logo === name)) throw fail(409, "this is the profile's logo file — choose another logo first (Brand & photography)");
  const trash = join(assetsDir(gym), "_trash");
  mkdirSync(trash, { recursive: true });
  const to = join(trash, `${new Date().toISOString().slice(0, 10)}-${kind.folder}-${name}`);
  renameSync(abs, existsSync(to) ? to.replace(/(\.[^.]+)$/, `-${Date.now().toString(36)}$1`) : to);
  const manifest = readManifest(gym);
  const row = manifest.assets.find((a) => a.path === path && !a.removed);
  if (row) { row.removed = new Date().toISOString().slice(0, 10); row.trashed = `_trash/${basename(to)}`; }
  else manifest.assets.push({ path, kind: kind.id, source: "folder", removed: new Date().toISOString().slice(0, 10), trashed: `_trash/${basename(to)}` });
  writeManifest(gym, manifest);
  return { ok: true, trashed: `_trash/${basename(to)}` };
}

// ── The website's reading (onboarding, part one) ─────────────────────────────
// read-website.mjs writes brands/{gym}/onboarding/website/reading.json; the owner ticks what to keep and
// acceptWebsite files it: photos and the logo into brand-assets through saveAsset (source "website", with
// the address it came from), the colours, fonts, address and Instagram into the profile — never over a
// locked colour, and only after the profile with them passes validateProfile.
const FILE_AS = ["facility", "coaches", "members", "brand", "other"];
const KIND_TO_FOLDER = { premises: "facility", coaches: "coaches", members: "members", graphic: "brand", screenshot: "brand", logo: "logo", other: "other" };
const HEX6 = /^#[0-9A-F]{6}$/i;
function websiteView(gym) {
  const r = readReading(brandDir(gym)), profile = readJsonFile(join(brandDir(gym), "gym-profile.json")) || {};
  const have = new Map(readManifest(gym).assets.filter((a) => a.sha256 && !a.removed && existsSync(join(assetsDir(gym), a.path))).map((a) => [a.sha256, a.path]));
  const base = `/files/brands/${gym}/${ONBOARDING_DIR}`;
  const lock = profile.brand_lock || {};
  return {
    min_photo_px: MIN_PHOTO_PX, file_as: FILE_AS, kind_to_folder: KIND_TO_FOLDER,
    profile: { website: profile.website || "", colors: lock.colors || {}, typography: lock.typography || {}, locations: profile.locations || [], social: profile.social || {}, logo: lock.logo?.files?.primary || "" },
    reading: r && {
      ...r,
      screenshot_url: `${base}/${r.screenshot}`,
      photos: (r.photos || []).map((p) => ({ ...p, image_url: `${base}/${p.file}`, thumb_url: `${base}/${p.thumb || p.file}`, have: have.get(p.sha256) || null, file_as: KIND_TO_FOLDER[p.kind] || "other" })),
      logos: (r.logos || []).map((l) => ({ ...l, image_url: `${base}/${l.file}`, have: (l.sha256 && have.get(l.sha256)) || null })),
    },
  };
}
/** A filing name for a file from the website: web-{its name}, a slug the asset rules accept. */
const webName = (file, ext, fallback = "image") => `web-${basename(file).replace(/^(p\d+|logo-\d+)-?/, "").replace(/\.[^.]+$/, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50) || fallback}.${ext}`;
function acceptWebsite(gym, body) {
  const r = readReading(brandDir(gym));
  if (!r) throw fail(409, "read the website first");
  const dir = join(brandDir(gym), ONBOARDING_DIR), pf = join(brandDir(gym), "gym-profile.json");
  const changes = [];
  // The profile's part first, on a copy: nothing is filed when the profile it leads to would be refused.
  const edit = (profile, say) => {
    const lock = (profile.brand_lock ||= {}), colors = (lock.colors ||= {});
    for (const role of ["primary", "secondary", "accent"]) {
      const hex = body.colours?.[role];
      if (hex == null || hex === "") continue;
      if (!HEX6.test(hex) || !(r.colours?.candidates || []).some((c) => c.hex === hex.toUpperCase())) throw fail(400, `${role}: ${hex} is not one of the colours the website showed`);
      const had = colors[role];
      if (had?.hex && had.locked) { say(`${role} colour kept: ${had.hex} is locked in the profile`); continue; }
      colors[role] = { ...(had || {}), hex: hex.toUpperCase(), name: had?.name || "", locked: false, source: "website" };
      say(`${role} colour ${hex.toUpperCase()}`);
    }
    const typo = (lock.typography ||= {});
    for (const role of ["headline", "body"]) {
      if (!body.fonts?.[role]) continue;
      const fam = r.fonts?.[role];
      if (!fam) continue;
      if (typo[role]?.family) { say(`${role} font kept: ${typo[role].family}`); continue; }
      typo[role] = { ...(typo[role] || {}), family: fam };
      say(`${role} font ${fam}`);
    }
    if (body.address) {
      const a = (r.identity?.addresses || []).find((x) => x.postal_code === String(body.address));
      if (!a) throw fail(400, "that address is not one the website showed");
      const locs = (profile.locations ||= []);
      if (locs.some((l) => String(l.postal_code) === a.postal_code)) say(`address ${a.postal_code} is already a location`);
      else {
        const row = { label: "", address: a.address, postal_code: a.postal_code, ...(Number.isFinite(a.lat) ? { lat: a.lat, lng: a.lng } : {}), nearest_mrt: "", catchment: "", opening_hours: "" };
        const empty = locs.findIndex((l) => !l.address && !l.postal_code);
        if (empty >= 0) locs[empty] = { ...locs[empty], ...row, label: locs[empty].label || "" }; else locs.push(row);
        say(`location added: ${a.address}`);
      }
    }
    const social = { ...(profile.social || {}) };
    if (body.instagram) { const h = String(body.instagram).replace(/^@/, "").toLowerCase(); if (!(r.identity?.instagram || []).some((x) => x.value === h)) throw fail(400, "that Instagram account is not one the website linked"); social.instagram = h; say(`Instagram @${h}`); }
    if (body.facebook) { if (!(r.identity?.facebook || []).some((x) => x.value === body.facebook)) throw fail(400, "that Facebook Page is not one the website linked"); social.facebook = body.facebook; say(`Facebook ${body.facebook}`); }
    if (Object.keys(social).length) profile.social = social;
    if (!profile.website) { profile.website = r.url; say(`website ${r.url}`); }
    return profile;
  };
  const trial = edit(JSON.parse(JSON.stringify(readJsonFile(pf) || {})), () => {});
  const { errors } = validateProfile(trial, { gymDir: brandDir(gym) });
  if (errors.length) throw Object.assign(fail(400, errors[0]), { errors });

  const added = [], skipped = [];
  const file = (id, rel, kind, url, keepLowRes) => {
    const abs = join(dir, rel);
    if (!rel || rel.includes("..") || !existsSync(abs)) { skipped.push({ id, reason: "the file from the reading is gone; read the website again" }); return null; }
    try { const row = saveAsset(gym, kind, webName(rel, extname(rel).slice(1).toLowerCase(), kind === "logo" ? "logo" : "photo"), readFileSync(abs), url ? basename(new URL(url).pathname) : basename(rel), { source: "website", sourceUrl: url || r.url, keepLowRes }); added.push({ id, path: row.path, kind, ...(row.logo_set ? { logo_set: true } : {}) }); return row; }
    catch (e) { skipped.push({ id, reason: e.message, ...(e.low_res ? { low_res: true } : {}) }); return null; }
  };
  for (const pick of Array.isArray(body.photos) ? body.photos : []) {
    const ph = (r.photos || []).find((x) => x.id === pick?.id);
    if (!ph) { skipped.push({ id: pick?.id, reason: "not a photo from the reading" }); continue; }
    if (!FILE_AS.includes(pick.kind)) { skipped.push({ id: ph.id, reason: `file it as one of ${FILE_AS.join(", ")}` }); continue; }
    file(ph.id, ph.file, pick.kind, ph.url, pick.keep_low_res === true);
  }
  if (body.logo) {
    const l = (r.logos || []).find((x) => x.id === body.logo);
    if (!l) skipped.push({ id: body.logo, reason: "not a logo from the reading" });
    else file(l.id, l.file, "logo", l.url, false);
  }
  if (body.screenshot === true) file("home", r.screenshot, "brand", r.url, false);
  const profile = edit(readJsonFile(pf) || {}, (t) => changes.push(t));
  writeWhole(pf, JSON.stringify(profile, null, 2) + "\n");
  return { ok: true, added, skipped, changes };
}

/**
 * The gym's Instagram videos (instagram-videos.mjs), sorted for an offer when one is given: each with what the agent
 * said, the owner's move, whether it is in, and its flags with the second they happen.
 */
function igVideosView(gym, { offer = "", audience = "" } = {}) {
  const dir = brandDir(gym), lib = readIgVideos(dir), profile = readJsonFile(join(dir, "gym-profile.json")) || {}, base = `/files/brands/${gym}/${IGV_DIR}`;
  let rows = []; try { rows = allRows(dir); } catch {}
  const sorted = offer ? Object.fromEntries(videosForOffer(dir, { offer, audience, rows }).map((r) => [r.id, r])) : {};
  const running = (k) => [...runs.values()].find((r) => !r.done && r.kind === k && r.gym === gym)?.id || null;
  const unread = igToRead(lib).length;
  const words = listBatches(gym)[0]?.words || {};
  return {
    handle: lib.handle || profile.social?.instagram || "", account: lib.account, read_at: lib.read_at, posts_read: lib.posts_read ?? null, meta_ready: !!metaConfig({ gym }).token, ffmpeg: hasFfmpeg(),
    default_posts: DEFAULT_POSTS, max_posts: MAX_POSTS, usd_per_video: IGV_USD, max_listen: IGV_MAX_LISTEN, unread, offer, audience,
    offers: [...new Set([words.offer, ...readWordings(dir).map((w) => w.text)].filter(Boolean))], last: { offer: words.offer || "", audience: words.audience || "" },
    reading: running("instagram-videos-read"), listening: running("instagram-videos-listen"), adding: running("instagram-videos-batch"),
    ready_rules: IG_READY, usd_per_cut: IGV_USD_CUT,
    plan: offer ? igBatchPlan(dir, { offer, audience, rows }) : null,
    videos: lib.videos.filter((v) => !v.hidden).map((v) => ({ id: v.id, post: v.post, taken: v.taken, caption: (v.caption || "").slice(0, 400), likes: v.likes, comments: v.comments, product: v.product,
      seconds: v.seconds ?? null, w: v.w ?? null, h: v.h ?? null, sound: v.sound ?? null, from: v.from || null, no_file: v.no_file || null, read_error: v.read_error || null, skip: v.skip || null,
      thumb: v.thumb ? `${base}/${v.thumb}` : null, url: v.file ? `${base}/${v.file}` : null, frames: v.read?.frames ? `${base}/frames/${v.read.frames}` : null,
      read: v.read ? { shows: v.read.shows || "", music: !!v.read.music, to_camera: !!v.read.to_camera, who: v.read.who || null, said: (v.read.phrases || []).filter((x) => x.kind !== "lyrics").map((x) => x.text).join(" ").slice(0, 600), screen: [...new Set((v.read.screen || []).map((x) => x.text))].slice(0, 12) } : null,
      flags: sorted[v.id]?.flags || igFlagsOf(v), ready: igReadiness(v), cut: v.cut && offer && v.cut.offer === igOfferKey(offer) ? { seconds: v.cut.seconds, ranges: v.cut.ranges, url: v.cut.file ? `${base}/${v.cut.file}` : null } : null, fit: sorted[v.id] ? { fit: sorted[v.id].fit, why: sorted[v.id].why, agent: sorted[v.id].agent, choice: sorted[v.id].choice, in: sorted[v.id].in, used: sorted[v.id].used, named: sorted[v.id].named } : null,
      used: (sorted[v.id]?.used || igUses(v, rows)).map((u) => ({ how: u.how, batch: u.batch || null, folder: u.folder || null, ad_id: u.ad_id || null, name: u.name || null, adset: u.adset || null, offer: u.offer || null, on_meta: !!u.on_meta, running: !!u.running, status: u.status || null, leads: u.leads ?? null, spend: u.spend ?? null, cost_per_lead: u.cost_per_lead ?? null })) })),
    uses_checked: lib.uses_checked || null,
  };
}

/** Copy the owner wrote that says a season or holiday word: kept (his word), and said once (2026-12-18). */
function seasonWarning(d, offer) {
  const w = seasonsIn(`${d.message || ""} ${d.headline || ""} ${d.description || ""}`).filter((x) => !String(offer || "").toLowerCase().includes(x.toLowerCase()));
  return w.length ? [`Kept, and it says ${w.map((x) => `"${x}"`).join(", ")}: a season or holiday word ties the ad to a time of year. Change it if the ad will run past then.`] : [];
}

// The Instagram reading (read-instagram.mjs): photos only, filed the website's way with the post's address as
// where each came from; the handle read becomes the profile's Instagram when it has none.
function instagramView(gym) {
  const r = readInstagramReading(brandDir(gym)), profile = readJsonFile(join(brandDir(gym), "gym-profile.json")) || {};
  const have = new Map(readManifest(gym).assets.filter((a) => a.sha256 && !a.removed && existsSync(join(assetsDir(gym), a.path))).map((a) => [a.sha256, a.path]));
  const base = `/files/brands/${gym}/${INSTAGRAM_DIR}`;
  return {
    min_photo_px: MIN_PHOTO_PX, file_as: FILE_AS, meta_ready: !!metaConfig({ gym }).token, default_posts: DEFAULT_POSTS, max_posts: MAX_POSTS,
    profile: { instagram: profile.social?.instagram || "", website_instagram: readReading(brandDir(gym))?.identity?.instagram?.[0]?.value || "", website_handles: (readReading(brandDir(gym))?.identity?.instagram || []).map((x) => x.value) },
    reading: r && { ...r, photos: (r.photos || []).map((p) => ({ ...p, image_url: `${base}/${p.file}`, thumb_url: `${base}/${p.thumb || p.file}`, have: have.get(p.sha256) || null, file_as: KIND_TO_FOLDER[p.kind] || "other" })) },
  };
}
function acceptInstagram(gym, body) {
  const r = readInstagramReading(brandDir(gym));
  if (!r) throw fail(409, "read Instagram first");
  const dir = join(brandDir(gym), INSTAGRAM_DIR), added = [], skipped = [], changes = [];
  for (const pick of Array.isArray(body.photos) ? body.photos : []) {
    const ph = (r.photos || []).find((x) => x.id === pick?.id);
    if (!ph) { skipped.push({ id: pick?.id, reason: "not a photo from the reading" }); continue; }
    if (!FILE_AS.includes(pick.kind)) { skipped.push({ id: ph.id, reason: `file it as one of ${FILE_AS.join(", ")}` }); continue; }
    const abs = join(dir, ph.file);
    if (!existsSync(abs)) { skipped.push({ id: ph.id, reason: "the file from the reading is gone; read Instagram again" }); continue; }
    const post = String(ph.post || "").match(/\/(p|reel)\/([A-Za-z0-9_-]+)/)?.[2];
    const name = `ig-${r.handle.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24)}-${(post || ph.id).toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 20)}${ph.of > 1 ? `-${ph.in_post}` : ""}${extname(ph.file).toLowerCase()}`;
    try { const row = saveAsset(gym, pick.kind, name, readFileSync(abs), basename(ph.file), { source: "instagram", sourceUrl: ph.post || `https://www.instagram.com/${r.handle}/`, keepLowRes: pick.keep_low_res === true }); added.push({ id: ph.id, path: row.path, kind: pick.kind }); }
    catch (e) { skipped.push({ id: ph.id, reason: e.message, ...(e.low_res ? { low_res: true } : {}) }); }
  }
  const pf = join(brandDir(gym), "gym-profile.json"), profile = readJsonFile(pf) || {};
  if (added.length && !profile.social?.instagram) { profile.social = { ...(profile.social || {}), instagram: r.handle }; writeWhole(pf, JSON.stringify(profile, null, 2) + "\n"); changes.push(`Instagram @${r.handle}`); }
  return { ok: true, added, skipped, changes };
}

const referencesDir = (gym) => join(brandDir(gym), REFERENCES_DIR);
function listReferences(gym) {
  const dir = referencesDir(gym);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => REFERENCE_NAME.test(f)).sort().map((name) => ({ name, url: `/files/brands/${gym}/${REFERENCES_DIR}/${name}`, read: existsSync(join(dir, `${name}.description.json`)) }));
}
/** The library's drafts and the scenes drafted for a batch, for the panel. */
const sceneCard = (s) => ({ id: s.id, scene: s.scene, audience: s.audience || "any", format: formatOf(s), backdrop: s.backdrop || null, stance: s.stance || null, expression: s.expression || null, eye_contact: s.eye_contact ?? null, pose: s.pose, people: s.people, exercise: s.exercise || null, age: s.age || null, setting: s.setting || null, equipment: s.equipment || null, muscles: s.muscles || null, mood: s.mood || null, room: s.room || null, draft: isDraft(s), source: s.source || null, added: s.added || null, covers: s.covers || null, direction: s.direction || null, prefer_layout: s.prefer_layout || null });
function sceneDrafts(gym) {
  const p = join(brandDir(gym), "scenes.json");
  if (!existsSync(p)) return [];
  return readLibrary(p).scenes.filter(isDraft).map(sceneCard);
}
function batchScenes(gym, batch) {
  const p = join(brandDir(gym), "scenes.json");
  if (!existsSync(p)) return [];
  return readLibrary(p).scenes.filter((s) => s.source === `batch:${batch}` && !isRetired(s)).map(sceneCard);
}

function listClients() {
  if (!existsSync(BRANDS)) return [];
  return readdirSync(BRANDS)
    .filter((n) => !n.startsWith(".") && okSlug(n) && statSync(join(BRANDS, n)).isDirectory())
    .map((gym) => {
      const dir = join(BRANDS, gym);
      const profile = readJsonFile(join(dir, "gym-profile.json"));
      const offersDir = join(dir, "offers");
      const offers = existsSync(offersDir)
        ? readdirSync(offersDir).filter((f) => f.endsWith(".json")).map((f) => f.replace(/\.json$/, ""))
        : [];
      const outDir = join(dir, "outputs");
      const outputs = existsSync(outDir)
        ? readdirSync(outDir).filter((n) => statSync(join(outDir, n)).isDirectory())
        : [];
      return {
        gym,
        display_name: profile?.display_name || "",
        gym_abbr: profile?.gym_abbr || "",
        has_profile: !!profile,
        to_do: profile ? profileCompleteness(profile, { gymDir: dir, cleanPhotos: cleanPhotos(gym).filter((x) => !x.people).length, roomReference: !!profile?.creative_defaults?.room_reference, scenes: sceneStatus(gym), wordings: readWordings(dir).length }).to_do : null,
        offers,
        outputs,
        asset_counts: countAssets(dir),
      };
    });
}

/** A profile as the panel shows it: the file, how finished it is, and its Create defaults filled in. */
function profileView(gym) {
  const dir = brandDir(gym), profile = readJsonFile(join(dir, "gym-profile.json"));
  const completeness = profileCompleteness(profile, { gymDir: dir, cleanPhotos: cleanPhotos(gym).filter((x) => !x.people).length, roomReference: !!profile?.creative_defaults?.room_reference, scenes: sceneStatus(gym), wordings: readWordings(dir).length });
  return { profile, assets: countAssets(dir), completeness, setup: { imported: existsSync(join(dir, "onboarding", "import.json")) }, creative_defaults: { ...CREATIVE_DEFAULTS, ...(profile?.creative_defaults || {}) }, logo: logoUrl(gym, profile), brand_palettes: brandPalettes(profile), palette_modes: PALETTE_MODES };
}
function logoUrl(gym, profile) {
  const f = profile?.brand_lock?.logo?.files?.primary;
  if (!f || f.includes("..")) return null;
  const rel = f.startsWith("brand-assets/") ? f.slice("brand-assets/".length) : f;
  return existsSync(join(brandDir(gym), "brand-assets", rel)) && (IMAGE_EXT.has(extname(rel).toLowerCase()) || extname(rel).toLowerCase() === ".svg") ? `/files/brands/${gym}/brand-assets/${rel}` : null;
}

function countAssets(dir) {
  const out = {};
  for (const sub of ["logo", "facility", "coaches", "members"]) {
    const p = join(dir, "brand-assets", sub);
    out[sub] = existsSync(p) ? readdirSync(p).filter((f) => /\.(png|jpe?g|webp)$/i.test(f)).length : 0;
  }
  return out;
}

/** Setup status — this is the question that kept coming up: what is actually configured? */
function setupStatus() {
  const env = {};
  const envPath = join(REPO_ROOT, ".env");
  if (existsSync(envPath)) {
    for (const line of readFileSync(envPath, "utf-8").split("\n")) {
      const m = line.match(/^([A-Z_]+)=(.*)$/);
      if (m) env[m[1]] = m[2].trim();
    }
  }
  const isSet = (k) => !!env[k] && !/^your-/.test(env[k]);
  let firecrawl = false;
  try { execFileSync("command", ["-v", "firecrawl"], { shell: "/bin/sh", stdio: "ignore" }); firecrawl = true; } catch {}
  return {
    checks: [
      { key: "GEMINI_KEY", label: "Gemini API key", ok: isSet("GEMINI_KEY"), blocks: "Image generation (Phase 3)",
        fix: "Add GEMINI_KEY=... to .env — get one at aistudio.google.com" },
      { key: "APIFY_TOKEN", label: "Apify token", ok: hasApify(), blocks: "Competitor swipe (Phase 0)",
        fix: "Add APIFY_TOKEN=... to .env" },
      { key: "FIRECRAWL", label: "Firecrawl CLI", ok: firecrawl, blocks: "Brand research (Phase 1)",
        fix: "npm install -g firecrawl-cli && firecrawl auth" },
      { key: "FAL_KEY", label: "FAL key (backup generator)", ok: isSet("FAL_KEY"), optional: true, blocks: "Backup image generator only",
        fix: "Optional. Add FAL_KEY=... to .env" },
      { key: "META_ACCESS_TOKEN", label: "Meta link (a system-user token, app id and secret per gym)", ok: listClients().some((c) => { const m = metaConfig({ gym: c.gym }); return !!m.token && !!m.appSecret; }), optional: true, blocks: "Publishing to Meta (the Meta link page)",
        fix: "Add META_ACCESS_TOKEN_{GYM}, META_APP_ID_{GYM} and META_APP_SECRET_{GYM} to .env for each gym — the Meta link page says how to get them" },
    ],
    node: process.version,
  };
}

// ── Offer-first batches (Step 7) ─────────────────────────────────────────────

/** Clean real photos a batch may use: whatever sits in a brand-assets/*-clean folder (clean-photo.mjs). */
function cleanPhotos(gym) {
  const base = join(brandDir(gym), "brand-assets");
  if (!existsSync(base)) return [];
  return readdirSync(base).filter((d) => d.endsWith("-clean") && statSync(join(base, d)).isDirectory())
    .flatMap((d) => readdirSync(join(base, d)).filter((f) => IMAGE_EXT.has(extname(f).toLowerCase())).map((f) => `${d}/${f}`))
    // reference-clean/ holds cleaned coach and member photos: a room reference only, never an ad (people photos are references only).
    .map((path) => { const kept = ownerKept(join(base, path)); return { path, url: `/files/brands/${gym}/brand-assets/${path}`, people: path.startsWith(`${REFERENCE_CLEAN}/`), ...(kept ? { kept: kept.kept_on, kept_with: kept.left || [] } : {}) }; });
}

// ── The clean-up's flagged photos, and the owner's word on them ──────────────
// A clean-up run that flags a photo keeps its last candidate in outputs/clean-{date}/. The owner may look at
// it beside the original and keep it anyway: it is copied to facility-clean with a line in owner-kept.json
// (the file's name and its contents' hash), which the batch's checks honour (ownerKept in check-visual.mjs).
const CLEAN_ID = /^[a-z0-9][a-z0-9-]{0,80}$/;
const cleanDirOf = (gym) => join(brandDir(gym), "brand-assets", "facility-clean");
/** Cleaned coach and member photos land here: the room reference a gym without premises photos can still have (2026-10-07, F45 Xinyi). */
const REFERENCE_CLEAN = "reference-clean";
const CLEAN_KINDS = new Set(["facility", "coaches", "members"]);
function cleanRuns(gym) {
  const out = join(brandDir(gym), "outputs");
  if (!existsSync(out)) return [];
  return readdirSync(out).filter((d) => /^clean-\d{4}-\d\d-\d\d$/.test(d) && existsSync(join(out, d, "report.json"))).sort().reverse()
    .map((d) => ({ run: d, dir: join(out, d), report: readJsonFile(join(out, d, "report.json")) }));
}
/** The photos the latest run that tried them flagged, each with its last candidate — unless a clean copy exists. */
function flaggedCleans(gym) {
  const seen = new Set(), out = [];
  for (const { run, dir, report } of cleanRuns(gym)) for (const r of report?.results || []) {
    if (!r?.id || seen.has(r.id)) continue;
    seen.add(r.id);
    const people = /\/(coaches|members)\//.test(String(r.photo || "")), cleanDir = people ? join(brandDir(gym), "brand-assets", REFERENCE_CLEAN) : cleanDirOf(gym);
    if (r.status !== "flagged" || existsSync(join(cleanDir, `${r.id}.png`))) continue;
    const a = [...(r.attempts || [])].reverse().find((x) => x.file && existsSync(join(dir, basename(x.file))));
    if (!a) continue;
    const base = `/files/brands/${gym}/outputs/${run}`;
    out.push({ people, id: r.id, photo: basename(r.photo || ""), run, attempt: a.attempt, failures: r.failures || [], notes: r.notes || [], after_url: `${base}/${basename(a.file)}`, before_url: existsSync(join(dir, `${r.id}.source.png`)) ? `${base}/${r.id}.source.png` : null });
  }
  return out;
}
function keepFlagged(gym, id) {
  if (!CLEAN_ID.test(String(id || ""))) throw fail(400, "name the flagged photo");
  const f = flaggedCleans(gym).find((x) => x.id === id);
  if (!f) throw fail(404, "no flagged photo of that name is waiting (it may be clean already, or was never edited)");
  const { dir } = cleanRuns(gym).find((r) => r.run === f.run);
  const buf = readFileSync(join(dir, basename(f.after_url)));
  // A cleaned people photo is kept as a room reference only (reference-clean), never where the real-photo ads come from.
  const cleanDir = f.people ? join(brandDir(gym), "brand-assets", REFERENCE_CLEAN) : cleanDirOf(gym);
  mkdirSync(cleanDir, { recursive: true });
  const name = `${id}.png`, recPath = join(cleanDir, OWNER_KEPT), rec = readJsonFile(recPath) || {};
  writeFileSync(join(cleanDir, name), buf);
  rec[name] = { sha256: createHash("sha256").update(buf).digest("hex"), kept_on: new Date().toISOString().slice(0, 10), from: `${f.run}, attempt ${f.attempt}`, left: f.failures };
  writeWhole(recPath, JSON.stringify(rec, null, 2) + "\n");
  return { ok: true, kept: `${basename(cleanDir)}/${name}` };
}
/** A cleaned copy the owner no longer wants: moved to _trash (never deleted), its kept line dropped. */
function discardClean(gym, name) {
  if (typeof name !== "string" || !/^[a-z0-9][a-z0-9-]{0,80}\.(png|jpe?g|webp)$/.test(name) || !existsSync(join(cleanDirOf(gym), name))) throw fail(404, "no such cleaned photo");
  const rel = `facility-clean/${name}`, profile = readJsonFile(join(brandDir(gym), "gym-profile.json"));
  if ((profile?.creative_defaults?.real_photos || []).includes(rel)) throw fail(409, "this is one of the gym's real photos on Ad defaults: untick it there first");
  const trash = join(brandDir(gym), "brand-assets", "_trash");
  mkdirSync(trash, { recursive: true });
  const to = join(trash, `${new Date().toISOString().slice(0, 10)}-facility-clean-${name}`);
  renameSync(join(cleanDirOf(gym), name), existsSync(to) ? to.replace(/(\.[^.]+)$/, `-${Date.now().toString(36)}$1`) : to);
  const recPath = join(cleanDirOf(gym), OWNER_KEPT), rec = readJsonFile(recPath);
  if (rec?.[name]) { delete rec[name]; writeWhole(recPath, JSON.stringify(rec, null, 2) + "\n"); }
  return { ok: true, trashed: `_trash/${basename(to)}` };
}

function sceneStatus(gym) {
  const p = join(brandDir(gym), "scenes.json");
  const lib = readJsonFile(p);
  if (!lib) return { exists: false, approved: false, counts: {} };
  return { exists: true, ...libraryStatus({ ...lib, scenes: lib.scenes || [] }) };
}

/**
 * The areas this gym's earlier batches named, the most used first (2026-11-14): offered on Generate Creatives as chips
 * the owner may tick when he has given no location — never filled in for him, and never the whole country.
 */
function usedLocations(gym) {
  const dir = join(brandDir(gym), "batches"), seen = new Map();
  if (existsSync(dir)) for (const id of readdirSync(dir)) for (const l of readJsonFile(join(dir, id, "brief.json"))?.locations || []) {
    if (typeof l !== "string" || !l.trim() || isWholeCountry(l) || validateInputs({ location: l, audience: null, offer: "x" }).length) continue;
    const k = l.trim().toUpperCase(); seen.set(k, (seen.get(k) || 0) + 1);
  }
  return [...seen.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 6).map(([k]) => k);
}
function listBatches(gym) {
  const dir = join(brandDir(gym), "batches");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((id) => okSlug(id) && existsSync(briefPath(gym, id))).sort().reverse().map((id) => {
    const brief = readJsonFile(briefPath(gym, id));
    const out = join(brandDir(gym), "outputs", id);
    const batch = readJsonFile(join(out, "batch.json"));
    return {
      id, words: { offer: brief.offer, locations: brief.locations, audience: brief.audience ?? null },
      made: batch?.made || null, ads: batch?.ads?.length || 0, image_calls: batch?.image_calls ?? null,
      // A finished batch may still have something to make (2026-11-17): a photo or video that failed last time, or videos a new run would film or cut again. Its card offers Run again… for these.
      left: (batch?.failed || []).length, videos: videoCount(brief.videos), imported: brief.imported || null,
      // Merged batches (merge-batches.mjs): the batches this one was made from, or the merged batch this one went into (while that is still there).
      merged_from: brief.imported === MERGED ? brief.merged_from || [] : null, merged_into: mergedInto(brandDir(gym), brief),
      gallery: existsSync(join(out, "gallery.html")) ? `/files/brands/${gym}/outputs/${id}/gallery.html` : null,
      // For the campaign cards: the first ad as a thumbnail, whether picks and Stories exist.
      thumb: batch?.ads?.[0] ? `/files/brands/${gym}/outputs/${id}/${batch.ads[0].file}` : null,
      selected: existsSync(join(out, "selections.json")),
      stories: brief.imported === MERGED ? (batch?.ads || []).filter((a) => a.story_file && existsSync(join(out, a.story_file))).length : (() => { const s = readJsonFile(join(out, "stories.json")); return s ? s.ads.length : 0; })(),
      directed: !!brief.direction,
      published: (() => { const r = readJsonFile(join(out, "publish.json")), x = readJsonFile(join(out, "results.json")); return r?.campaign?.id ? { ads: Object.keys(r.ads || {}).length, done: !!r.done, at: r.runs?.[r.runs.length - 1]?.started || r.started || null, status: x?.campaign?.words || "paused", leads: x?.campaign?.all_time?.leads ?? null, spend: x?.campaign?.all_time?.spend ?? null, cost_per_lead: x?.campaign?.all_time?.cost_per_lead ?? null, pulled: x?.pulled || null } : null; })(),
      review: batch ? (() => { const c = reviewState(gym, id).counts; return { kept: c.kept, excluded: c.excluded, unreviewed: c.unreviewed }; })() : null,
      running: activeRun(gym, id),
      // A run the owner stopped before the batch was made: said on its card, with what it had spent.
      stopped: !batch && readJsonFile(join(out, "progress.json"))?.stage === "stopped" ? { image_calls: readJsonFile(join(out, "spend.json"))?.image_calls ?? 0 } : null,
      // A run that ended on an error, or that is no longer running without finishing (a crash, a panel restart that
      // took it with it): the card offers Run again, as it does for a stopped one.
      failed: !batch && !activeRun(gym, id) && !orphanBatch(gym, id) && ["failed", "photos", "fit", "looks", "render", "gallery"].includes(readJsonFile(join(out, "progress.json"))?.stage) ? { stage: readJsonFile(join(out, "progress.json")).stage, error: readJsonFile(join(out, "progress.json")).error || null, image_calls: readJsonFile(join(out, "spend.json"))?.image_calls ?? 0 } : null,
    };
  });
}

/** The brief's problems (Step 6 rules, plus the scene library) and what it would make. */
/**
 * The Generate Creatives screen's Spread switch arrives as `spread: true`; it becomes the brief's `must_show` here, cut to
 * what the gym's approved scenes can show for the batch's audience (`spreadFor`), with what was left out said.
 * A library that cannot load yet gives no spread (the check says why the batch cannot run).
 */
function resolveSpread(gym, brief) {
  if (!brief || typeof brief !== "object" || !("spread" in brief)) return { brief, spread: null };
  const { spread, ...rest } = brief;
  // A directed batch photographs what its reference or words show, from the scenes it drafts for itself;
  // a spread worked out from the whole library would ask those scenes for what they cannot show (2026-09-28).
  if (spread === true && rest.direction && (rest.direction.words || rest.direction.reference)) return { brief: rest, spread: { must_show: {}, left_out: [], reason: "off for a directed batch: the reference or your words decide what the photos show" } };
  if (spread !== true || !(rest.generated > 0) || rest.must_show) return { brief: rest, spread: null };
  // A portrait batch spreads across backdrops, poses and ages by itself: the Spread's wish is about exercises and equipment.
  const m = mixFor(gym, rest), fmt = mixName(m) || "workout";
  if (!(m.workout > 0)) return { brief: rest, spread: { must_show: {}, left_out: [], reason: `off for a ${fmt.replace("-", " ")} batch: it spreads across backdrops, poses and ages by itself` } };
  let scenes = [];
  try { scenes = loadScenes(join(brandDir(gym), "scenes.json")).filter((s) => formatOf(s) === "workout"); } catch { return { brief: rest, spread: { must_show: {}, left_out: [], reason: "no approved scenes yet" } }; }
  // With an age range the ages come from the bell curve (plan-offer-batch → ageTargets), so the spread leaves them out.
  const wish = Array.isArray(rest.age_range) ? Object.fromEntries(Object.entries(SPREAD_WISH).filter(([k]) => k !== "age")) : SPREAD_WISH;
  const s = spreadFor({ scenes, audience: sceneAudience(rest.audience, rest.scene_audience), count: m.workout, wish }); // the workout photos of the batch
  return { brief: Object.keys(s.must_show).length ? { ...rest, must_show: s.must_show } : rest, spread: s };
}
/** A brief's photos per format (the planner's own rule, batchMix): its mix, else all of its one format, else the gym's default mix turned into photos. */
function mixFor(gym, brief) {
  if (!brief || typeof brief !== "object") return {};
  // A gym that has set no mix: half workout, half studio portraits, over the kinds it has approved scenes for (2026-12-02);
  // a batch whose photos are planned already keeps the kinds it was planned with.
  const id = typeof brief.batch_id === "string" && /^[\w.-]+$/.test(brief.batch_id) && !brief.batch_id.includes("..") ? brief.batch_id : null;
  return batchMix(brief, readJsonFile(join(brandDir(gym), "gym-profile.json")) || {}, { has: readyKinds(brandDir(gym), brief), made: id ? madeMix(join(brandDir(gym), "outputs", id)) : null });
}
/** The gym's default mix as shares: its own, else the standing half and half over the kinds it has approved scenes for. */
const gymMix = (gym) => mixOf(readJsonFile(join(brandDir(gym), "gym-profile.json")) || {}, { has: readyKinds(brandDir(gym), null) });
function checkBrief(gym, raw) {
  const { brief, spread } = resolveSpread(gym, raw);
  // The room reference: the brief's own, else the gym's (Ad defaults → Room reference: a cleaned premises photo, or a
  // cleaned coach/member photo that is only ever a reference). Without one, a gym without premises photos generated
  // rooms from nothing (F45 Xinyi, 2026-10-07). A real photo in the batch still stands in when the gym names none.
  if (brief && typeof brief === "object" && brief.reference == null) { const rr = (readJsonFile(join(brandDir(gym), "gym-profile.json")) || {}).creative_defaults?.room_reference; if (typeof rr === "string" && rr && !rr.includes("..") && existsSync(join(brandDir(gym), "brand-assets", rr))) brief.reference = rr;
    // A gym that has set none, in a batch with no real photo to stand in (none is ticked by itself since 2026-11-11): its
    // first cleaned premises photo is the reference — only ever a reference, never an ad — so the rooms still match.
    else if (!(Array.isArray(brief.real) && brief.real.length) && (brief.generated ?? 0) > 0) { const first = cleanPhotos(gym).find((x) => !x.people); if (first) brief.reference = first.path; } }
  // The gym's look (Ad defaults) rides on the brief when it names none and it differs from the standard, so the brief on disk says what ran.
  if (brief && typeof brief === "object") { const cd = (readJsonFile(join(brandDir(gym), "gym-profile.json")) || {}).creative_defaults || {}; if (brief.look == null && cd.look && cd.look !== "reference") brief.look = cd.look; }
  // The gym's default mix (Ad defaults) rides on a brief that names neither a format nor a mix, as photos, when it is not
  // all workout — so the brief on disk says what ran: one kind as `format`, several as `mix`.
  if (brief && typeof brief === "object" && brief.format == null && brief.mix == null && Number.isInteger(brief.generated) && brief.generated > 0) {
    const m = mixFor(gym, brief), one = mixName(m);
    if (one === "mixed") brief.mix = m; else if (one && one !== "workout") brief.format = one;
  }
  if (brief && typeof brief === "object" && brief.lean != null && brief.direction && (brief.direction.words || brief.direction.reference)) delete brief.lean; // a directed batch's words or reference decide the pictures
  const errors = validateBrief(brief, { brandDir: brandDir(gym) });
  // The feed shape (the owner's rule, 2026-11-10): feed ads are 4:5 and Stories 9:16; the square is no longer made. Only a
  // batch already made as a square may name it (its words changed, run again) — and it keeps that shape whatever is asked.
  if (brief && typeof brief === "object" && brief.ratio != null && !FEED_RATIOS.includes(brief.ratio)) {
    const made = typeof brief.batch_id === "string" && /^[\w.-]+$/.test(brief.batch_id) && !brief.batch_id.includes("..") ? madeShape(join(brandDir(gym), "outputs", brief.batch_id)) : null;
    if (made !== brief.ratio) errors.push("feed ads are made at 4:5 and their Stories versions at 9:16: the square (1:1) is no longer made");
  }
  const g = brief?.generated ?? 0, real = Array.isArray(brief?.real) ? brief.real : [];
  const scenes = sceneStatus(gym);
  const mix = mixFor(gym, brief), format = mixName(mix) || "workout", directedBrief = !!(brief?.direction && (brief.direction.words || brief.direction.reference));
  const audienceFor = sceneAudience(brief?.audience, brief?.scene_audience);
  if (g > 0 && !brief?.scenes) {
    if (!scenes.exists) errors.push("no scene library yet: generated photos need approved scenes. Draft the first ones on Draft Scenes, or set generated photos to 0 and use real photos only");
    else if (!scenes.approved) errors.push("no approved scenes yet: approve some on Draft Scenes (nothing is generated from a draft)");
    else if (audienceFor !== "any" && !(scenes.counts[audienceFor] || scenes.counts.any)) errors.push(`the scene library has no scenes for a "${audienceFor}" audience`);
    else if (!directedBrief) {
      // Every kind of photograph in the batch needs its own approved scenes, for this audience.
      for (const f of Object.keys(mix)) {
        const of = scenes.formats?.[f], name = f.replace("-", " ");
        if (!of?.total) errors.push(`no approved ${name} scenes yet: draft some on Draft Scenes (Refresh scenes…, format: ${name}) and approve them`);
        else if (audienceFor !== "any" && !(of.counts[audienceFor] || of.counts.any)) errors.push(`no approved ${name} scenes for a "${audienceFor}" audience yet: draft some on Draft Scenes`);
      }
    }
  }
  // Cards (Phase 5): each kind asked for must have that many ready — usable reviews, kept statements, kept timelines for this offer's length.
  const cards = brief?.cards && typeof brief.cards === "object" && !Array.isArray(brief.cards) ? Object.fromEntries(Object.entries(brief.cards).filter(([k, n]) => CARD_KINDS.includes(k) && Number.isInteger(n) && n > 0)) : {};
  if (Object.keys(cards).length) {
    const have = cardsAvailable(brandDir(gym), { offer: brief.offer || null, profile: readJsonFile(join(brandDir(gym), "gym-profile.json")) || {} });
    const need = { review: "paste or pull 5-star Google reviews on Library → Cards", statement: "draft some and keep the ones you want on Library → Cards", timeline: `draft some for a ${durationOf(brief.offer) || "?"} offer and keep the ones you want on Library → Cards` };
    for (const [k, n] of Object.entries(cards)) if (have[k] < n) errors.push(`${n} ${k} card${n === 1 ? "" : "s"} asked for, ${have[k]} ready: ${need[k]}`);
    if (cards.timeline && !durationOf(brief.offer)) errors.push("a timeline card needs an offer that names its length (6 Week …, 42 Day …)");
  }
  const photos = g + real.length, looks = brief?.looks_per_photo ?? 2, locs = Array.isArray(brief?.locations) ? brief.locations.length : 0;
  // Presenter videos (2026-11-12): the gym must have said who presents, that many scripts must be kept for this offer's
  // exact words, the room needs a photo, and ffmpeg must be on this machine. What it would take is said: seconds, dollars, the cap.
  const nv = videoCount(brief?.videos); let videos = null;
  if (nv > 0) {
    const profile = readJsonFile(join(brandDir(gym), "gym-profile.json")) || {};
    // A gym that presents with its real coaches needs neither an invented presenter nor a photo of the room: the coaches' own frames are both. Who can be filmed is said by the plan.
    const withCoaches = presentsOf(profile) === "coaches" || !!brief.coach;
    if (!withCoaches && !presenterOf(profile)) errors.push("say who presents the videos first: Ad defaults → Presenter (a woman or a man, or the gym's own coaches)");
    if (!hasFfmpeg()) errors.push("videos need ffmpeg on this machine: run `brew install ffmpeg` once in Terminal");
    if (!withCoaches && !(brief.reference || real[0])) errors.push("a video is filmed in the gym's own room: clean a premises photo on Photos & assets first");
    // A NEW batch films the scripts not filmed yet first, and keeps the ones it was given (2026-11-22): without this a gym's second batch for the same
    // offer picked among every ready script and could reuse the first batch's clips, filming nothing new. A batch already on disk is left as it is.
    if (brief.video_scripts == null && brief.paper_scripts == null && !(typeof brief.batch_id === "string" && brief.batch_id && existsSync(briefPath(gym, brief.batch_id)))) {
      try { const first = videoPlan(brandDir(gym), brief, { fresh: filmedScripts(brandDir(gym)) }), spoken = first.scripts.filter((_, i) => first.kinds[i] !== "paper").map((x) => x.id), paper = first.scripts.filter((_, i) => first.kinds[i] === "paper").map((x) => x.id);
        if (spoken.length) brief.video_scripts = spoken; if (paper.length) brief.paper_scripts = paper; } catch { /* said below, by the plan itself */ }
    }
    try { const vp = videoPlan(brandDir(gym), brief); videos = { coaches: vp.coaches.map((c) => (c ? { id: c.id, name: c.name } : null)), count: vp.count, active: vp.active, paper: vp.paper, videos: vp.videos, seconds: vp.seconds, reused: vp.reused, allow: vp.allow, max_seconds: vp.max_seconds, usd: vp.usd, usd_max: vp.usd_max, images: vp.images, scripts: vp.scripts.map((x) => x.id),
        // Which script each video films, with who presents it (2026-11-22), and how many videos share a script with another: each video its own is the rule, a shared one is said.
        each: vp.scripts.map((x, i) => ({ script: x.id, kind: vp.kinds[i], coach: vp.coaches[i]?.name || null, opens: String((x.lines || x.sheets || [])[0] || "").slice(0, 60) })),
        shared: vp.scripts.length - new Set(vp.scripts.map((x) => x.id)).size };
      // The sound check (2026-11-22): a coach who speaks in this batch has been heard by the owner in the gym's language, for the voice as it is described now.
      const lang = gymLanguage(profile), all = readCoaches(brandDir(gym)).coaches, need = [...new Set(vp.coaches.map((c, i) => (c && vp.kinds[i] !== "paper" ? c.id : null)).filter(Boolean))].map((id) => all.find((c) => c.id === id)).filter((c) => c && !soundChecked(c, lang));
      for (const c of need) errors.push(soundWhy(c, lang));
      videos.sound_needed = need.map((c) => ({ id: c.id, name: c.name })); }
    catch (e) { if (typeof brief.offer === "string" && brief.offer.trim() && locs) errors.push(scrubTokens(e.message)); }
  }
  return { errors, brief, spread, summary: { photos, generated: g, real: real.length, looks, locations: locs, ads: photos * looks * locs + cardCount(cards) * locs + nv * locs, cards, videos, max_calls: brief?.max_calls ?? g, scenes_for: audienceFor, format, mix } };
}

// ── Review and picks (sub-step 2) ────────────────────────────────────────────
// The owner's decisions live in the batch folder as review.json: { ads: {folder: keep|exclude},
// photos: {id: keep|exclude} }. selections.json — the file the Stories step and the copy builder read,
// in the gallery's exact format — is written from it on every change, so there is no Downloads step.
// An ad no one has decided on counts as kept, as the gallery's "all selected" did; an excluded photo
// takes every ad it appears in with it.

const outDirOf = (gym, id) => join(brandDir(gym), "outputs", id);
const fileUrl = (gym, abs) => {
  const base = join(brandDir(gym), "outputs");
  const rel = abs.startsWith(base + sep) ? abs.slice(base.length + 1).split(sep).join("/") : null;
  return rel ? `/files/brands/${gym}/outputs/${rel}` : null;
};

/** The photos a batch has so far: from batch.json once it is made, from progress.json while it is being made. */
function batchPhotos(gym, id) {
  const out = outDirOf(gym, id), batch = readJsonFile(join(out, "batch.json")), brief = readJsonFile(briefPath(gym, id)) || {};
  const plan = readJsonFile(join(out, "visuals.json"))?.visuals || [];
  const sceneOf = (pid) => plan.find((v) => v.id === pid);
  const realUrl = (src) => `/files/brands/${gym}/brand-assets/${src}`;
  if (batch) {
    return batch.photos.map((p) => ({
      id: p.id, kind: p.kind, scene_id: p.scene_id || null, scene: sceneOf(p.id)?.scene || null, primary: p.primary || null, allowed: p.allowed || [], notes: p.notes || [],
      url: p.kind === "real" ? realUrl(p.file) : fileUrl(gym, resolve(out, p.file)),
    }));
  }
  const prog = readJsonFile(join(out, "progress.json"));
  const gen = Object.entries(prog?.photos || {}).filter(([, x]) => x.state === "passed" && x.file)
    .map(([pid, x]) => ({ id: pid, kind: "generated", scene_id: x.scene_id || null, scene: x.scene || null, primary: x.own_layout_failed ? null : x.treatment || null, allowed: [], notes: x.notes || [], url: fileUrl(gym, resolve(out, x.file)) }));
  const real = (brief.real || []).map((src, i) => ({ id: `r${String(i + 1).padStart(2, "0")}`, kind: "real", scene_id: null, scene: null, primary: null, allowed: [], notes: [], url: realUrl(src) }));
  return [...gen, ...real];
}

/** The owner's decisions: review.json, or — for a batch picked in the gallery before — its selections.json. */
function readDecisions(gym, id) {
  const out = outDirOf(gym, id);
  const r = readJsonFile(join(out, "review.json"));
  if (r) return { ads: r.ads || {}, photos: r.photos || {} };
  const sel = readJsonFile(join(out, "selections.json"));
  if (!sel) return { ads: {}, photos: {} };
  const ads = {};
  for (const f of sel.excluded || []) ads[f] = "exclude";
  for (const f of Object.keys(sel)) if (f !== "excluded") ads[f] = "keep";
  return { ads, photos: {} };
}

/** Each ad's standing: its own decision, unless one of its photos is excluded. */
function standing(ad, d) {
  const byPhoto = (ad.photos || []).find((p) => d.photos[p] === "exclude");
  if (byPhoto) return { status: "exclude", by_photo: byPhoto };
  return { status: d.ads[ad.folder] || null, by_photo: null };
}

function reviewState(gym, id) {
  const out = outDirOf(gym, id), batch = readJsonFile(join(out, "batch.json"));
  const stories = readJsonFile(join(out, "stories.json"));
  const notes = readJsonFile(join(out, "gallery-notes.json")) || {};
  const storyOf = new Map((stories?.ads || []).filter((a) => existsSync(join(out, a.file))).map((a) => [a.folder, a]));
  // Why an ad has no Stories version, from the last run: its 9:16 failed to verify, or no 9:16 photo fits its look.
  const storyFail = new Map();
  for (const f of [...(stories?.failed || []), ...(stories?.left_out || [])]) for (const folder of f.folders || []) storyFail.set(folder, (f.failures || [f.reason]).filter(Boolean).join("; "));
  const d = readDecisions(gym, id);
  const ads = (batch?.ads || []).map((a) => {
    const s = storyOf.get(a.folder) || (a.story_file && existsSync(join(out, a.story_file)) ? { file: a.story_file } : null);
    return {
      folder: a.folder, number: Number(a.folder.split("-")[0]), candidate: a.candidate, location: a.location, ratio: a.ratio || batch.ratio || "1x1", format: a.format || null, treatment: a.treatment, style: a.style, palette: a.palette,
      ...(a.video_file && existsSync(join(out, a.video_file)) ? { video: fileUrl(gym, join(out, a.video_file)), video_seconds: a.video?.seconds ?? null, video_words: a.video?.words || [], video_script: a.video?.script_id || null, video_decide: a.video?.decide || [], video_summary: a.video?.summary || null, video_small: a.video?.small === true, video_kind: ["active", "paper", "real", "testimonial"].includes(a.video?.kind) ? a.video.kind : "presenter", video_title: a.video?.title || null, video_coach: a.video?.coach?.name || null, video_music: a.video?.music ? { id: a.video.music.id, title: a.video.music.title, artist: a.video.music.artist } : null, video_parts: (a.video?.parts || []).map((p) => ({ line: p.line, label: p.label, text: p.text, at: p.at, seconds: p.seconds, takes: (p.takes || []).length, ...(p.move ? { move: p.move } : {}), ...(p.per_area ? { per_area: true } : {}), ...(p.listen ? { listen: p.listen } : {}), ...(p.kept ? { kept: p.kept } : {}), ...(p.again ? { again: true } : {}), ...(p.flag ? { flag: p.flag } : {}) })), video_flags: (a.video?.flags || []).length } : {}),
      photos: a.photos, url: fileUrl(gym, join(out, a.file)), story: s ? fileUrl(gym, join(out, s.file)) : null, story_failure: s ? null : storyFail.get(a.folder) || a.story_failure || null, card: a.card || null, notes: notes[a.folder] || null, own: d.ads[a.folder] || null, ...standing(a, d),
    };
  });
  const photos = batchPhotos(gym, id).map((p) => ({ ...p, status: d.photos[p.id] || null, ads: ads.filter((a) => a.photos.includes(p.id)).length }));
  const count = (s) => ads.filter((a) => a.status === s).length;
  return {
    batch_id: id, made: !!batch, locations: [...new Set(ads.map((a) => a.location))], ads, photos,
    counts: { ads: ads.length, kept: count("keep"), excluded: count("exclude"), unreviewed: count(null), photos: photos.length, photos_excluded: photos.filter((p) => p.status === "exclude").length },
    saved: existsSync(join(out, "selections.json")),
    stories: stories ? { ads: stories.ads.length, image_calls: stories.image_calls, max_calls: stories.max_calls, left_out: (stories.failed?.length || 0) + (stories.left_out?.length || 0) } : null,
    // Videos that could not be cut at all (a line with no take: refused by Google, or the cap), said where the ads are picked.
    video_failures: (batch?.failed || []).filter((f) => f.video).map((f) => ({ candidate: f.candidate, location: f.location || null, why: [].concat(f.failures || []).join("; ") })),
    // What a fresh take costs, and what a run of this batch would film anyway (a line not on file yet), so Film this line again… says the whole of it.
    imported: readJsonFile(briefPath(gym, id))?.imported || null,   // videos added as they are: the page offers no run and no more photos
    video_cost: (() => { const brief = readJsonFile(briefPath(gym, id)) || {}; let pending = 0; try { pending = videoCount(brief.videos) ? videoPlan(brandDir(gym), brief)?.seconds || 0 : 0; } catch {} return { usd_per_second: USD_PER_SECOND, takes: brief.attempts ?? 2, pending }; })(),
  };
}
/**
 * The owner's word on one line of a video (2026-11-15), from Pick Ads. `keep`: a take that failed its check is used
 * anyway — recorded beside the script's clips, so every later run takes that file on his word — and the flag comes off
 * the ad. `retake`: every take on file for the line is set aside (kept on disk, never used), so the next run of the
 * batch films it fresh; nothing is filmed here. A line that says no area is one clip for every location's video, so
 * each of the batch's videos from that script is marked alike. Returns an error message, or null.
 */
function videoTake(gym, id, { ad: folder, line, action } = {}) {
  const out = outDirOf(gym, id), batch = readJsonFile(join(out, "batch.json"));
  const ad = (batch?.ads || []).find((a) => a.folder === folder && a.video?.script_id);
  if (!ad) return "this batch has no such video";
  const part = (ad.video.parts || []).find((p) => p.line === line);
  if (!part) return "this video has no such line (a video made before 15 Nov 2026 is run again first: it costs nothing)";
  if (!["keep", "retake"].includes(action)) return "keep this take, or film the line again";
  if (action === "keep" && !part.flag) return `${part.label} passed its check: there is nothing to keep on your word`;
  // A coach's clips are kept in the coach's own store for that script.
  const store = ad.video.coach?.id ? coachStore(brandDir(gym), ad.video.script_id, { key: String(ad.video.coach.id).replace(/^coach-/, "") }) : clipStore(brandDir(gym), ad.video.script_id), why = part.flag?.why || null;
  try { if (action === "keep") keepTake(store, part.clip, why); else setAside(store, part.takes?.length ? part.takes : [part.clip], part.flag ? why : "the owner asked for a fresh take"); }
  catch (e) { return e.message; }
  for (const a of batch.ads) {
    if (a.video?.script_id !== ad.video.script_id || (a.video?.coach?.id || null) !== (ad.video.coach?.id || null)) continue;
    const p = (a.video.parts || []).find((x) => x.line === line && x.clip === part.clip); if (!p) continue;
    if (action === "keep") { delete p.flag; p.kept = why; a.video.flags = (a.video.flags || []).filter((f) => f.line !== line); if (!a.video.flags.length) delete a.video.flags; a.video.notes = [...(a.video.notes || []), `${p.label} kept on your word (${why})`]; }
    else p.again = true;
  }
  writeWhole(join(out, "batch.json"), JSON.stringify(batch, null, 2) + "\n");
  return null;
}

/** A lead form's name as this gym knows it (2026-10-11): one made here, the profile's default, or one the import read — no call. */
function formNameFor(dir, profile, id) {
  if (!id) return null;
  const forms = readLeadForms(dir), made = (forms.created || []).find((f) => String(f.id) === String(id));
  if (made?.name) return made.name;
  if (forms.seen?.[String(id)]?.name) return forms.seen[String(id)].name;
  if (String(profile?.meta_assets?.lead_form_id || "") === String(id) && profile?.meta_assets?.labels?.form) return profile.meta_assets.labels.form;
  const read = (readJsonFile(join(dir, "onboarding", "meta", "forms.json"))?.forms || []).find((f) => String(f.id) === String(id));
  return read?.name || null;
}
/** The publish settings a screen may save: shapes only; the plan builder applies its own rules on the values. */
function settingsProblem(b) {
  if (!isPlainObject(b)) return "settings must be an object";
  for (const k of Object.keys(b)) if (!["campaign", "adsets", "words", "destination", "copy", "checked", "updated"].includes(k)) return `unknown setting "${k}"`;
  // The owner's two checks on an upload (2026-12-01): the first ad's id, and the signature of the ads whose WhatsApp number he set by hand.
  if (b.checked != null && (!isPlainObject(b.checked) || Object.keys(b.checked).some((k) => !["first_ad", "whatsapp"].includes(k)) || (b.checked.first_ad != null && !/^\d{5,25}$/.test(String(b.checked.first_ad))) || (b.checked.whatsapp != null && !/^[0-9a-f]{8,64}$/.test(String(b.checked.whatsapp))))) return "checked: the first ad's id, and the ads whose WhatsApp number was set";
  if (b.copy != null && (!isPlainObject(b.copy) || (b.copy.max_options != null && !(Number.isInteger(b.copy.max_options) && b.copy.max_options >= 1 && b.copy.max_options <= MAX_OPTIONS)))) return `copy: text options per ad is a whole number, 1 to ${MAX_OPTIONS}`;
  if (b.copy != null && b.copy.max_headlines != null && !(Number.isInteger(b.copy.max_headlines) && b.copy.max_headlines >= 1 && b.copy.max_headlines <= MAX_OPTIONS)) return `copy: headlines per ad is a whole number, 1 to ${MAX_OPTIONS}`;
  const str = (v, max) => v == null || (typeof v === "string" && v.length <= max && !/[\r\n]/.test(v));
  const numOr = (v) => v == null || (typeof v === "number" && Number.isFinite(v));
  const c = b.campaign || {};
  if (!isPlainObject(c) || !str(c.name, 160) || !numOr(c.daily) || !numOr(c.bid_cap) || (c.level != null && !["adset", "campaign"].includes(c.level)) || (c.bid_strategy != null && typeof c.bid_strategy !== "string")) return "campaign settings: a one-line name, a level of adset or campaign, numbers for the budget";
  if (b.adsets != null && !isPlainObject(b.adsets)) return "adsets must map callouts to settings";
  for (const [k, v] of Object.entries(b.adsets || {})) {
    if (!isPlainObject(v) || !numOr(v.pin) || !numOr(v.radius_km) || !numOr(v.age_min) || !numOr(v.age_max) || !numOr(v.daily) || !str(v.gender, 8) || !str(v.preset, 40) || !str(v.name, 400)) return `ad set ${k}: numbers for pin, radius, ages and budget; a gender and a preset id; a one-line name up to 400 characters`;
  }
  const w = b.words || {};
  if (!isPlainObject(w) || (w.message != null && (typeof w.message !== "string" || w.message.length > 2000)) || !str(w.headline, 255) || !str(w.description, 255) || !str(w.cta, 20)) return "words: primary text up to 2000 characters, a one-line headline and description, a call-to-action type";
  if (/[\u2013\u2014]/.test(`${w.message || ""}${w.headline || ""}${w.description || ""}`)) return "words: no em or en dashes (they break the Ads Uploader import); use a plain hyphen";
  const d = b.destination || {};
  if (!isPlainObject(d) || (d.lead_form_id != null && !/^\d{5,20}$/.test(String(d.lead_form_id))) || (d.instagram_user_id != null && d.instagram_user_id !== "" && !/^\d{5,20}$/.test(String(d.instagram_user_id))) || (d.form_confirmed != null && !/^\d{5,20}$/.test(String(d.form_confirmed)))) return "destination: the lead form and Instagram account are ids";
  return null;
}
/** A batch's publish settings as they are on disk now: what the page loaded must be this to save over it. */
const settingsVersion = (p) => { try { return createHash("sha256").update(readFileSync(p)).digest("hex").slice(0, 16); } catch { return "none"; } };
const SETTINGS_STALE = "these settings were changed somewhere else since this page loaded (another tab, or a change from the results): the page now shows them as they are; make your change again";
const DECISIONS = new Set(["keep", "exclude", null]);
/** Replace a file whole: another process (the Stories step) reading it never sees half of one. */
const writeWhole = (p, text) => { writeFileSync(p + ".tmp", text); renameSync(p + ".tmp", p); };
/** Merge a change into review.json and write selections.json from it. Returns an error message, or null. */
function savePicks(gym, id, change) {
  const out = outDirOf(gym, id), batch = readJsonFile(join(out, "batch.json"));
  const folders = new Set((batch?.ads || []).map((a) => a.folder)), photoIds = new Set(batchPhotos(gym, id).map((p) => p.id));
  const { ads = {}, photos = {} } = change || {};
  if (typeof ads !== "object" || typeof photos !== "object" || Array.isArray(ads) || Array.isArray(photos)) return "ads and photos must map names to keep, exclude or null";
  for (const [f, v] of Object.entries(ads)) { if (!folders.has(f)) return `this batch has no ad ${f}`; if (!DECISIONS.has(v)) return `${f}: a decision is keep, exclude or null`; }
  for (const [f, v] of Object.entries(ads)) { const fl = v === "keep" ? batch.ads.find((a) => a.folder === f)?.video?.flags || [] : []; if (fl.length) return `${f}: ${fl[0].label} did not pass its check (${fl[0].why}). Decide it first — film the line again, use the take anyway, or edit the line — or exclude the video`; }
  for (const [p, v] of Object.entries(photos)) { if (!photoIds.has(p)) return `this batch has no photo ${p}`; if (!DECISIONS.has(v)) return `${p}: a decision is keep, exclude or null`; }
  const d = readDecisions(gym, id);
  for (const [f, v] of Object.entries(ads)) { if (v === null) delete d.ads[f]; else d.ads[f] = v; }
  for (const [p, v] of Object.entries(photos)) { if (v === null) delete d.photos[p]; else d.photos[p] = v; }
  // Decisions about ads a re-render has since renamed are dropped: they no longer name anything.
  for (const f of Object.keys(d.ads)) if (batch && !folders.has(f)) delete d.ads[f];
  writeWhole(join(out, "review.json"), JSON.stringify({ ads: d.ads, photos: d.photos, updated: new Date().toISOString() }, null, 2) + "\n");
  if (batch) {
    const stories = new Map((readJsonFile(join(out, "stories.json"))?.ads || []).filter((a) => existsSync(join(out, a.file))).map((a) => [a.folder, a.file]));
    const excluded = batch.ads.filter((a) => standing(a, d).status === "exclude").map((a) => a.folder).sort();
    const sel = { excluded };
    for (const a of batch.ads) if (!excluded.includes(a.folder)) sel[a.folder] = a.video_file ? { "9x16": a.video_file } : { [a.ratio || batch.ratio || "1x1"]: a.file, ...(stories.has(a.folder) ? { "9x16": stories.get(a.folder) } : a.story_file && existsSync(join(out, a.story_file)) ? { "9x16": a.story_file } : {}) };
    writeWhole(join(out, "selections.json"), JSON.stringify(sel, null, 2) + "\n");
  }
  return null;
}

const WORD_FIELDS = ["offer", "locations", "audience", "free"];
const sameExceptWords = (a, b) => JSON.stringify(Object.fromEntries(Object.entries(a).filter(([k]) => !WORD_FIELDS.includes(k)).sort()))
  === JSON.stringify(Object.fromEntries(Object.entries(b).filter(([k]) => !WORD_FIELDS.includes(k)).sort()));

// Live preview: four sample looks with the typed words, over the client's clean photos, on one warm
// Chrome. Renders are queued one at a time; the page ignores answers to superseded requests.
const PREVIEW_LOOKS = [
  { id: "t1", label: "Bottom stack", treatment: "t1-bottom-stack", style: "s1-heavy-sans", palette: "white-on-dark", photos: [0] },
  { id: "t3", label: "Right column", treatment: "t3-right-column", style: "s6-serif-display", palette: "cyan-white", photos: [1] },
  { id: "t5", label: "Offer band", treatment: "t5-offer-band", style: "s2-heavy-outlined", palette: "blue-white", photos: [0] },
  { id: "t8", label: "Panels + band", treatment: "t8-panels-band", style: "s8-script-accent", palette: "white-on-dark", photos: [0, 1], noAudienceStyle: "s4-wide-tracked" },
];
/** The formula family's preview: its three layouts, one style and pairing each. */
const PREVIEW_FAMILIES = ["reference", "formula"];
const FORMULA_PREVIEW = [
  // The layouts a new batch uses since 2026-11-24: the offer under the photo or beside the model, never on the model.
  { id: "f1", label: "Offer under the photo, left", treatment: "f4-strip-left", style: "fs1-heavy-italic", palette: "f-cream", photos: [0] },
  { id: "f2", label: "Offer under the photo, centred", treatment: "f5-strip-centre", style: "fs2-condensed", palette: "f-white-pink", photos: [1] },
  { id: "f3", label: "Offer beside the model", treatment: "f6-offer-right", style: "fs3-tall-sans", palette: "f-navy-red", photos: [0] },
];
let browserP = null, queue = Promise.resolve();
const previews = new Map();
async function renderPreview(gym, { offer, location, audience, photos, look = null, ratio = null }) {
  browserP ||= launchBrowser();
  const browser = await browserP;
  const files = photos.map((p) => join(brandDir(gym), "brand-assets", p));
  const looks = [];
  // A gym whose ads use its brand colours sees them in the preview: the offer-band look takes the brand palette.
  const profile = readJsonFile(join(brandDir(gym), "gym-profile.json"));
  // The look family and the feed shape: the Generate Creatives screen's own choice, else the gym's (Ad defaults).
  const family = PREVIEW_FAMILIES.includes(look) ? look : (profile?.creative_defaults?.look || "reference");
  const shape = FEED_RATIOS.includes(ratio) ? ratio : FEED_RATIOS[0];
  let catalogue = null;
  try { catalogue = catalogueFor(profile, null, { look: family }); } catch {}
  const brand = family === "reference" && catalogue?.palettes.palettes.brand ? "brand" : null;
  for (const L of family === "formula" ? FORMULA_PREVIEW : PREVIEW_LOOKS) {
    const ims = L.photos.map((i) => files[Math.min(i, files.length - 1)]);
    const style = !audience && L.noAudienceStyle ? L.noAudienceStyle : L.style;
    const palette = brand && L.id === "t5" ? brand : L.palette;
    const r = await renderComposite(browser, { images: ims, location, audience: audience || null, offer, treatment: L.treatment, style, palette, ratio: shape, ...(catalogue ? { catalogue } : {}) });
    let url = null;
    if (r.png) {
      const id = randomBytes(9).toString("hex");
      previews.set(id, r.png);
      while (previews.size > 32) previews.delete(previews.keys().next().value);
      url = `/api/preview-img/${id}.png`;
    }
    looks.push({ id: L.id, label: L.label, treatment: L.treatment, style, palette, ok: r.ok, failures: r.failures || [], url, words: r.report?.blocks ? Object.fromEntries(r.report.blocks.map((b) => [b.block, b.text])) : null });
  }
  return looks;
}

// ── Run streaming ────────────────────────────────────────────────────────────
const runs = new Map(); // id -> { lines:[], done:bool, code:null, clients:Set, gym, batch }
/** The run working on a batch right now, if any. */
function activeRun(gym, batch) {
  for (const r of runs.values()) if (!r.done && r.gym === gym && (r.batch === batch || (r.also || []).includes(batch))) return { id: r.id, kind: r.kind, label: r.label };
  return null;
}

// ── Pins and the Singapore identity, filled in for the owner ─────────────────
/** A Singapore postal code's point, from OneMap: { lat, lng, address } or null. */
async function geocodePostal(postal) {
  const r = await fetch(`${ONEMAP_URL}/api/common/elastic/search?${new URLSearchParams({ searchVal: postal, returnGeom: "Y", getAddrDetails: "Y", pageNum: "1" })}`, { headers: { accept: "application/json" } });
  const hit = ((await r.json())?.results || []).find((x) => String(x.POSTAL) === String(postal) && Number.isFinite(Number(x.LATITUDE)) && Number.isFinite(Number(x.LONGITUDE)));
  return hit ? { lat: Number(hit.LATITUDE), lng: Number(hit.LONGITUDE), address: String(hit.ADDRESS || "") } : null;
}
/**
 * Every pin saved with a postal code and no place gets its point: the gym's own location at that postal code,
 * else OneMap's. BFIT's pin was saved with its postal code alone (Find was never pressed) and its first publish
 * was refused for "no usable pin" (2026-10-04). Changes `profile`; returns what was placed and what could not be.
 */
async function fillPinPoints(profile, { geocode = geocodePostal } = {}) {
  const placed = [], warnings = [], cr = countryRules(profileCountry(profile));
  for (const [i, pin] of (profile?.targeting_defaults?.geo?.radius_pins || []).entries()) {
    if (!pin || typeof pin !== "object" || pinUsable(pin)) continue;
    const name = pin.label || `pin ${i + 1}`;
    if (!pin.postal_code || !postalOk(profileCountry(profile), pin.postal_code)) { warnings.push(`${name} has no place yet: give it a postal code, or pick a Meta place`); continue; }
    const own = withPoint(profile, pin);
    if (pinUsable(own)) { pin.lat = own.lat; pin.lng = own.lng; placed.push(`${name}: placed at the gym's location for ${pin.postal_code}`); continue; }
    // Only Singapore has a free map here (OneMap); elsewhere the point comes from the gym's location or a Meta place.
    if (cr.geocoder !== "onemap") { warnings.push(`${name}: no map places a ${cr.name || "foreign"} postal code; give the gym's location its point (From the ad account fills it from the Facebook Page), or pick a Meta place`); continue; }
    try {
      const g = await geocode(String(pin.postal_code));
      if (g) { pin.lat = g.lat; pin.lng = g.lng; placed.push(`${name}: placed at ${g.address || pin.postal_code}`); }
      else warnings.push(`${name}: postal code ${pin.postal_code} was not found on the map, so it cannot be targeted yet. Check the code, or press Find`);
    } catch (e) { warnings.push(`${name}: the map could not be reached to place postal code ${pin.postal_code} (${e.message}). Save again, or press Find`); }
  }
  return { placed, warnings };
}
// The identity lookup is one Meta call; an account with none or several is not asked again for a minute.
const identityMemo = new Map();
/** A gym whose targeting presets were never imported (2026-10-07): the Publish Ads screen's Detailed targeting list
 *  showed nothing but Broad for F45 Xinyi while its account had run 31 distinct targetings. Imported once from the
 *  account when the Publish Ads screen opens (a few read-only calls); a failure is not tried again for a minute. */
const importMemo = new Map();
async function presetsAutoImport(gym) {
  const dir = brandDir(gym), profile = readJsonFile(join(dir, "gym-profile.json")) || {};
  if (readPresets(dir).imported || !profile.meta_assets?.ad_account_id) return null;
  const cfg = metaConfig({ gym });
  if (!cfg.token) return null;
  const memo = importMemo.get(gym);
  if (memo && Date.now() - memo.at < 60000) return memo.value;
  let value;
  try { const r = await importPresets({ client: graphClient({ config: cfg }), accountId: profile.meta_assets.ad_account_id, gymDir: dir }); value = { imported: true, added: r.added, adsets: r.adsets }; importMemo.delete(gym); return value; }
  catch (e) { value = { imported: false, reason: `the account's targeting could not be imported: ${scrubTokens(e.message)}` }; }
  importMemo.set(gym, { at: Date.now(), value });
  return value;
}
/** A callout with no pin, filled from the ad account's most-used pin (GET only; the owner's rule, 2026-10-07). */
const pinMemo = new Map();
async function pinFillFor(gym, callouts) {
  const pf = join(brandDir(gym), "gym-profile.json"), profile = readJsonFile(pf) || {};
  if (!callouts.length || callouts.every((c) => pinUsable(pinFor(profile, c).pin))) return null;
  const reading = readJsonFile(join(brandDir(gym), "onboarding", "meta", "reading.json"));
  const cfg = metaConfig({ gym });
  if (!reading?.pins && !cfg.token) return { filled: [], reason: "the Meta link is not set up yet (Meta link page)" };
  const key = `${gym}|${callouts.join("|")}`, memo = pinMemo.get(key);
  if (memo && Date.now() - memo.at < 60000) return memo.value;
  let value;
  try {
    const r = await findPin(profile, cfg.token ? graphClient({ config: cfg }) : null, { callouts, reading });
    if (r.filled.length) {
      const problems = validateProfile(profile).errors || [];
      if (problems.length) value = { filled: [], reason: `the pin from the account does not fit the profile: ${problems.join("; ")}` };
      else { writeWhole(pf, JSON.stringify(profile, null, 2) + "\n"); pinMemo.delete(key); return { filled: r.filled }; }
    } else value = { filled: [], reason: r.reason || null };
  } catch (e) { value = { filled: [], reason: `the ad account's pins could not be read: ${scrubTokens(e.message)}` }; }
  pinMemo.set(key, { at: Date.now(), value });
  return value;
}
/** The country's verified advertiser identity (Singapore, Taiwan — REGULATED), read from the account's own ad sets when the profile has none (GET only). */
async function singaporeIdentityFor(gym) {
  const pf = join(brandDir(gym), "gym-profile.json"), profile = readJsonFile(pf) || {};
  const m = profile.meta_assets || {}, reg = regulatedFor(profile);
  if (!reg || hasIdentity(profile, reg)) return null;
  const cfg = metaConfig({ gym });
  if (!cfg.token) return { choices: [], reason: "the Meta link is not set up yet (Meta link page)" };
  const key = `${gym}|${m.ad_account_id || ""}`, memo = identityMemo.get(key);
  if (memo && Date.now() - memo.at < 60000) return memo.value;
  let value;
  try {
    const r = await findIdentity(profile, graphClient({ config: cfg }));
    if (r.set) { writeWhole(pf, JSON.stringify(profile, null, 2) + "\n"); identityMemo.delete(key); return { set: r.set, choices: r.choices, country: reg.name }; }
    value = { choices: r.choices, reason: r.reason, country: reg.name };
  } catch (e) { value = { choices: [], reason: `the ad account's ad sets could not be read: ${scrubTokens(e.message)}` }; }
  identityMemo.set(key, { at: Date.now(), value });
  return value;
}

// ── Stopping a run ───────────────────────────────────────────────────────────
// Every run is started as the leader of its own process group, so Stop ends the run and everything it started
// (its headless Chrome and that browser's helpers) with one signal; a run that ignores it is killed after 4 s.
// Creating on Meta is never stopped part-way: an object made between a call and its record would be made twice.
const UNSTOPPABLE = new Set(["batch-publish", "batch-form-swap"]);
/** The room in each ad set for what a create would add (from the files alone: no Meta call); null before a batch is on Meta. */
/** What changing the campaign's form comes to for the ads already on Facebook (meta-publish formSwapPreview), from the
 *  files alone: null when the campaign is not on Facebook. The ads' numbers, when a pull is on file, pick the ad to try first. */
function formSwapFor(dir, profile, plan, out) {
  const record = readJsonFile(join(out, "publish.json"));
  if (!record?.campaign?.id || !plan?.ready) return null;
  const res = readJsonFile(join(out, "results.json")), stats = res?.ads ? Object.fromEntries(Object.entries(res.ads).map(([id, a]) => [id, { leads: a.all_time?.leads ?? 0, spend: a.all_time?.spend ?? 0 }])) : null;
  const pre = formSwapPreview(plan, record, { stats }), first = pre.swap.find((x) => x.folder === pre.first) || null, last = (record.form_swaps || []).at(-1) || null;
  return { ads: pre.swap.length, same: pre.same.length, other: pre.other.length, to: { id: pre.to, name: formNameFor(dir, profile, pre.to) }, from: pre.from.map((id) => ({ id, name: formNameFor(dir, profile, id) })),
    first: first ? { folder: first.folder, name: first.name, leads: first.leads, spend: first.spend, video: first.video } : null, numbers: !!stats, pulled: res?.pulled || null,
    last: last ? { swapped: last.swapped, of: last.of, finished: last.finished || null, error: last.error ? { what: last.error.what, message: last.error.message } : null } : null,
    changed: Object.values(record.ads || {}).filter((a) => (a.swaps || []).length).length };
}
/**
 * What a wording rule would touch, said before the owner makes it one (2026-11-28): the kept video scripts and sheet
 * scripts that say the old phrase (each would then read "needs an edit"), and — for an edit made in a batch — the other
 * copies and headlines of that batch that still say it (nothing is changed by itself).
 */
function ruleTouches(gym, avoid, { out = null, except = null } = {}) {
  // The phrase as whole words (a Chinese phrase anywhere): "plan" is not in "planning".
  const k = String(avoid || "").toLowerCase().trim(), han = /[\u3400-\u9fff]/.test(k), re = k && !han ? new RegExp(`(^|[^a-z0-9'])${k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9']|$)`) : null;
  const says = (t) => !!k && (han ? String(t ?? "").toLowerCase().includes(k) : re.test(String(t ?? "").toLowerCase()));
  const v = readJsonFile(join(brandDir(gym), "video-scripts.json")) || {};
  const scripts = (v.scripts || []).filter((x) => x.status === "kept" && (x.lines || []).some(says)).length, sheets = (v.sheets || []).filter((x) => x.status === "kept" && (x.sheets || []).some(says)).length;
  const here = out ? ((readJsonFile(join(out, "copy.json")) || {}).drafts || []).filter((d) => d.id !== except && d.status !== "exclude" && (says(d.message) || says(d.headline) || says(d.description))).slice(0, 12).map((d) => ({ id: d.id, kind: d.kind || "copy", status: d.status, own: !!d.for })) : [];
  return { scripts, sheets, here };
}
function roomFor(plan, out, first = null) {
  const rec = readJsonFile(join(out, "publish.json"));
  if (!rec?.campaign?.id) return null;
  try {
    const r = remakePreview(plan, rec, out, { first }), seen = readJsonFile(join(out, "results.json"))?.ads || null;
    // Whether an ad taken out is paused, as far as the last pull of results knows (the run itself asks Meta again).
    const removed = r.removed.map((a) => { const s = seen?.[a.ad_id]?.status; return { ...a, paused: s ? String(s).toUpperCase() === "PAUSED" : null }; });
    return { max: ADSET_MAX_ADS, same: r.same, fresh: r.fresh.length, remade: r.remade, by_adset: r.by_adset, archive: r.archive, short: r.short, removed, archive_removed: r.archive_removed, short_after: r.short_after };
  } catch { return null; }
}
const TERMINAL_STAGES = new Set(["done", "failed", "stopped"]);
function killGroup(pid, signal) {
  try { process.kill(-pid, signal); return true; } catch {}
  try { process.kill(pid, signal); return true; } catch { return false; }
}
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** A batch's progress file says it was stopped (the run is gone, so nothing else writes it now). */
function markStopped(gym, batch) {
  const path = join(outDirOf(gym, batch), "progress.json"), prog = readJsonFile(path);
  if (!prog || TERMINAL_STAGES.has(prog.stage)) return;
  writeWhole(path, JSON.stringify({ ...prog, stopped_at: prog.stage, stage: "stopped", updated: new Date().toISOString() }, null, 2) + "\n");
}
function stopRun(run) {
  if (!run || run.done) throw fail(409, "that run has already ended");
  if (UNSTOPPABLE.has(run.kind)) throw fail(409, "creating on Facebook is not stopped part-way: it finishes the object it is making, and everything it makes is paused");
  if (run.stopping) return { ok: true, stopping: true };
  run.stopping = true;
  run.push("■ stopping…", "meta");
  const pid = run.child?.pid;
  if (!pid || !killGroup(pid, "SIGTERM")) throw fail(500, "the run's process could not be reached");
  setTimeout(() => { if (!run.done) killGroup(pid, "SIGKILL"); }, 4000).unref();
  return { ok: true, stopping: true };
}
/** A batch run this panel did not start (it was restarted since) but that is still going: its process id from
 *  progress.json, only when that process really is the batch script working on this batch's brief. */
function orphanBatch(gym, batch) {
  const prog = readJsonFile(join(outDirOf(gym, batch), "progress.json"));
  if (!prog || TERMINAL_STAGES.has(prog.stage) || !Number.isInteger(prog.pid) || prog.pid <= 1 || prog.pid === process.pid || !pidAlive(prog.pid)) return null;
  let cmd = "";
  try { cmd = execFileSync("ps", ["-o", "command=", "-p", String(prog.pid)], { encoding: "utf-8" }); } catch { return null; }
  return cmd.includes("plan-offer-batch.mjs") && cmd.includes(briefPath(gym, batch)) ? prog.pid : null;
}
async function stopBatch(gym, batch) {
  const mine = [...runs.values()].find((r) => !r.done && r.gym === gym && r.batch === batch);
  if (mine) return stopRun(mine);
  const pid = orphanBatch(gym, batch);
  if (!pid) throw fail(409, "nothing is running for this batch");
  killGroup(pid, "SIGTERM");
  for (let i = 0; i < 40 && pidAlive(pid); i++) { if (i === 30) killGroup(pid, "SIGKILL"); await new Promise((r) => setTimeout(r, 100)); }
  if (pidAlive(pid)) throw fail(500, "the run did not stop");
  markStopped(gym, batch);
  return { ok: true, stopped: true };
}

function startRun(kind, params, hooks = {}) {
  const spec = RUNNABLE[kind];
  if (!spec) throw new Error(`unknown command "${kind}"`);
  const args = spec.argv(params);
  const id = `${kind}-${Date.now().toString(36)}`;
  const run = { id, kind, label: spec.label, lines: [], done: false, code: null, clients: new Set(), gym: params.gym || null, batch: params.batch || null, shoot: params.shoot || null, also: Array.isArray(params.also) ? params.also : null };
  runs.set(id, run);

  const push = (text, stream) => {
    for (const line of text.toString().split(/\r?\n/)) {
      if (!line) continue;
      const entry = { stream, line };
      run.lines.push(entry);
      for (const res of run.clients) res.write(`data: ${JSON.stringify(entry)}\n\n`);
    }
  };

  push(`$ node ${args.map((a) => a.replace(REPO_ROOT + sep, "")).join(" ")}`, "meta");
  // spawn with an argv array and no shell — nothing from the browser reaches a shell.
  const child = spawn(process.execPath, args, { cwd: REPO_ROOT, env: process.env, detached: true }); // its own process group: see stopRun
  run.child = child; run.push = push;
  child.stdout.on("data", (d) => push(d, "out"));
  child.stderr.on("data", (d) => push(d, "err"));
  child.on("error", (e) => push(`spawn failed: ${e.message}`, "err"));
  child.on("close", (code) => {
    if (code === 0 && ["batch", "batch-rerender", "batch-stories", "batch-stories-rerender"].includes(kind) && run.gym && run.batch) {
      const out = outDirOf(run.gym, run.batch);
      try { if (existsSync(join(out, "review.json")) || existsSync(join(out, "selections.json"))) savePicks(run.gym, run.batch, {}); } catch (e) { push(`picks not refreshed: ${e.message}`, "err"); }
    }
    // A run from inside a merged batch worked in the batches its ads came from: every picks file it touched is written again, finished or stopped.
    if (["merged-stories", "merged-words"].includes(kind) && run.gym && run.batch) for (const b of [run.batch, ...(run.also || [])]) { try { const o = outDirOf(run.gym, b); if (existsSync(join(o, "batch.json")) && (existsSync(join(o, "review.json")) || existsSync(join(o, "selections.json")))) savePicks(run.gym, b, {}); } catch (e) { push(`picks of ${b} not refreshed: ${e.message}`, "err"); } }
    const stopped = !!run.stopping && code !== 0;
    if (stopped && run.gym && run.batch && ["batch", "batch-rerender"].includes(kind)) { try { markStopped(run.gym, run.batch); } catch (e) { push(`the batch was not marked stopped: ${e.message}`, "err"); } }
    run.done = true;
    run.code = code;
    run.stopped = stopped;
    push(code === 0 ? "✓ finished" : stopped ? "■ stopped by you" : `✗ exited with code ${code}`, "meta");
    try { hooks.onDone?.(run); } catch (e) { push(`after the run: ${e.message}`, "err"); }
    for (const res of run.clients) { res.write(`event: done\ndata: ${JSON.stringify({ code, stopped })}\n\n`); res.end(); }
    run.clients.clear();
  });
  return run;
}

// ── Static files ─────────────────────────────────────────────────────────────
const MIME = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript",
  ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".svg": "image/svg+xml", ".mp4": "video/mp4" };

/**
 * The only files /files/ will serve: generated outputs (galleries and their images), brand images,
 * and swipe reviews. Everything else — .env, source, profiles, briefs — is refused. Returns the
 * absolute path, or null.
 */
/**
 * A shoot as the page shows it: its words, its files as they are on disk now, and the cutting sheet built fresh from the readings and the owner's choices.
 * `effects`: the shoot's effects plan (footage-effects.mjs: who wrote it, whether the shoot changed since, each graphic and cutaway with its switch), null when it has none;
 * `effects_plans`: whether pressing Cut with effects… would have the agent plan them first (one text call) — no plan yet, or the agent's plan is for other words or footage.
 */
function footageView(gym, id) {
  const dir = brandDir(gym), shoot = syncFootage(dir, readFootageShoot(dir, id)), sheet = buildSheet(shoot);
  let effects = null, effectsError = null; try { effects = effectsView(dir, id, { shoot, sheet }); } catch (e) { effectsError = e.message; }
  return { effects, effects_error: effectsError, effects_plans: !effects || (effects.by === "agent" && effects.stale), id: shoot.id, title: shoot.title, created: shoot.created, script: shoot.script, folder: shoot.folder, missing_folder: !!shoot.missing_folder, sheet, frames: `/files/brands/${gym}/footage/${shoot.id}/frames/`,
    cuts: listCuts(dir, shoot.id).map((c) => ({ ...c, url: `/files/brands/${gym}/footage/${shoot.id}/cuts/${c.name}.mp4`, poster: `/files/brands/${gym}/footage/${shoot.id}/cuts/${c.name}.jpg` })), tighten: shoot.choices?.tighten !== false, whisper: hasWhisper(),
    cutting: [...runs.values()].find((r) => !r.done && (r.kind === "footage-cut" || r.kind === "footage-effects") && r.gym === gym && r.shoot === id)?.id || null,
    usd: Math.round(sheet.unread * FOOTAGE_USD_PER_FILE * 100) / 100, reading: [...runs.values()].find((r) => !r.done && r.kind === "footage-read" && r.gym === gym && r.shoot === id)?.id || null };
}
function allowedFile(rel) {
  const parts = rel.split("/").filter(Boolean);
  if (parts.some((p) => p === ".." || p === "." || p.startsWith("."))) return null;
  const ext = extname(rel).toLowerCase();
  let base = null;
  if (parts[0] === "brands" && okSlug(parts[1]) && parts[2] === "outputs" && (ext === ".html" || ext === ".mp4" || IMAGE_EXT.has(ext))) base = join(BRANDS, parts[1], "outputs"); // .mp4: a batch's video ads (2026-11-12)
  else if (parts[0] === "brands" && okSlug(parts[1]) && parts[2] === "brand-assets" && (IMAGE_EXT.has(ext) || (ext === ".svg" && parts[3] === "logo")) && parts[3] !== "_trash") base = join(BRANDS, parts[1], "brand-assets");
  else if (parts[0] === "brands" && okSlug(parts[1]) && parts[2] === "brand-assets" && parts[3] === "video-samples" && parts[4] === "sound-check" && parts.length === 6 && /^[\w-]+\.mp4$/.test(parts[5])) base = join(BRANDS, parts[1], "brand-assets"); // a coach's sound-check clips (2026-11-22): the test lines filmed for the owner's ear, never a raw sample
  else if (parts[0] === "brands" && okSlug(parts[1]) && parts[2] === REFERENCES_DIR && parts.length === 4 && REFERENCE_NAME.test(parts[3])) base = join(BRANDS, parts[1], REFERENCES_DIR);
  else if (parts[0] === "brands" && okSlug(parts[1]) && parts[2] === "onboarding" && ["website", "instagram"].includes(parts[3]) && (IMAGE_EXT.has(ext) || (ext === ".svg" && parts[3] === "website" && parts[4] === "logos"))) base = join(BRANDS, parts[1], "onboarding", parts[3]);
  else if (parts[0] === "brands" && okSlug(parts[1]) && parts[2] === "footage" && parts.length === 6 && ((parts[4] === "frames" && IMAGE_EXT.has(ext)) || (parts[4] === "cuts" && /^cut-\d+\.(mp4|jpg)$/.test(parts[5])))) base = join(BRANDS, parts[1], "footage"); // a shoot's frame sheets and its finished cuts (never the raw footage)
  else if (parts[0] === "brands" && okSlug(parts[1]) && parts[2] === HELD_DIR && parts.length === 4 && /^u-[0-9a-f]{10}\.jpg$/.test(parts[3])) base = join(BRANDS, parts[1], HELD_DIR); // a waiting video's poster frame (2026-11-24); the video itself is not served until it is an ad
  else if (parts[0] === "brands" && okSlug(parts[1]) && parts[2] === IGV_DIR && parts.length === 5 && ((["thumbs", "frames"].includes(parts[3]) && IMAGE_EXT.has(ext)) || (["files", "cuts"].includes(parts[3]) && /^ig-[\w-]+\.mp4$/.test(parts[4])))) base = join(BRANDS, parts[1], IGV_DIR); // the gym's own Instagram videos (2026-12-18): what it already posted publicly
  else if (parts[0] === "swipe" && parts.length >= 3 && (ext === ".html" || IMAGE_EXT.has(ext))) base = SWIPE;
  if (!base) return null;
  const abs = parts[0] === "brands" ? join(base, ...parts.slice(parts[2] === "onboarding" ? 4 : 3)) : join(SWIPE, ...parts.slice(1));
  if (!existsSync(abs) || statSync(abs).isDirectory()) return null;
  // Symlinks may not lead out of the allowed folder.
  const real = realpathSync(abs), realBase = realpathSync(base);
  return real.startsWith(realBase + sep) ? real : null;
}

function sendFile(res, abs, req = null) {
  const ext = extname(abs).toLowerCase();
  // A video is sent in the parts the player asks for (Range), so it can seek and Safari will play it at all.
  if (ext === ".mp4") {
    const size = statSync(abs).size, m = /^bytes=(\d*)-(\d*)$/.exec(req?.headers?.range || "");
    if (m && (m[1] || m[2])) {
      const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2])), end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
      if (!(start <= end && start < size)) { res.writeHead(416, { "content-range": `bytes */${size}` }); return res.end(); }
      const fd = openSync(abs, "r"), buf = Buffer.alloc(end - start + 1); readSync(fd, buf, 0, buf.length, start); closeSync(fd);
      res.writeHead(206, { "content-type": "video/mp4", "content-range": `bytes ${start}-${end}/${size}`, "accept-ranges": "bytes", "content-length": buf.length, "cache-control": "no-store" }); return res.end(buf);
    }
    res.writeHead(200, { "content-type": "video/mp4", "accept-ranges": "bytes", "content-length": size, "cache-control": "no-store" }); return res.end(readFileSync(abs));
  }
  // An SVG logo is a picture here, never a page: no scripts, no fetches, even if one slipped through.
  res.writeHead(200, { "content-type": MIME[ext] || "application/octet-stream", "cache-control": "no-store", ...(ext === ".svg" ? { "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'", "x-content-type-options": "nosniff" } : {}) });
  res.end(readFileSync(abs));
}

// ── The first ad, read back while it waits for the owner's tick (2026-12-01) ──
// The owner fixed BFIT's test ad in Ads Manager (another form, made by hand with the right WhatsApp number) and could
// not see how to point the other 49 ads at it: the tick that takes the form from the ad said so only in small print.
// Now the Publish screen READS the first ad (one read-only call each time it opens) while it is not ticked, and says
// what it carries: another creative than the app made, another form than the campaign's. Taking that form for the rest
// is still the owner's click (the tick). One case needs no click: he has already CHOSEN here the form the ad carries on
// Facebook — then the record simply follows the ad (nothing is written to Meta, nothing is decided), so the create
// neither makes that ad again nor offers to "change the form" on it.
async function firstAdLive(gym, dir, out, plan, profile, settings) {
  const recPath = join(out, "publish.json"), rec = readJsonFile(recPath), first = firstAdOf(rec);
  if (!first || rec?.done || settings?.checked?.first_ad === first.ad_id || (plan.ads || []).length < 2) return null;
  let live;
  {
    try {
      const cfg = metaConfig({ gym }); if (!cfg.token) return null;
      const client = graphClient({ config: cfg }), ad = await client.get(first.ad_id, { fields: "id,creative{id,asset_feed_spec{call_to_actions},object_story_spec}" });
      live = { creative_id: ad.creative?.id ? String(ad.creative.id) : null, form_id: JSON.stringify(ad.creative || {}).match(/"lead_gen_form_id":"(\d+)"/)?.[1] || null, name: null };
      // A form the app has not seen by name yet (made in Ads Manager a minute ago): its name, best effort, through the Page's own token.
      if (live.form_id && !formNameFor(dir, profile, live.form_id)) {
        try { const token = await client.pageToken(profile.meta_assets?.page_id), fm = await client.get(live.form_id, { fields: "id,name,status,thank_you_page{button_type}" }, { token }), data = readLeadForms(dir);
          (data.seen ||= {})[live.form_id] = { ...(data.seen[live.form_id] || {}), name: fm.name || null, status: fm.status || null, button: fm.thank_you_page?.button_type || null, number: data.seen[live.form_id]?.number ?? null }; writeLeadForms(dir, data); } catch { /* the name stays unknown */ }
      }
    } catch (e) { live = { error: scrubTokens(String(e.message || e)).slice(0, 200) }; }
  }
  if (live.error) return { error: live.error };
  const planForm = plan.lead_form_id ? String(plan.lead_form_id) : null, changed = !!live.creative_id && live.creative_id !== String(first.creative_id || "");
  let adopted = false;
  if (changed && live.form_id && live.form_id === planForm && String(rec.ads?.[first.folder]?.facts?.form_id || "") !== planForm) {
    const r = adoptHandFix(rec, first.folder, { creative_id: live.creative_id, form_id: live.form_id }, (plan.ads || []).find((a) => a.folder === first.folder) || null);
    if (r.changed) { writeWhole(recPath, JSON.stringify(rec, null, 2)); adopted = true; }
  }
  return { creative_id: live.creative_id, form_id: live.form_id, form_name: live.form_id ? formNameFor(dir, profile, live.form_id) : null, changed: changed && !adopted, form_differs: !!live.form_id && live.form_id !== planForm, adopted };
}

// ── Music under the white-paper videos (video-music.mjs): one library for every gym, the owner's own tracks ──
const MUSIC_SCRIPT = join(REPO_ROOT, "skills", "references", "video-music.mjs");
function musicView() {
  try { adoptMusic(VIDEO_LIBRARY_DIR); } catch { /* a drop folder that cannot be read is left as it is */ }
  const dir = musicFolder(VIDEO_LIBRARY_DIR), tracks = syncMusic(VIDEO_LIBRARY_DIR).tracks.filter((t) => !t.missing), state = (t) => (t.off ? "off" : t.clip ? "ready" : "unread");
  return { folder: dir, seconds: MUSIC_CLIP.seconds,
    tracks: tracks.map((t) => ({ id: t.id, title: t.title, artist: t.artist, seconds: t.seconds, state: state(t), off: t.off ? { reason: t.off.reason, by: t.off.by, kind: t.off.kind || null } : null, start: t.clip?.start ?? null, yours: t.clip?.by === "owner",
      heard: t.heard ? { upbeat: t.heard.upbeat, mood: t.heard.mood, vocals: t.heard.vocals, watermark: t.heard.watermark || null } : null, clip: t.clip && existsSync(join(dir, "clips", `${t.id}.m4a`)) ? `/api/library/music/${t.id}/clip` : null })),
    ready: tracks.filter((t) => state(t) === "ready").length, unread: tracks.filter((t) => state(t) === "unread").length, off: tracks.filter((t) => state(t) === "off").length,
    reading: [...runs.values()].find((r) => !r.done && r.kind === "music-read")?.id || null };
}

// ── Routes ───────────────────────────────────────────────────────────────────
const server = createServer(async (req, res) => {
  // Addressed to this panel, or nothing: a page on another site that re-points its own hostname at
  // 127.0.0.1 (DNS rebinding) sends its own Host and is refused before anything is read.
  if (!hostOk(req)) return json(res, 403, { error: "this panel only answers requests addressed to localhost" });
  // The current token, for the panel's own page after a restart (a page loaded before it holds the old one,
  // and every save was refused until a reload). Only the panel's own page can read it: the Host check above
  // stops another name; a request another site makes says so (Sec-Fetch-Site, Origin) and is refused; and the
  // answer carries no cross-origin headers, so no other page can read it. Exactly what the page itself is.
  if (req.url === "/api/token" && req.method === "GET") {
    const site = req.headers["sec-fetch-site"];
    if ((site && site !== "same-origin") || !originOk(req)) return json(res, 403, { error: "the token is only for the panel's own page" });
    res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    return res.end(JSON.stringify({ token: TOKEN }));
  }
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const p = url.pathname;
  const writes = !["GET", "HEAD"].includes(req.method);
  if (writes && (!originOk(req) || !tokenOk(req))) return json(res, 403, { error: "refused: this request did not come from the panel's own page" });

  try {
    if (p === "/" || p === "/index.html") {
      // The page carries this launch's token; the panel's own requests send it back.
      const html = readFileSync(join(UI_DIR, "app.html"), "utf-8").replace('<meta name="panel-token" content="">', `<meta name="panel-token" content="${TOKEN}">`);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return res.end(html);
    }

    if (p === "/api/status") return json(res, 200, setupStatus());
    // The Meta link (E1, read-only): whether .env holds the keys, and — for a gym — who the token is,
    // what it can act on, and the gym's chosen assets resolved into names, currency, status, forms and
    // pixels. Tokens never leave the server: answers carry ids and names only.
    // Keys are per gym (one Meta app per business portfolio): META_ACCESS_TOKEN_{GYM} and so on, the shared
    // names as a fallback. `used` says which names answered, so the page can show them; never their values.
    if (p === "/api/meta/status") {
      const gym = url.searchParams.get("gym");
      if (gym && !okSlug(gym)) return json(res, 400, { error: "bad gym" });
      const c = metaConfig({ gym: gym || null });
      return json(res, 200, { configured: !!c.token, app_id: !!c.appId, app_secret: !!c.appSecret, version: META_API_VERSION, permissions: META_PERMISSIONS, keys: META_ENV_KEYS, names: c.names, used: c.used });
    }
    // ── The Strategym portfolio (2026-10-07): what the system user can act on, and which gym each is linked to ──
    if (p === "/api/meta/portfolio" && req.method === "GET") {
      const cfg = metaConfig();
      if (!cfg.token) return json(res, 200, { configured: false, accounts: [], pages: [] });
      try {
        const c = graphClient({ config: cfg });
        const [accounts, pages] = await Promise.all([c.adAccounts(), c.pages()]);
        const gyms = listClients().map((g) => ({ gym: g.gym, name: g.display_name || g.gym, m: (readJsonFile(join(brandDir(g.gym), "gym-profile.json")) || {}).meta_assets || {} }));
        const linked = (k, id) => gyms.find((g) => String(g.m[k] || "").replace(/^act_/, "") === String(id).replace(/^act_/, ""))?.gym || null;
        return json(res, 200, { configured: true, accounts: accounts.map((a) => ({ id: a.id, account_id: a.account_id, name: a.name, currency: a.currency, timezone: a.timezone_name, status: a.account_status, business: a.business || null, linked_to: linked("ad_account_id", a.id) })), pages: pages.map((pg) => ({ id: pg.id, name: pg.name, category: pg.category || null, instagram: pg.instagram_business_account || null, linked_to: linked("page_id", pg.id) })) });
      } catch (e) { return json(res, 502, { error: scrubTokens(e.message) }); }
    }
    // ── Importing a gym from the portfolio (2026-10-07): the run's state and proposal, and Add to the gym ──
    const im = p.match(/^\/api\/client\/([^/]+)\/import(?:\/(accept))?$/);
    if (im) {
      const gym = im[1], action = im[2] || null;
      if (!okSlug(gym) || !existsSync(brandDir(gym))) return json(res, 400, { error: "bad gym" });
      const dir = brandDir(gym);
      const summary = () => {
        const w = websiteView(gym), ig = instagramView(gym);
        const website = w.reading ? { url: w.reading.url, pages: w.reading.pages?.length ?? null, colours: w.reading.colours || null, fonts: w.reading.fonts || null, logos: (w.reading.logos || []).length, logo_id: w.reading.logos?.[0]?.id || null, logo_url: w.reading.logos?.[0]?.image_url || null, photos: (w.reading.photos || []).length, identity: w.reading.identity || null, address_postal: w.reading.identity?.addresses?.[0]?.postal_code || null } : null;
        const instagram = ig.reading ? { handle: ig.reading.handle, posts: ig.reading.posts ?? null, photos: (ig.reading.photos || []).length } : null;
        return { ...importProposal(dir, { websiteReading: website, instagramReading: instagram }), running: activeRun(gym, null), steps: IMPORT_STEPS, history_top: HISTORY_TOP, profile: { display_name: (readJsonFile(join(dir, "gym-profile.json")) || {}).display_name || gym, meta_assets: (readJsonFile(join(dir, "gym-profile.json")) || {}).meta_assets || {} } };
      };
      if (!action && req.method === "GET") return json(res, 200, summary());
      if (action === "accept" && req.method === "POST") {
        const body = await readBody(req);
        const profile = readJsonFile(join(dir, "gym-profile.json")) || {}, cfg = metaConfig({ gym });
        try {
          const r = await applyImport(dir, body, { accept: {
            writeProfile: (pf) => writeWhole(join(dir, "gym-profile.json"), JSON.stringify({ ...pf, schema_version: Math.max(PROFILE_SCHEMA, Number(pf.schema_version) || 0) }, null, 2) + "\n"),
            website: (picks) => acceptWebsite(gym, picks),
            history: async (ids) => {
              if (!cfg.token || !profile.meta_assets?.ad_account_id) throw fail(409, "the Meta link is needed to bring ads into the library");
              const top = ids || importProposal(dir).history.top.map((t) => t.ad_id);
              if (!top.length) return { imported: 0 };
              const done = await importFromAccount({ client: graphClient({ config: cfg }), accountId: profile.meta_assets.ad_account_id, gymDir: dir, adIds: top.map(String) });
              // Each imported ad's copy to the shared library as skeletons, as Xinyi's were (two text calls each).
              let sent = 0;
              for (const ref of readCopyRefs(dir).refs.filter((x) => top.includes(String(x.ad_id)) && !x.in_library)) { try { await sendToLibrary(dir, ref.id, { gym }); sent++; } catch {} }
              return { imported: done.imported?.length ?? done.added ?? top.length, sent };
            },
          } });
          return json(res, 200, { ...r, ...summary() });
        } catch (e) { return json(res, e.status || (e.code === 190 || e.trace ? 502 : 400), { error: scrubTokens(e.message) }); }
      }
      return json(res, 405, { error: "method not allowed" });
    }
    // ── Instant forms built here (2026-10-07): the Page's forms, the gym's template, a proposal for an offer, creation
    //    on the Page (the owner's click), the gym's default form. Nothing is sent to Meta but the create.
    const lf = p.match(/^\/api\/client\/([^/]+)\/lead-forms(?:\/(template|propose|create|default|whatsapp|whatsapp-checked))?$/);
    if (lf) {
      const gym = lf[1], action = lf[2] || null;
      if (!okSlug(gym) || !existsSync(brandDir(gym))) return json(res, 400, { error: "bad gym" });
      const dir = brandDir(gym), pf = join(dir, "gym-profile.json"), profile = readJsonFile(pf) || {};
      const pageId = profile.meta_assets?.page_id || null, cfg = metaConfig({ gym });
      const data = readLeadForms(dir), whatsapp = whatsappFor(profile), base = { page_id: pageId, page_name: profile.meta_assets?.labels?.page || null, record: data, default_form_id: profile.meta_assets?.lead_form_id || null, district: profile.creative_defaults?.locations?.[0] || null, whatsapp: profile.meta_assets?.lead_form_whatsapp || null };
      const client = () => graphClient({ config: cfg });
      if (!action && req.method === "GET") {
        if (!cfg.token) return json(res, 200, { ...base, configured: false, forms: [], reason: "the Meta link is not set up yet (Meta link page)" });
        if (!pageId) return json(res, 200, { ...base, configured: true, forms: [], reason: "pick the gym's Facebook Page on the Meta link page first" });
        try {
          const forms = await readForms(client(), pageId);
          // What was just read is remembered (names, each form's button and the number the API was given for it), so the
          // Publish screen can name a form made in Ads Manager and say what is known of its WhatsApp button without a call.
          const seen = Object.fromEntries(forms.map((f) => [String(f.id), { name: f.name || null, status: f.status || null, button: f.thank_you_page?.button_type || null, number: f.thank_you_page?.business_phone_number || null }]));
          if (JSON.stringify(seen) !== JSON.stringify(data.seen || null)) { data.seen = seen; writeLeadForms(dir, data); }
          // Each form's WhatsApp button as far as it can be known: made here or not, the number sent with it, the owner's check.
          return json(res, 200, { ...base, record: data, configured: true, forms: forms.map((f) => ({ ...f, whatsapp_state: whatsappOf(data, f.id) })) });
        }
        catch (e) { return json(res, 502, { error: `the Page's forms could not be read: ${scrubTokens(e.message)}` }); }
      }
      if (action === "template" && req.method === "POST") {
        const body = await readBody(req);
        if (!/^\d{5,20}$/.test(String(body.id || ""))) return json(res, 400, { error: "id must be one of the Page's forms" });
        if (!cfg.token || !pageId) return json(res, 409, { error: "the Meta link and the gym's Page are needed first (Meta link page)" });
        let forms;
        try { forms = await readForms(client(), pageId); } catch (e) { return json(res, 502, { error: `the Page's forms could not be read: ${scrubTokens(e.message)}` }); }
        const form = forms.find((f) => String(f.id) === String(body.id));
        if (!form) return json(res, 404, { error: "that form is not on the gym's Page" });
        data.template = { ...templateFrom(form, { district: base.district }), set: new Date().toISOString() };
        writeLeadForms(dir, data);
        return json(res, 200, { template: data.template });
      }
      if (action === "propose" && req.method === "POST") {
        const body = await readBody(req);
        if (!data.template) return json(res, 409, { error: "choose one of the Page's forms as the template first" });
        const str = (k, max = 300) => (body[k] == null || body[k] === "" ? null : typeof body[k] === "string" && body[k].length <= max ? body[k] : undefined);
        for (const k of ["offer", "old_offer", "callout", "old_district", "name"]) if (str(k) === undefined) return json(res, 400, { error: `${k} must be text (up to 300 characters)` });
        try {
          const r = proposeForm(data.template, { offer: str("offer"), oldOffer: str("old_offer"), callout: str("callout"), oldDistrict: str("old_district"), name: str("name") });
          // A WhatsApp button is tied to the gym's own number for lead forms, and held to it.
          r.spec = withWhatsapp(r.spec, whatsapp);
          return json(res, 200, { ...r, whatsapp: base.whatsapp, problems: formProblems(r.spec, { whatsapp }) });
        } catch (e) { return json(res, 400, { error: e.message }); }
      }
      if (action === "create" && req.method === "POST") {
        const body = await readBody(req);
        if (!isPlainObject(body.spec)) return json(res, 400, { error: "spec must be the form as proposed" });
        const spec = withWhatsapp(body.spec, whatsapp), problems = formProblems(spec, { whatsapp });
        if (problems.length) return json(res, 400, { error: `the form is not ready: ${problems.join("; ")}`, problems });
        if (!cfg.token || !pageId) return json(res, 409, { error: "the Meta link and the gym's Page are needed first (Meta link page)" });
        try {
          const made = await createForm(client(), pageId, spec, { gymDir: dir, offer: typeof body.offer === "string" ? body.offer.slice(0, 300) : null, templateId: data.template?.source?.id || null, whatsapp });
          return json(res, 200, { made });
        } catch (e) { return json(res, 502, { error: `the form was not created: ${scrubTokens(e.message)}` }); }
      }
      // The gym's WhatsApp number for its lead forms (an empty one clears it), and the owner's tick on a form made here:
      // "I looked at it in Ads Manager and its WhatsApp button opens this number" (ok: false takes it back).
      if (action === "whatsapp" && req.method === "POST") {
        const body = await readBody(req), typed = typeof body.number === "string" ? body.number.trim() : "";
        if (typed && !normPhone(typed)) return json(res, 400, { error: "a WhatsApp number is a phone number with its country code, like +65 8000 1234" });
        (profile.meta_assets ||= {}).lead_form_whatsapp = typed ? (typed.startsWith("+") ? typed : `+${typed}`) : "";
        const errors = validateProfile(profile).errors || [];
        if (errors.length) return json(res, 400, { error: errors.join("; ") });
        writeWhole(pf, JSON.stringify(profile, null, 2) + "\n");
        return json(res, 200, { whatsapp: profile.meta_assets.lead_form_whatsapp || null });
      }
      if (action === "whatsapp-checked" && req.method === "POST") {
        const body = await readBody(req);
        if (!/^\d{5,20}$/.test(String(body.id || ""))) return json(res, 400, { error: "id must be a form id" });
        const saw = typeof body.number === "string" && body.number.trim() ? normPhone(body.number) : whatsapp;
        if (body.ok !== false && !whatsapp) return json(res, 400, { error: "set this gym's WhatsApp number for lead forms first (Library → Lead forms)" });
        if (body.ok !== false && !saw) return json(res, 400, { error: "say the number the form shows in Ads Manager, with its country code" });
        // A form that shows another number opens the wrong chat: it is never ticked.
        if (body.ok !== false && saw !== whatsapp) return json(res, 400, { error: `the form shows ${saw}, and this gym's WhatsApp number for lead forms is ${whatsapp}: it opens the wrong chat. Do not use it: make a new form` });
        try { return json(res, 200, { id: String(body.id), whatsapp_state: markWhatsappChecked(dir, String(body.id), { number: saw, ok: body.ok !== false }) }); }
        catch (e) { return json(res, 400, { error: e.message }); }
      }
      if (action === "default" && req.method === "POST") {
        const body = await readBody(req);
        if (!/^\d{5,20}$/.test(String(body.id || ""))) return json(res, 400, { error: "id must be a form id" });
        (profile.meta_assets ||= {}).lead_form_id = String(body.id);
        if (typeof body.name === "string" && body.name) (profile.meta_assets.labels ||= {}).form = body.name.slice(0, 200);
        const errors = validateProfile(profile).errors || [];
        if (errors.length) return json(res, 400, { error: errors.join("; ") });
        writeWhole(pf, JSON.stringify(profile, null, 2) + "\n");
        return json(res, 200, { default_form_id: profile.meta_assets.lead_form_id });
      }
      return json(res, 405, { error: "method not allowed" });
    }
    const ml = p.match(/^\/api\/client\/([^/]+)\/meta-link$/);
    if (ml && req.method === "GET") {
      const gym = ml[1];
      if (!okSlug(gym) || !existsSync(brandDir(gym))) return json(res, 400, { error: "bad gym" });
      const c = metaConfig({ gym });
      if (!c.token) return json(res, 200, { configured: false, version: META_API_VERSION, names: c.names });
      // Ids picked on the page but not saved yet ride along as query parameters (digits only), so the
      // Page's forms and the account's pixels are listed as soon as they are chosen.
      const profile = readJsonFile(join(brandDir(gym), "gym-profile.json")) || {};
      const picked = {};
      for (const [k, re] of Object.entries(META_ID)) { const v = url.searchParams.get(k); if (v != null) { if (v !== "" && !re.test(v)) return json(res, 400, { error: `${k} must be digits` }); picked[k] = v; } }
      try {
        const r = await checkLink({ ...profile, meta_assets: { ...(profile.meta_assets || {}), ...picked } }, { client: graphClient({ config: c }) });
        return json(res, 200, { configured: true, app_secret: !!c.appSecret, used: c.used, ...r });
      } catch (e) { return json(res, 502, { configured: true, error: scrubTokens(e.message), code: e.code ?? null }); }
    }
    // A Singapore address or postal code → points on the map, from OneMap (the government's geocoder; no key needed).
    if (p === "/api/geocode") {
      const q = (url.searchParams.get("q") || "").trim(), gq = url.searchParams.get("gym");
      if (!q || q.length > 120 || /[\r\n]/.test(q)) return json(res, 400, { error: "give an address or a postal code" });
      if (gq) {
        if (!okSlug(gq)) return json(res, 400, { error: "bad gym" });
        const cr = countryRules(profileCountry(readJsonFile(join(brandDir(gq), "gym-profile.json")) || {}));
        if (cr.geocoder !== "onemap") return json(res, 400, { error: `no map for ${cr.name || "this country"} here: the gym's point comes from its Facebook Page (From the ad account) or a Meta place key` });
      }
      try {
        const r = await fetch(`${ONEMAP_URL}/api/common/elastic/search?${new URLSearchParams({ searchVal: q, returnGeom: "Y", getAddrDetails: "Y", pageNum: "1" })}`, { headers: { accept: "application/json" } });
        const b = await r.json();
        const results = (Array.isArray(b.results) ? b.results : []).map((x) => ({ address: String(x.ADDRESS || x.SEARCHVAL || ""), postal_code: /^\d{6}$/.test(String(x.POSTAL || "")) ? String(x.POSTAL) : null, lat: Number(x.LATITUDE), lng: Number(x.LONGITUDE) })).filter((x) => Number.isFinite(x.lat) && Number.isFinite(x.lng)).slice(0, 8);
        return json(res, 200, { results });
      } catch (e) { return json(res, 502, { error: `OneMap could not be reached (${e.message})` }); }
    }
    // /api/client/{gym}/targeting[/{id}] — the detailed-targeting presets: imported from the account's own ad sets
    // (with what they cost and brought), its saved audiences, or built by the owner from Meta's search.
    // ── The shared targeting library (2026-10-07): curated across every gym's results, the owner's to approve ──
    const tl = p.match(/^\/api\/library\/targeting(?:\/([0-9a-f]{12})\/(approve|retire|restore))?$/);
    if (tl) {
      const id = tl[1] || null, action = tl[2] || null;
      try {
        if (!id && req.method === "GET") return json(res, 200, targetingLibraryView());
        if (!id && req.method === "POST") { const body = await readBody(req); const e = addTargeting(TARGETING_LIBRARY_DIR, { name: body.name, audience: body.audience || "all", role: body.role || "default", note: body.note || "", groups: body.groups, evidence: [] }); return json(res, 200, { ...targetingLibraryView(), added: e.id }); }
        if (id && req.method === "POST") {
          const body = action === "retire" ? await readBody(req) : {};
          if (action === "approve") approveTargeting(TARGETING_LIBRARY_DIR, id);
          else if (action === "retire") retireTargeting(TARGETING_LIBRARY_DIR, id, body.reason);
          else restoreTargeting(TARGETING_LIBRARY_DIR, id);
          return json(res, 200, targetingLibraryView());
        }
      } catch (e) { return json(res, 400, { error: e.message }); }
      return json(res, 405, { error: "method not allowed" });
    }
    const tg = p.match(/^\/api\/client\/([^/]+)\/targeting(?:\/([^/]+))?$/);
    if (tg) {
      const gym = tg[1], id = tg[2] ? decodeURIComponent(tg[2]) : null;
      if (!okSlug(gym) || !existsSync(brandDir(gym))) return json(res, 400, { error: "bad gym" });
      const dir = brandDir(gym);
      const view = (extra = {}) => { const d = readPresets(dir); return { account: d.account, imported: d.imported, presets: livePresets(d), retired: d.presets.filter((x) => x.retired), library: targetingLibraryView(), ...extra }; };
      try {
        if (!id && req.method === "GET") {
          const q = url.searchParams;
          return json(res, 200, view(q.get("suggest") != null ? { suggested: rankPresets(readPresets(dir), { gender: q.get("gender") || "all", words: q.get("suggest") || "" }) } : {}));
        }
        if (id === "import" && req.method === "POST") {
          const profile = readJsonFile(join(dir, "gym-profile.json")) || {};
          const c = metaConfig({ gym });
          if (!c.token) return json(res, 409, { error: "the Meta link is not set up yet (Meta link page)" });
          if (!profile.meta_assets?.ad_account_id) return json(res, 409, { error: "pick the gym's ad account on the Meta link page first" });
          const r = await importPresets({ client: graphClient({ config: c }), accountId: profile.meta_assets.ad_account_id, gymDir: dir });
          return json(res, 200, view({ added: r.added, adsets: r.adsets, with_results: r.with_results, saved: r.saved }));
        }
        if (!id && req.method === "POST") { const { name, spec, notes } = await readBody(req); return json(res, 200, view({ preset: addPreset(dir, { name, spec, notes }) })); }
        if (id === "search" && req.method === "GET") {
          const q = (url.searchParams.get("q") || "").trim();
          if (!q || q.length > 80 || /[\r\n]/.test(q)) return json(res, 400, { error: "give a word or two to search Meta's targeting for" });
          const profile = readJsonFile(join(dir, "gym-profile.json")) || {}, c = metaConfig({ gym });
          if (!c.token || !profile.meta_assets?.ad_account_id) return json(res, 409, { error: "the Meta link is not set up yet (Meta link page)" });
          return json(res, 200, { results: await graphClient({ config: c }).targetingSearch(profile.meta_assets.ad_account_id, q) });
        }
        if (id === "estimate" && req.method === "POST") {
          // Meta's reach for a spec with a pin, ages and gender — its own words for it beside the number.
          const { spec = {}, targeting = {} } = await readBody(req);
          const problems = specProblems(spec); if (problems.length) return json(res, 400, { error: problems.join("; ") });
          const profile = readJsonFile(join(dir, "gym-profile.json")) || {}, c = metaConfig({ gym });
          if (!c.token || !profile.meta_assets?.ad_account_id) return json(res, 409, { error: "the Meta link is not set up yet (Meta link page)" });
          const full = { ...(isPlainObject(targeting) ? targeting : {}), ...normaliseSpec(spec), targeting_automation: { advantage_audience: 0 } };
          const client = graphClient({ config: c }), acct = profile.meta_assets.ad_account_id;
          const [reach, sentences] = await Promise.all([client.deliveryEstimate(acct, full), client.targetingSentences(acct, full).catch(() => [])]);
          return json(res, 200, { reach, sentences, summary: summarise(spec) });
        }
        if (id && req.method === "PUT") { const { name, notes, restore } = await readBody(req); return json(res, 200, view({ preset: restore ? restorePreset(dir, id) : renamePreset(dir, id, { name, notes }) })); }
        if (id && req.method === "DELETE") { const { reason } = await readBody(req); return json(res, 200, view({ preset: retirePreset(dir, id, reason) })); }
      } catch (e) { return json(res, e.code === 190 || e.trace ? 502 : 400, { error: scrubTokens(e.message) }); }
    }
    // /api/client/{gym}/results[.csv] — every published ad of every batch, with what it was and what it did.
    const rs = p.match(/^\/api\/client\/([^/]+)\/results(\.csv)?$/);
    if (rs && req.method === "GET") {
      const gym = rs[1];
      if (!okSlug(gym) || !existsSync(brandDir(gym))) return json(res, 400, { error: "bad gym" });
      const rows = gymRows(brandDir(gym));
      if (rs[2]) { res.writeHead(200, { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${gym}-results.csv"` }); return res.end(resultsCsv(allRows(brandDir(gym)))); }
      const batches = [...new Set(rows.map((r) => r.batch))].map((id) => ({ id, results: readJsonFile(join(brandDir(gym), "outputs", id, "results.json")), record: (({ campaign, adsets, ads, done }) => ({ campaign, adsets: Object.keys(adsets || {}).length, ads: Object.keys(ads || {}).length, done }))(readJsonFile(join(brandDir(gym), "outputs", id, "publish.json")) || {}) }));
      const h = readHistory(brandDir(gym));
      const hrows = h ? historyRows(brandDir(gym)) : [];
      const currency = (readJsonFile(join(brandDir(gym), "gym-profile.json")) || {}).locale?.currency || "SGD";
      const wq = new URL(req.url, "http://x").searchParams, scope = WIN_SCOPES.includes(wq.get("scope")) ? wq.get("scope") : "active", track = WIN_TRACKS.includes(wq.get("track")) ? wq.get("track") : "stills";
      // One campaign's ads alone (2026-11-11): an id the gym does not have is ignored by whatWins itself.
      const campaign = (wq.get("campaign") || "").slice(0, 200) || null;
      let wins = null; try { wins = whatWins(brandDir(gym), { currency, scope, track, campaign }); } catch (e) { wins = { error: e.message }; }
      // The mix (Phase 4): the gym's shares between the kinds of photograph, what each kind has done, and one suggested step — the owner's to take.
      // The videos this app made, by who presents and by kind (2026-11-18): from the rows on file, no call.
      let videos = null; try { videos = videoResults(gymRowsRead(brandDir(gym)), { currency }); } catch (e) { videos = { error: e.message }; }
      let mix = null; try { mix = mixSuggestion(brandDir(gym), { formats: Object.keys(SCENE_FORMATS), current: gymMix(gym), currency }); } catch (e) { mix = { error: e.message }; }
      return json(res, 200, { rows, adsets: adsetRows([...rows, ...hrows]), campaigns: campaignRows([...rows, ...hrows]), texts: gymTextRows(brandDir(gym)), batches, history: h ? { pulled: h.pulled, campaigns: h.campaigns.length, adsets: h.adsets.length, ads: h.ads.length, rows: hrows, campaign_list: h.campaigns, exports: h.exports || [] } : null, copy_refs: readCopyRefs(brandDir(gym)).refs.length, wins, mix, videos });
    }
    // /api/client/{gym}/ad/{id}/pause — Pause on Meta (2026-11-11): the owner's press, with a confirmation, like Create on Facebook.
    // One ad of this gym that the last read says is running is set to PAUSED on Meta — nothing else is touched, nothing is
    // deleted, and it can be switched on again in Ads Manager. The confirmation must carry the ad's spend and leads as they are
    // on file now, so what was confirmed is what is paused. The pause is kept in the gym's ledger with those numbers.
    const pz = p.match(/^\/api\/client\/([^/]+)\/ad\/(\d{5,25})\/pause$/);
    if (pz && req.method === "POST") {
      const [, gym, adId] = pz;
      if (!okSlug(gym) || !existsSync(join(brandDir(gym), "gym-profile.json"))) return json(res, 400, { error: "bad gym" });
      const body = await readBody(req), r = gymRowsRead(brandDir(gym)).find((x) => x.ad_id === adId);
      if (!r) return json(res, 404, { error: "this ad is not one of this gym's ads on file" });
      if (!adIsActive(r)) return json(res, 409, { error: "this ad is not running on Meta as far as the last read says: review the account again" });
      const c = body?.confirm;
      if (!c || Number(c.spend) !== (r.spend || 0) || Number(c.leads) !== (r.leads || 0)) return json(res, 409, { error: "the ad's numbers are not the ones that were confirmed: look at the review again and confirm" });
      const config = metaConfig({ gym });
      if (!config.token) return json(res, 409, { error: "the Meta link is not set up on this machine, so nothing can be paused from here: pause it in Ads Manager" });
      const name = r.ad_name || (r.folder ? `${r.batch}/${r.folder.replace(/^\d+-/, "")}` : adId);
      try { await graphClient({ config }).post(adId, { status: "PAUSED" }); }
      catch (e) { return json(res, 502, { error: `Meta did not pause it: ${scrubTokens(e.message)}` }); }
      recordAction(brandDir(gym), { what: "pause", key: `pause:${adId}`, ad_id: adId, name, batch: r.batch || null, spend: r.spend || 0, leads: r.leads || 0, cost_per_lead: r.cost_per_lead ?? null });
      return json(res, 200, { paused: adId, name });
    }
    // /api/client/{gym}/cycle — where this gym stands on the five steps (Review Data → Draft Scenes → Generate Creatives →
    // Pick Ads → Publish Ads) and the one thing to do next, from what is on disk: no Meta call, no model call. It only nudges.
    const cy = p.match(/^\/api\/client\/([^/]+)\/cycle$/);
    if (cy && req.method === "GET") {
      const gym = cy[1];
      if (!okSlug(gym) || !existsSync(join(brandDir(gym), "gym-profile.json"))) return json(res, 400, { error: "bad gym" });
      try { const c = cycleFrom({ review: buildReview(brandDir(gym), { brandsDir: BRANDS }), batches: listBatches(gym), survey: surveyFor(gym) }); return json(res, 200, { ...c, info: { ...c.info, linked: !!metaConfig({ gym }).token } }); }
      catch (e) { return json(res, 500, { error: scrubTokens(e.message) }); }
    }
    // /api/client/{gym}/account-review — the review, built from what is on disk (no Meta call, no model call): the numbers,
    // what to keep and pause, which copy wins, the drift, the mix, and the suggested next brief with its reasons.
    const ar = p.match(/^\/api\/client\/([^/]+)\/account-review$/);
    if (ar && req.method === "GET") {
      const gym = ar[1];
      if (!okSlug(gym) || !existsSync(join(brandDir(gym), "gym-profile.json"))) return json(res, 400, { error: "bad gym" });
      try { const r = buildReview(brandDir(gym), { brandsDir: BRANDS }); return json(res, 200, { ...r, text: reviewText(r), max_read: MAX_READ_CALLS, linked: !!metaConfig({ gym }).token }); }
      catch (e) { return json(res, 500, { error: scrubTokens(e.message) }); }
    }
    // /api/wins — What wins across every gym: each gym's ads against its own median, pooled; and what that says for one gym's next batch.
    if (p === "/api/wins" && req.method === "GET") {
      const q = new URL(req.url, "http://x").searchParams, scope = WIN_SCOPES.includes(q.get("scope")) ? q.get("scope") : "recent", track = WIN_TRACKS.includes(q.get("track")) ? q.get("track") : "stills", gym = q.get("gym");
      try {
        const { _gyms, ...across } = whatWinsAcross(BRANDS, { scope, track });
        const g = gym && okSlug(gym) ? across.gyms.find((x) => x.gym === gym) : null;
        return json(res, 200, { ...across, next: g ? nextWave(gym, { ...across, _gyms }, { currency: g.currency }) : null, max_read: MAX_READ_CALLS, schedule: weeklyState() });
      } catch (e) { return json(res, 500, { error: e.message }); }
    }
    // An Ads Manager export (CSV) for an account the system user does not reach: uploaded as raw bytes, kept under
    // onboarding/exports/, its ads brought into the history as rows of origin "export" (ads-export.mjs).
    const hx = p.match(/^\/api\/client\/([^/]+)\/history\/export\/([^/]+)$/);
    if (hx && req.method === "PUT") {
      const gym = hx[1], name = decodeURIComponent(hx[2]);
      if (!okSlug(gym) || !existsSync(join(brandDir(gym), "gym-profile.json"))) return json(res, 400, { error: "bad gym" });
      if (!EXPORT_NAME.test(name)) return json(res, 400, { error: "the file must be a .csv exported from Ads Manager (letters, digits, spaces, dots, dashes in its name)" });
      let buf;
      try { buf = await readRaw(req, MAX_EXPORT_BYTES); } catch (e) { return json(res, e.status || 400, { error: e.message }); }
      if (!buf.length || buf.includes(0)) return json(res, 400, { error: "not a text CSV file" });
      const dir = join(brandDir(gym), EXPORTS_DIR); mkdirSync(dir, { recursive: true });
      const csv = join(dir, name); writeFileSync(csv, buf);
      try {
        const done = importExport({ gymDir: brandDir(gym), csv, label: req.headers["x-export-label"] ? String(req.headers["x-export-label"]).slice(0, 80) : null });
        const hrows = historyRows(brandDir(gym)), h = readHistory(brandDir(gym));
        return json(res, 200, { ...done, rows: hrows, history: { pulled: h.pulled, campaigns: h.campaigns.length, adsets: h.adsets.length, ads: h.ads.length, rows: hrows, campaign_list: h.campaigns, exports: h.exports || [] }, adsets_rows: adsetRows([...gymRows(brandDir(gym)), ...hrows]), campaign_rows: campaignRows([...gymRows(brandDir(gym)), ...hrows]) });
      } catch (e) { rmSync(csv, { force: true }); return json(res, 400, { error: e.message }); }
    }
    // The account's history: pulled from Meta (read-only), and chosen ads brought into the library.
    const hs = p.match(/^\/api\/client\/([^/]+)\/history\/(pull|import)$/);
    if (hs && req.method === "POST") {
      const gym = hs[1];
      if (!okSlug(gym) || !existsSync(brandDir(gym))) return json(res, 400, { error: "bad gym" });
      const profile = readJsonFile(join(brandDir(gym), "gym-profile.json")) || {}, c = metaConfig({ gym });
      if (!c.token) return json(res, 409, { error: "the Meta link is not set up yet (Meta link page)" });
      if (!profile.meta_assets?.ad_account_id) return json(res, 409, { error: "pick the gym's ad account on the Meta link page first" });
      const client = graphClient({ config: c }), accountId = profile.meta_assets.ad_account_id;
      try {
        if (hs[2] === "pull") { const h = await pullAccountHistory({ client, accountId, gymDir: brandDir(gym) }); const hrows = historyRows(brandDir(gym)); return json(res, 200, { pulled: h.pulled, campaigns: h.campaigns.length, adsets: h.adsets.length, ads: h.ads.length, rows: hrows, campaign_list: h.campaigns, adsets_rows: adsetRows([...gymRows(brandDir(gym)), ...hrows]), campaign_rows: campaignRows([...gymRows(brandDir(gym)), ...hrows]) }); }
        const { ads } = await readBody(req);
        if (!Array.isArray(ads) || !ads.length || ads.length > 50 || ads.some((id) => !/^\d{5,20}$/.test(String(id)))) return json(res, 400, { error: "choose 1 to 50 ads by id" });
        const done = await importFromAccount({ client, accountId, gymDir: brandDir(gym), adIds: ads.map(String) });
        return json(res, 200, { ...done, rows: historyRows(brandDir(gym)), copy_refs: readCopyRefs(brandDir(gym)).refs.length });
      } catch (e) { return json(res, e.code === 190 || e.trace ? 502 : 400, { error: scrubTokens(e.message) }); }
    }
    // Meta place keys (pasted, or from the account's history) → their names and points.
    const mpl = p.match(/^\/api\/client\/([^/]+)\/meta-places$/);
    if (mpl && req.method === "GET") {
      const gym = mpl[1];
      if (!okSlug(gym) || !existsSync(brandDir(gym))) return json(res, 400, { error: "bad gym" });
      const keys = (url.searchParams.get("keys") || "").split(",").map((k) => k.trim()).filter(Boolean);
      if (!keys.length || keys.length > 20 || keys.some((k) => !/^\d{5,20}$/.test(k))) return json(res, 400, { error: "place keys are digits, up to 20 of them" });
      const c = metaConfig({ gym });
      if (!c.token) return json(res, 200, { configured: false, places: [] });
      try { return json(res, 200, { configured: true, places: await graphClient({ config: c }).places(keys) }); }
      catch (e) { return json(res, 502, { configured: true, error: scrubTokens(e.message) }); }
    }
    if (p === "/api/enums") return json(res, 200, { cta: CTA_ENUM, offerTypes: OFFER_TYPES, priceQualifiers: PRICE_QUALIFIERS, maxLocations: MAX_LOCATIONS });
    if (p === "/api/clients" && req.method === "GET") return json(res, 200, { clients: listClients() });
    // /api/library/music — the tracks that play under white-paper videos (2026-12-01): one library for every gym. GET the
    // list (each track's cut, what the listening pass heard, why one is off); GET …/{id}/clip the cut to listen to; PUT
    // …/{id} { on: true } | { off: true, reason } | { start: seconds } — the owner's word on a track. Reading new tracks
    // is the run `music-read` (two small check calls a track).
    if (p === "/api/library/music" && req.method === "GET") return json(res, 200, musicView());
    {
      const m = /^\/api\/library\/music\/(m-[0-9a-f]{10})(\/clip)?$/.exec(p);
      if (m && m[2] && req.method === "GET") {
        const abs = join(musicFolder(VIDEO_LIBRARY_DIR), "clips", `${m[1]}.m4a`);
        if (!existsSync(abs)) return json(res, 404, { error: "not found" });
        const buf = readFileSync(abs); res.writeHead(200, { "content-type": "audio/mp4", "content-length": buf.length, "cache-control": "no-store" }); return res.end(buf);
      }
      if (m && !m[2] && req.method === "PUT") {
        const body = await readBody(req);
        try {
          if (body.start != null) setMusicStart(VIDEO_LIBRARY_DIR, m[1], body.start);
          else if (body.on === true) switchMusic(VIDEO_LIBRARY_DIR, m[1], { on: true });
          else if (body.off === true) switchMusic(VIDEO_LIBRARY_DIR, m[1], { on: false, reason: body.reason });
          else return json(res, 400, { error: "say what to change: on, off with a reason, or the start in seconds" });
        } catch (e) { return json(res, 400, { error: e.message }); }
        return json(res, 200, musicView());
      }
    }
    // /api/library/survey?gym= — the Ad Library survey from what is on file (no call): how many advertisers run each kind
    // of picture and how many kept one running 90 days or more; for the gym, each kind with whether it has run it.
    if (p === "/api/library/survey" && req.method === "GET") {
      const gym = url.searchParams.get("gym") || "", known = okSlug(gym) && existsSync(join(brandDir(gym), "gym-profile.json"));
      let ran = [], country = null;
      if (known) { country = readJsonFile(join(brandDir(gym), "gym-profile.json"))?.locale?.country || "SG"; try { ran = [...new Set(gymRowsRead(brandDir(gym)).map((r) => r.read?.format || (r.source === "app" ? r.format || "workout" : null)).filter(Boolean))]; } catch { ran = []; } }
      return json(res, 200, { ...buildSurvey(SWIPE_DIR, { country, ours: ownNames(), ran }), has_apify: hasApify(), status: known ? surveyFor(gym, { fresh: url.searchParams.get("fresh") === "1" }) : { ...surveyStatus(SWIPE_DIR, { country: "SG", ours: ownNames() }), running: null } });
    }
    // /api/portfolio — every gym's marketing numbers side by side (2026-11-12): spend, lead-form leads, cost per lead and
    // what moved it, for the last 7, 30 and 90 days against the days before, from what the last read put on disk
    // (portfolio-numbers.mjs). No Meta call, no model call: the read is the owner's click or the day's own.
    if (p === "/api/portfolio" && req.method === "GET") {
      const run = [...runs.values()].find((r) => !r.done && r.kind === "portfolio-numbers");
      return json(res, 200, { ...portfolioNumbers(BRANDS), schedule: numbersState(), linked: !!metaConfig().token, reading: run ? run.id : null });
    }

    if (p === "/api/clients" && req.method === "POST") {
      const { gym, offer, display_name = "", country = "SG", meta = null } = await readBody(req);
      if (!okSlug(gym)) return json(res, 400, { error: "the folder name must be lowercase letters, numbers and hyphens" });
      if (meta != null && (!isPlainObject(meta) || !/^(act_)?\d{5,20}$/.test(String(meta.ad_account_id || "")) || !/^\d{5,20}$/.test(String(meta.page_id || "")))) return json(res, 400, { error: "meta must carry the ad account id and the Page id from the portfolio" });
      if (!/^[A-Za-z]{2}$/.test(String(country))) return json(res, 400, { error: "the country is a two-letter code (SG, TW, MY…)" });
      if (offer && !okSlug(offer)) return json(res, 400, { error: "offer slug must be lowercase letters, numbers and hyphens" });
      if (typeof display_name !== "string" || display_name.length > 80 || /[—–\r\n]/.test(display_name)) return json(res, 400, { error: "the gym's name must be one line, without em/en dashes" });
      const fresh = !existsSync(join(brandDir(gym), "gym-profile.json"));
      scaffold(gym, offer || null, { brandsDir: BRANDS, displayName: display_name.trim(), country: String(country).toUpperCase() });
      // From the portfolio (2026-10-07): the Meta ids and the account's currency and time zone go straight onto the new profile.
      if (meta) {
        const pf = join(brandDir(gym), "gym-profile.json"), profile = readJsonFile(pf) || {};
        const m = (profile.meta_assets ||= {}), labels = (m.labels ||= {});
        m.ad_account_id = String(meta.ad_account_id).startsWith("act_") ? String(meta.ad_account_id) : `act_${meta.ad_account_id}`; m.page_id = String(meta.page_id);
        for (const k of ["business_id", "instagram_user_id", "pixel_id"]) if (/^\d{5,20}$/.test(String(meta[k] || ""))) m[k] = String(meta[k]);
        for (const k of ["account", "page", "business", "instagram"]) if (typeof meta.labels?.[k] === "string") labels[k] = meta.labels[k].slice(0, 120);
        if (typeof meta.currency === "string" && /^[A-Z]{3}$/.test(meta.currency)) { (profile.locale ||= {}).currency = meta.currency; ((profile.campaign_defaults ||= {}).budget ||= {}).currency = meta.currency; }
        if (typeof meta.timezone === "string" && meta.timezone.length <= 64) (profile.locale ||= {}).timezone = meta.timezone;
        const errors = validateProfile(profile).errors || [];
        if (errors.length) return json(res, 400, { error: `the portfolio's ids do not fit the profile: ${errors.join("; ")}` });
        writeWhole(pf, JSON.stringify(profile, null, 2) + "\n");
      }
      return json(res, 200, { ok: true, gym, offer: offer || null, created: fresh, imported_ids: !!meta });
    }

    // /api/client/{gym}/wordings[/{id}] — the offer wordings, kept once, offered as chips.
    const wm = p.match(/^\/api\/client\/([^/]+)\/wordings(?:\/([^/]+))?$/);
    if (wm) {
      const [, gym, id] = wm;
      if (!okSlug(gym) || !existsSync(brandDir(gym))) return json(res, 400, { error: "bad gym" });
      if (id && !okSlug(id)) return json(res, 404, { error: "no such wording" });
      const dir = brandDir(gym);
      try {
        if (!id && req.method === "GET") return json(res, 200, { wordings: readWordings(dir) });
        if (!id && req.method === "POST") { const { text } = await readBody(req); return json(res, 200, addWording(dir, text)); }
        if (id && req.method === "PUT") { const { text } = await readBody(req); return json(res, 200, editWording(dir, id, text)); }
        if (id && req.method === "DELETE") return json(res, 200, deleteWording(dir, id));
      } catch (e) { return json(res, 400, { error: e.message }); }
    }

    const pi = p.match(/^\/api\/preview-img\/([a-f0-9]{18})\.png$/);
    if (pi) {
      const png = previews.get(pi[1]);
      if (!png) return json(res, 404, { error: "preview expired" });
      res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" });
      return res.end(png);
    }

    if (p === "/api/preview" && req.method === "POST") {
      const { gym, offer, location, audience = null, photos, look = null, ratio = null } = await readBody(req);
      if (!okSlug(gym) || !existsSync(brandDir(gym))) return json(res, 400, { error: "bad gym" });
      const errors = validateInputs({ location, audience, offer });
      if (errors.length) return json(res, 200, { errors, looks: [] });
      const clean = cleanPhotos(gym).map((x) => x.path);
      const use = (Array.isArray(photos) && photos.length ? photos : clean).filter((x) => clean.includes(x)).slice(0, 2);
      if (!use.length) return json(res, 200, { errors: ["no clean photo to preview on: clean one first (clean-photo.mjs)"], looks: [] });
      const job = queue.then(() => renderPreview(gym, { offer, location, audience, photos: use, look, ratio }));
      queue = job.catch(() => {});
      return json(res, 200, { errors: [], looks: await job });
    }

    // /api/client/{gym}/website · /website/accept — the website's reading, and filing what the owner ticked.
    // /api/client/{gym}/meta-facts — onboarding from the gym's own Facebook Page and ad account (read-meta.mjs):
    // GET the last reading with the profile's state; POST /read reads Meta now (a few calls, seconds); POST /accept
    // applies what the owner ticked to the profile (on a copy, validated first) and the offer names to the wordings.
    const mf = p.match(/^\/api\/client\/([^/]+)\/meta-facts(\/read|\/accept)?$/);
    if (mf) {
      const [, gym, what] = mf;
      if (!okSlug(gym) || !existsSync(join(brandDir(gym), "gym-profile.json"))) return json(res, 400, { error: "bad gym" });
      const dir = brandDir(gym), pf = join(dir, "gym-profile.json");
      const view = (extra = {}) => { const profile = readJsonFile(pf) || {}, cfg = metaConfig({ gym }); return json(res, 200, { reading: readMetaReading(dir), configured: !!cfg.token, ids: { ad_account_id: profile.meta_assets?.ad_account_id || "", page_id: profile.meta_assets?.page_id || "" }, profile: { locale: profile.locale || {}, locations: profile.locations || [], website: profile.website || "", social: profile.social || {}, pins: profile.targeting_defaults?.geo?.radius_pins || [], ages: { min: profile.targeting_defaults?.demographics?.age_min ?? null, max: profile.targeting_defaults?.demographics?.age_max ?? null }, budget: profile.campaign_defaults?.budget || {}, callouts: profile.creative_defaults?.locations || [], people: profile.brand_lock?.photography?.people || "" }, wordings: readWordings(dir).map((w) => w.text), ...extra }); };
      try {
        if (!what && req.method === "GET") return view();
        if (what === "/read" && req.method === "POST") {
          const cfg = metaConfig({ gym });
          if (!cfg.token) return json(res, 409, { error: "the Meta link is not set up yet (Meta link page)" });
          const profile = readJsonFile(pf) || {};
          const reading = await readMetaFacts({ client: graphClient({ config: cfg }), profile });
          writeMetaReading(dir, reading);
          return view();
        }
        if (what === "/accept" && req.method === "POST") {
          const r = acceptMetaFacts(dir, await readBody(req));
          writeWhole(pf, JSON.stringify({ ...r.profile, schema_version: Math.max(PROFILE_SCHEMA, Number(r.profile.schema_version) || 0) }, null, 2) + "\n");
          return view({ changes: r.changes, wordings_added: r.wordings.added, wordings_skipped: r.wordings.skipped });
        }
      } catch (e) { return json(res, e.status || (e.code === 190 || e.trace ? 502 : 400), { error: scrubTokens(String(e.message || e)), ...(e.errors ? { errors: e.errors } : {}) }); }
    }
    const webm = p.match(/^\/api\/client\/([^/]+)\/website(\/accept)?$/);
    if (webm) {
      const [, gym, accept] = webm;
      if (!okSlug(gym) || !existsSync(join(brandDir(gym), "gym-profile.json"))) return json(res, 400, { error: "bad gym" });
      if (!accept && req.method === "GET") return json(res, 200, websiteView(gym));
      if (accept && req.method === "POST") {
        try { return json(res, 200, { ...acceptWebsite(gym, await readBody(req)), ...websiteView(gym) }); }
        catch (e) { return json(res, e.status || 400, { error: e.message, ...(e.errors ? { errors: e.errors } : {}) }); }
      }
    }

    // /api/client/{gym}/singapore-identity { beneficiary, payer } — the owner's pick when the account's ad sets
    // carry more than one: only an identity those ad sets really name is taken.
    const sgm = p.match(/^\/api\/client\/([^/]+)\/(?:singapore-)?identity$/);
    if (sgm && req.method === "POST") {
      const gym = sgm[1];
      if (!okSlug(gym) || !existsSync(join(brandDir(gym), "gym-profile.json"))) return json(res, 400, { error: "bad gym" });
      const body = await readBody(req), cfg = metaConfig({ gym });
      if (!cfg.token) return json(res, 409, { error: "the Meta link is not set up yet (Meta link page)" });
      const pf = join(brandDir(gym), "gym-profile.json"), profile = readJsonFile(pf) || {};
      if (!profile.meta_assets?.ad_account_id) return json(res, 409, { error: "pick the gym's ad account on the Meta link page first" });
      try {
        const reg = regulatedFor(profile);
        if (!reg) return json(res, 409, { error: "this gym's country needs no advertiser identity on Meta" });
        const found = (await graphClient({ config: cfg }).regulationIdentities(profile.meta_assets.ad_account_id)).filter((x) => x.category === reg.category);
        const pick = found.find((x) => String(x.beneficiary) === String(body.beneficiary) && String(x.payer) === String(body.payer));
        if (!pick) return json(res, 400, { error: "that identity is not one the account's ad sets name" });
        setIdentity(profile, pick);
        writeWhole(pf, JSON.stringify(profile, null, 2) + "\n");
        identityMemo.clear();
        return json(res, 200, { ok: true, beneficiary: pick.beneficiary, payer: pick.payer });
      } catch (e) { return json(res, 502, { error: scrubTokens(e.message) }); }
    }

    // /api/client/{gym}/clean/keep {id} · /clean/discard {name} — the owner's word on the clean-up's photos.
    // /api/client/{gym}/room-reference { path | null } — the photo every generated picture matches its room to: one of the
    // cleaned photos (premises, or a coach/member photo from reference-clean, which is never an ad). Kept on the profile.
    // /api/client/{gym}/room-tag { path, room | null } — which room a cleaned premises photo shows (2026-11-11). One photo per room;
    // tagging another replaces it; null takes the tag off. A photo matched to that room in a batch takes this photo as its reference.
    const rtg = p.match(/^\/api\/client\/([^/]+)\/room-tag$/);
    if (rtg && req.method === "POST") {
      const gym = rtg[1];
      if (!okSlug(gym) || !existsSync(join(brandDir(gym), "gym-profile.json"))) return json(res, 400, { error: "bad gym" });
      const { path: want, room } = await readBody(req);
      if (!cleanPhotos(gym).some((x) => x.path === want && !x.people)) return json(res, 400, { error: "a room is said of one of the cleaned premises photos" });
      if (room != null && !ROOMS[room]) return json(res, 400, { error: `room must be one of ${Object.keys(ROOMS).join(", ")}, or null` });
      const pf = join(brandDir(gym), "gym-profile.json"), profile = readJsonFile(pf) || {};
      const map = Object.fromEntries(Object.entries((profile.creative_defaults ||= {}).room_references || {}).filter(([, p0]) => p0 !== want));
      if (room) map[room] = want;
      if (Object.keys(map).length) profile.creative_defaults.room_references = map; else delete profile.creative_defaults.room_references;
      const { errors } = validateProfile(profile, { gymDir: brandDir(gym) });
      if (errors.length) return json(res, 400, { error: errors[0] });
      writeWhole(pf, JSON.stringify(profile, null, 2) + "\n");
      return json(res, 200, { ok: true, room_references: map });
    }
    const rrm = p.match(/^\/api\/client\/([^/]+)\/room-reference$/);
    if (rrm && req.method === "POST") {
      const gym = rrm[1];
      if (!okSlug(gym) || !existsSync(join(brandDir(gym), "gym-profile.json"))) return json(res, 400, { error: "bad gym" });
      const { path: want } = await readBody(req);
      if (want != null && !cleanPhotos(gym).some((x) => x.path === want)) return json(res, 400, { error: "the room reference must be one of the cleaned photos" });
      const pf = join(brandDir(gym), "gym-profile.json"), profile = readJsonFile(pf) || {};
      (profile.creative_defaults ||= {}).room_reference = want || null;
      const { errors } = validateProfile(profile, { gymDir: brandDir(gym) });
      if (errors.length) return json(res, 400, { error: errors[0] });
      writeWhole(pf, JSON.stringify(profile, null, 2) + "\n");
      return json(res, 200, { ok: true, room_reference: profile.creative_defaults.room_reference });
    }
    // /api/client/{gym}/video… — presenter videos (presenter-video.mjs): who presents (the gym's own choice; nothing is made
    // until it is set), the scripts — the owner's own is kept at once, a drafted one waits for him — and his sample
    // scripts, which the drafter follows. GET the lot; POST /presenter { gender, age?, look? } | { clear: true };
    // POST /script { lines, offer }; PUT /script/{id} { status, lines, reason }; POST /draft { offer, audience?, count }
    // (one text call: the owner's click); POST /sample { text, note? }; PUT /sample/{id} { retired, reason }. No video is made here.
    // The closing line (2026-11-14) is one sentence for every gym: POST /closing { text }. Pain points are this gym's own,
    // by the offer's words: POST /pains { offer, text } (the owner's, kept at once); POST /pains/suggest { offer, audience?,
    // count } (one text call: the owner's click; drafts); PUT /pains/{id} { offer, status, text, reason }.
    // POST /video/script/{id}/propose — the edit a script needs, proposed by the agent (one text call, the owner's click).
    // Nothing is saved: the owner approves it, edits it first, or writes his own (PUT /script/{id} { lines }).
    const vpm = p.match(/^\/api\/client\/([^/]+)\/video\/script\/([\w-]+)\/propose$/);
    if (vpm && req.method === "POST") {
      const [, gym, id] = vpm;
      if (!okSlug(gym) || !existsSync(join(brandDir(gym), "gym-profile.json"))) return json(res, 400, { error: "bad gym" });
      try { const r = await proposeEdit({ brandDir: brandDir(gym), id, libraryDir: VIDEO_LIBRARY_DIR }); return json(res, 200, { proposal: { id, lines: r.lines, changed: r.changed, note: r.note, problems: r.problems } }); }
      catch (e) { return json(res, 400, { error: scrubTokens(plainGemini(e)) }); }
    }
    // POST /video/sheets/{id}/propose — the same for a white-paper script (2026-11-19): the smallest edit that mends it, checked in
    // code, never touching the sheet about limited places (that sheet is the owner's word). Nothing is saved.
    const vsm = p.match(/^\/api\/client\/([^/]+)\/video\/sheets\/([\w-]+)\/propose$/);
    if (vsm && req.method === "POST") {
      const [, gym, id] = vsm;
      if (!okSlug(gym) || !existsSync(join(brandDir(gym), "gym-profile.json"))) return json(res, 400, { error: "bad gym" });
      try { const r = await proposeSheetEdit({ brandDir: brandDir(gym), id, libraryDir: VIDEO_LIBRARY_DIR }); return json(res, 200, { proposal: { id, sheets: r.sheets, changed: r.changed, note: r.note, problems: r.problems, yours: r.yours } }); }
      catch (e) { return json(res, 400, { error: scrubTokens(plainGemini(e)) }); }
    }
    // How a word is said, for every gym ("Quay" is "kee"): POST /said { word, say } — an empty say takes the word off the list.
    // White-paper scripts (2026-11-15; paper-video.mjs) — the words on the sheets of a silent video, their own kind of script:
    // POST /sheets { sheets, offer } (the owner's own, kept at once); POST /sheets/draft { offer, audience?, count, facts? }
    // (one or two text calls: the owner's click; drafts); PUT /sheets/{id} { status, sheets, reason }.
    const vdm = p.match(/^\/api\/client\/([^/]+)\/video(?:\/(presenter|script|draft|sample|facts|closing|pains|said|plain|sheets)(?:\/([\w-]+))?)?$/);
    if (vdm) {
      const [, gym, what, x1] = vdm;
      if (!okSlug(gym) || !existsSync(join(brandDir(gym), "gym-profile.json"))) return json(res, 400, { error: "bad gym" });
      const dir = brandDir(gym), pf = join(dir, "gym-profile.json"), profile = readJsonFile(pf) || {};
      // Samples are one library for every gym (2026-11-12); one pasted under a gym before joins it the first time it is looked at.
      // What an offer includes (the facts a script may state) is this gym's own, by the offer's words.
      const view = () => { const d = readScripts(dir), prof = readJsonFile(pf) || {}, areas = prof.creative_defaults?.locations?.length ? prof.creative_defaults.locations : [""];
        adoptSamples(VIDEO_LIBRARY_DIR, listClients().map((c) => brandDir(c.gym)));
        const closing = closingLine(VIDEO_LIBRARY_DIR), room = knownKit(dir), kit = room || VIDEO_KIT;
        // Filmed with exercises, the same script: the move the agent picks for each cut (by the script's id, so it is what a run films) and what that adds.
        const active = (x, cost) => { const mv = movesFor(x, { kit, closing }), n = mv.filter((m) => m?.m.kind === "move").length, extra = n * MOVE_LEAD; /* a move: its clip and the turn before the line (MOVE_LEAD seconds in all), and its end picture; one more picture for the presenter */ return { moves: mv.map((m) => (m ? { label: moveLabel(m), kind: m.m.kind } : null)), seconds: cost.seconds + extra, usd: Math.round((cost.usd + extra * USD_PER_SECOND + VIDEO_USD_PER_IMAGE * (1 + n)) * 100) / 100 }; };
        return { presenter: presenterOf(prof), genders: PRESENTER_GENDERS, kit: { room, moves: VIDEO_MOVES.map((m) => ({ name: m.name, kind: m.kind, kit: m.kit, here: !m.kit.length || m.kit.some((k) => kit.includes(k)) })) }, scripts: d.scripts.map((x) => ({ ...x, cost: (({ seconds, images, usd }) => ({ seconds, images, usd }))(scriptCost(x, areas)), active: x.status === "retired" ? null : active(x, scriptCost(x, areas)), problems: x.status === "retired" ? [] : scriptIssues(x, { profile: prof, closing, gymDir: dir }), joined: filmedLines(x.lines, closing).length < x.lines.length })), samples: readSamples(VIDEO_LIBRARY_DIR).samples, facts: Object.values(d.facts),
          sheet_scripts: d.sheets.map((x) => ({ ...x, scarcity: scarcityOf(x, videoFactsFor(dir, x.offer)), cost: (({ seconds, images, usd }) => ({ seconds, images, usd }))(sheetCost(x, areas)), problems: x.status === "retired" ? [] : sheetIssues(x, { profile: prof, closing, gymDir: dir }) })),
          pains: readPains(dir), closing: { text: closing, standing: closing === CLOSING_LINE }, said: saidAs(VIDEO_LIBRARY_DIR).map((x) => ({ word: x.word, say: x.say })), plain: (({ never, fine }) => ({ never: never.map((x) => ({ word: x.word, say: x.say, standing: x.standing })), fine, long: LONG_SYLLABLES }))(plainWords(VIDEO_LIBRARY_DIR)), ffmpeg: hasFfmpeg(), room: !!(prof.creative_defaults?.room_reference || cleanPhotos(gym).some((x) => !x.people)), limits: { sheets: SHEETS, sheet_words: SHEET_WORDS, lines: SCRIPT_LINES, words: SCRIPT_LINE_WORDS, max_videos: MAX_VIDEOS, facts: FACT_LIMITS, pains: PAIN_LIMITS }, usd_per_second: USD_PER_SECOND, locations: areas.filter(Boolean) }; };
      try {
        if (!what && req.method === "GET") return json(res, 200, view());
        if (req.method !== "POST" && req.method !== "PUT") return json(res, 405, { error: "method not allowed" });
        const body = await readBody(req);
        if (what === "presenter" && req.method === "POST") {
          const next = body.clear === true ? null : { gender: body.gender, ...(body.age != null && body.age !== "" ? { age: Number(body.age) } : {}), ...(typeof body.look === "string" && body.look.trim() ? { look: body.look.trim() } : {}) };
          const errs = presenterProblems(next); if (errs.length) return json(res, 400, { error: errs[0] });
          if (next) (profile.creative_defaults ||= {}).presenter = next; else if (profile.creative_defaults) delete profile.creative_defaults.presenter;
          const { errors } = validateProfile(profile, { gymDir: dir }); if (errors.length) return json(res, 400, { error: errors[0] });
          writeWhole(pf, JSON.stringify(profile, null, 2) + "\n"); return json(res, 200, view());
        }
        const closing = closingLine(VIDEO_LIBRARY_DIR);
        if (what === "script" && req.method === "POST" && !x1) { addScript(dir, { lines: body.lines, offer: body.offer, source: "owner" }, { profile, closing }); return json(res, 200, view()); }
        if (what === "script" && req.method === "PUT" && x1) {
          // An edit that swaps a phrase for another is offered back as a rule for this gym (2026-11-22): the owner's click keeps it, nothing is saved by itself.
          const was = Array.isArray(body.lines) ? readScripts(dir).scripts.find((x) => x.id === x1)?.lines || [] : [];
          decideScript(dir, x1, { status: body.status, lines: body.lines, reason: body.reason }, { profile, closing });
          return json(res, 200, { ...view(), suggest_rules: Array.isArray(body.lines) ? wordingSuggestions(was, body.lines, profile).map((r) => ({ ...r, spoken: false })) : [] });
        }
        if (what === "sheets" && req.method === "POST" && !x1) { addSheetScript(dir, { sheets: body.sheets, offer: body.offer, source: "owner" }, { profile, closing }); return json(res, 200, view()); }
        if (what === "sheets" && req.method === "POST" && x1 === "draft") {
          const count = body.count ?? 3; if (!Number.isInteger(count) || count < 1 || count > 6) return json(res, 400, { error: "how many scripts to draft must be 1 to 6" });
          // The facts typed with the request are saved for this offer first (checked; a refusal drafts nothing): they are the only ground for a sheet about limited places.
          if (body.facts != null) { if (!Array.isArray(body.facts)) return json(res, 400, { error: "the facts are a list, one to a line" }); setFacts(dir, body.offer, body.facts, { profile }); }
          const d = await draftSheetScripts({ brandDir: dir, libraryDir: VIDEO_LIBRARY_DIR, offer: body.offer, audience: typeof body.audience === "string" && body.audience.trim() ? body.audience.trim() : null, count, pain: typeof body.pain === "string" && body.pain.trim() ? body.pain : null });
          return json(res, 200, { ...view(), drafted: { paper: true, added: d.added.map((x) => x.id), dropped: d.dropped, sources: d.sources, theme: d.theme } });
        }
        if (what === "sheets" && req.method === "PUT" && x1) {
          const was = Array.isArray(body.sheets) ? readSheetScripts(dir).find((x) => x.id === x1)?.sheets || [] : [];
          decideSheetScript(dir, x1, { status: body.status, sheets: body.sheets, reason: body.reason, scarcity_ok: body.scarcity_ok === true }, { profile, closing });
          return json(res, 200, { ...view(), suggest_rules: Array.isArray(body.sheets) ? wordingSuggestions(was, body.sheets, profile).map((r) => ({ ...r, spoken: false })) : [] });
        }
        if (what === "closing" && req.method === "POST" && !x1) { setClosing(VIDEO_LIBRARY_DIR, body.text); return json(res, 200, view()); }
        if (what === "said" && req.method === "POST" && !x1) { setSaid(VIDEO_LIBRARY_DIR, body.word, body.say); return json(res, 200, view()); }
        // Plain words, for every gym (2026-11-15: third-grade reading and below): POST /plain { word, say } — never used, with what to say instead; { word, fine: true } — a long word that is fine; { word, remove: true } — off the list.
        if (what === "plain" && req.method === "POST" && !x1) { setPlain(VIDEO_LIBRARY_DIR, body.word, { say: body.say, fine: body.fine === true, remove: body.remove === true }); return json(res, 200, view()); }
        if (what === "pains" && req.method === "POST" && !x1) { addPain(dir, body.offer, body.text, { profile, source: "owner" }); return json(res, 200, view()); }
        if (what === "pains" && req.method === "POST" && x1 === "suggest") {
          const count = body.count ?? 6; if (!Number.isInteger(count) || count < 1 || count > 8) return json(res, 400, { error: "how many pain points to suggest must be 1 to 8" });
          const d = await suggestPains({ brandDir: dir, libraryDir: VIDEO_LIBRARY_DIR, offer: body.offer, audience: typeof body.audience === "string" && body.audience.trim() ? body.audience.trim() : null, count });
          return json(res, 200, { ...view(), suggested: { added: d.added.map((x) => x.id), dropped: d.dropped, sources: d.sources } });
        }
        if (what === "pains" && req.method === "PUT" && x1) { decidePain(dir, body.offer, x1, { status: body.status, text: body.text, reason: body.reason }, { profile }); return json(res, 200, view()); }
        if (what === "draft" && req.method === "POST") {
          const count = body.count ?? 3; if (!Number.isInteger(count) || count < 1 || count > 6) return json(res, 400, { error: "how many scripts to draft must be 1 to 6" });
          // The facts typed with the request are saved for this offer first (checked; a refusal drafts nothing), then the drafter is given them.
          if (body.facts != null) { if (!Array.isArray(body.facts)) return json(res, 400, { error: "the facts are a list, one to a line" }); setFacts(dir, body.offer, body.facts, { profile }); }
          // `style`: a sample's id — every draft of the round in that one style; without it the round is spread across the styles.
          const d = await draftScripts({ brandDir: dir, libraryDir: VIDEO_LIBRARY_DIR, offer: body.offer, audience: typeof body.audience === "string" && body.audience.trim() ? body.audience.trim() : null, count, style: typeof body.style === "string" && body.style ? body.style : null, pain: typeof body.pain === "string" && body.pain.trim() ? body.pain : null });
          return json(res, 200, { ...view(), drafted: { added: d.added.map((x) => x.id), dropped: d.dropped, sources: d.sources, styles: d.styles, theme: d.theme } });
        }
        // A sample is a style (2026-11-14): pasted, it is read at once for how it is built (one text call; a reading that fails leaves the sample on file, unread, to be read again from its card).
        if (what === "sample" && req.method === "POST" && !x1) {
          adoptSamples(VIDEO_LIBRARY_DIR, listClients().map((c) => brandDir(c.gym))); const row = addSample(VIDEO_LIBRARY_DIR, body.text, { note: body.note || null, gym });
          let unread = null; try { await readStyle({ libDir: VIDEO_LIBRARY_DIR, id: row.id }); } catch (e) { unread = scrubTokens(plainGemini(e)); }
          return json(res, 200, { ...view(), ...(unread ? { style_unread: unread } : {}) });
        }
        // PUT /sample/{id}: { name } its style's name (the owner's) · { read: true } read its style again · { retired, reason }.
        if (what === "sample" && req.method === "PUT" && x1) {
          if (typeof body.name === "string") nameStyle(VIDEO_LIBRARY_DIR, x1, body.name);
          else if (body.read === true) await readStyle({ libDir: VIDEO_LIBRARY_DIR, id: x1 });
          else decideSample(VIDEO_LIBRARY_DIR, x1, { retired: body.retired, reason: body.reason });
          return json(res, 200, view());
        }
        if (what === "facts" && req.method === "POST" && !x1) { setFacts(dir, body.offer, body.items, { profile }); return json(res, 200, view()); }
        // POST /facts/suggest { offer }: facts the samples state, for the owner to tick the ones true of this gym (one text call; nothing is saved).
        if (what === "facts" && req.method === "POST" && x1 === "suggest") { const r = await suggestFacts({ brandDir: dir, libraryDir: VIDEO_LIBRARY_DIR, offer: body.offer }); return json(res, 200, { suggestions: r.suggestions, dropped: r.dropped, offer: String(body.offer).trim() }); }
        return json(res, 404, { error: "not found" });
      } catch (e) { return json(res, e.duplicate ? 409 : 400, { error: scrubTokens(plainGemini(e)) }); } // a Google error is said in plain words
    }
    // /api/client/{gym}/cards… — what goes on a text-led card (cards.mjs): the gym's Google reviews, word for word, and the
    // statements and timelines the owner has kept. GET the lot; POST /review a pasted one; PUT /review/{id} its excerpt
    // (whole sentences only) or retire it; POST /google/find and /google/pull (the Places key in .env; Google returns five
    // at most); POST /words the owner's own statement or timeline; PUT /words/{kind}/{id} keep, edit, put back, retire;
    // POST /draft (one text call, the owner's click) and POST /preview (one card rendered, no image call).
    const cdm = p.match(/^\/api\/client\/([^/]+)\/cards(?:\/(review|google\/find|google\/pull|words|draft|preview)(?:\/([\w-]+))?(?:\/([\w-]+))?)?$/);
    if (cdm) {
      const [, gym, what, x1, x2] = cdm;
      if (!okSlug(gym) || !existsSync(join(brandDir(gym), "gym-profile.json"))) return json(res, 400, { error: "bad gym" });
      const dir = brandDir(gym), profile = readJsonFile(join(dir, "gym-profile.json")) || {};
      const view = () => { const rv = readReviews(dir), w = readWords(dir); return { reviews: rv.reviews.map((r) => reviewView(r, profile)), place: rv.place, pulled: rv.pulled, statements: w.statements, timelines: w.timelines, has_key: !!placesKey(), kinds: CARD_KINDS, limits: { min_stars: MIN_STARS, excerpt: EXCERPT_LIMIT, statement: STATEMENT_LIMIT, max_cards: MAX_CARDS }, palettes: Object.keys(loadCards().palettes), search: [profile.display_name, profile.locations?.[0]?.address].filter(Boolean).join(", ") }; };
      try {
        if (!what && req.method === "GET") return json(res, 200, view());
        if (req.method !== "POST" && req.method !== "PUT") return json(res, 405, { error: "method not allowed" });
        const body = await readBody(req);
        if (what === "review" && req.method === "POST") { const r = addReview(dir, { author: body.author, rating: Number(body.rating), text: body.text, url: body.url || null, date: body.date || null, source: "pasted" }, { profile }); return json(res, 200, { ok: true, review: r, ...view() }); }
        if (what === "review" && req.method === "PUT" && x1) { const r = editReview(dir, x1, { excerpt: body.excerpt, retired: body.retired, reason: body.reason }, { profile }); return json(res, 200, { ok: true, review: r, ...view() }); }
        if (what === "google/find" && req.method === "POST") { if (!placesKey()) return json(res, 409, { error: "no Google Places key yet: add GOOGLE_PLACES_KEY to .env, or paste the reviews" }); return json(res, 200, { ok: true, places: await findPlace(String(body.query || "").slice(0, 200)) }); }
        if (what === "google/pull" && req.method === "POST") { if (!placesKey()) return json(res, 409, { error: "no Google Places key yet: add GOOGLE_PLACES_KEY to .env, or paste the reviews" }); const r = await pullGoogleReviews(dir, { placeId: body.place_id || null, profile }); return json(res, 200, { ok: true, pull: r, ...view() }); }
        if (what === "words" && req.method === "POST") { const row = body.kind === "timeline" ? addTimeline(dir, body.timeline || {}, { source: "owner", profile }) : addStatement(dir, body.text, { source: "owner", profile }); return json(res, 200, { ok: true, row, ...view() }); }
        if (what === "words" && req.method === "PUT" && x1 && x2) {
          const flat = (r) => (r ? (x1 === "statement" ? [r.text] : [r.title, ...(r.steps || []).flatMap((st) => [st.heading, st.line])]) : []);
          const was = flat((x1 === "statement" ? readWords(dir).statements : readWords(dir).timelines).find((r) => r.id === x2) || null);
          const row = decideWords(dir, x1, x2, { status: body.status, reason: body.reason, text: body.text, timeline: body.timeline }, { profile });
          // An edit to a card's words is offered back as a rule too (2026-11-28); bold marks are not words.
          const plain = (list) => list.map((t) => (t == null ? null : String(t).replace(/\*\*/g, "")));
          const suggest_rules = body.text != null || body.timeline != null ? adWordSuggestions(plain(was), plain(flat(row)), profile, { offer: row.offer || "", areas: profile.creative_defaults?.locations || [] }).map((r) => ({ ...r, spoken: false, touches: ruleTouches(gym, r.avoid) })) : [];
          return json(res, 200, { ok: true, row, ...view(), suggest_rules });
        }
        if (what === "draft" && req.method === "POST") {
          if (!["statement", "timeline"].includes(body.kind)) return json(res, 400, { error: "kind must be statement or timeline" });
          const count = Number.isInteger(body.count) ? body.count : 6;
          const r = await draftCardWords({ brandDir: dir, kind: body.kind, offer: body.offer, audience: typeof body.audience === "string" && body.audience.trim() ? body.audience.trim() : null, count });
          return json(res, 200, { ok: true, drafted: r.added.length, dropped: r.dropped, calls: r.calls, ...view() });
        }
        if (what === "preview" && req.method === "POST") {
          const rv = readReviews(dir), w = readWords(dir), id = String(body.id || "");
          const src = body.kind === "review" ? rv.reviews.find((r) => r.id === id) : body.kind === "statement" ? w.statements.find((s) => s.id === id) : body.kind === "timeline" ? w.timelines.find((t) => t.id === id) : null;
          if (!src) return json(res, 404, { error: "no such card" });
          const content = body.kind === "review" ? { excerpt: typeof body.excerpt === "string" && body.excerpt.trim() ? body.excerpt.trim() : src.excerpt, author: src.author, rating: src.rating } : body.kind === "statement" ? { text: src.text } : { title: src.title, steps: src.steps };
          const offer = typeof body.offer === "string" && body.offer.trim() ? body.offer.trim() : (body.kind === "timeline" ? `${src.duration.replace(/^(\d+) (\w)/, (m, n, c) => `${n} ${c.toUpperCase()}`)} Programme` : "6 Week Programme");
          const location = typeof body.location === "string" && body.location.trim() ? body.location.trim() : (profile.creative_defaults?.locations?.[0] || "YOUR AREA");
          const ratio = body.ratio === "9x16" ? "9x16" : "4x5", palette = loadCards().palettes[body.palette] ? body.palette : "k-navy-cream";
          browserP ||= launchBrowser();
          const job = queue.then(async () => renderCard(await browserP, { kind: body.kind, content, location, offer, palette, ratio }));
          queue = job.catch(() => {});
          const r = await job;
          return json(res, 200, { ok: r.ok, failures: r.failures, image: `data:image/png;base64,${r.png.toString("base64")}`, sizes: r.report?.sizes || null });
        }
        return json(res, 404, { error: "not found" });
      } catch (e) { return json(res, e.duplicate ? 409 : 400, { error: e.message }); }
    }
    // /api/client/{gym}/mix { mix } — the gym's default mix of formats, in shares that sum to 100 (Ad defaults, or the
    // Review Data page's "Use this mix"). The owner's click; a suggestion is never saved by itself.
    const mxm = p.match(/^\/api\/client\/([^/]+)\/mix$/);
    if (mxm && req.method === "POST") {
      const gym = mxm[1];
      if (!okSlug(gym) || !existsSync(join(brandDir(gym), "gym-profile.json"))) return json(res, 400, { error: "bad gym" });
      const { mix } = await readBody(req);
      const bad = mixProblems(mix);
      if (bad.length) return json(res, 400, { error: bad[0], errors: bad });
      const pf = join(brandDir(gym), "gym-profile.json"), profile = readJsonFile(pf) || {};
      const cd = (profile.creative_defaults ||= {});
      cd.mix = Object.fromEntries(Object.keys(SCENE_FORMATS).filter((f) => mix[f] > 0).map((f) => [f, mix[f]]));
      delete cd.format; // the mix says it now
      const { errors } = validateProfile(profile, { gymDir: brandDir(gym) });
      if (errors.length) return json(res, 400, { error: errors[0] });
      writeWhole(pf, JSON.stringify(profile, null, 2) + "\n");
      return json(res, 200, { ok: true, mix: cd.mix });
    }
    const ckm = p.match(/^\/api\/client\/([^/]+)\/clean\/(keep|discard)$/);
    if (ckm && req.method === "POST") {
      const [, gym, act] = ckm;
      if (!okSlug(gym) || !existsSync(brandDir(gym))) return json(res, 400, { error: "bad gym" });
      try { const body = await readBody(req); return json(res, 200, act === "keep" ? keepFlagged(gym, body.id) : discardClean(gym, body.name)); }
      catch (e) { return json(res, e.status || 400, { error: e.message }); }
    }

    // /api/client/{gym}/instagram · /instagram/accept — the Instagram reading, and filing the ticked photos.
    const igm = p.match(/^\/api\/client\/([^/]+)\/instagram(\/accept)?$/);
    if (igm) {
      const [, gym, accept] = igm;
      if (!okSlug(gym) || !existsSync(join(brandDir(gym), "gym-profile.json"))) return json(res, 400, { error: "bad gym" });
      if (!accept && req.method === "GET") return json(res, 200, instagramView(gym));
      if (accept && req.method === "POST") {
        try { return json(res, 200, { ...acceptInstagram(gym, await readBody(req)), ...instagramView(gym) }); }
        catch (e) { return json(res, e.status || 400, { error: e.message }); }
      }
    }

    // /api/client/{gym}/wording — the gym's own "say this, not that" rules (2026-11-22; brand_lock.voice.say_instead).
    // GET lists them; POST { avoid, say, spoken } adds one — the owner's click, from the Brand page or from an edit the
    // page offered back as a rule. The whole list is edited on Brand & photography with the rest of the profile.
    // /api/client/{gym}/pins — GET: the pins saved, and (?history=1) every pin the ad account's own ad sets target, dropped
    // points included (read-only on Meta). POST { lat, lng | place_key, place_name, radius_km, label, callout, always }: one
    // more pin, saved with the others (2026-11-22).
    const pnm = p.match(/^\/api\/client\/([^/]+)\/pins$/);
    if (pnm) {
      const gym = pnm[1], pf = join(brandDir(gym), "gym-profile.json");
      if (!okSlug(gym) || !existsSync(pf)) return json(res, 400, { error: "bad gym" });
      const profile = readJsonFile(pf) || {}, saved = () => profile.targeting_defaults?.geo?.radius_pins || [];
      if (req.method === "GET") {
        if (!url.searchParams.get("history")) return json(res, 200, { pins: saved() });
        const cfg = metaConfig({ gym });
        if (!cfg.token || !profile.meta_assets?.ad_account_id) return json(res, 200, { pins: saved(), history: [], why: "the Meta link is not set up: type the point instead" });
        try { return json(res, 200, { pins: saved(), history: await graphClient({ config: cfg }).historyPins(profile.meta_assets.ad_account_id) }); }
        catch (e) { return json(res, 200, { pins: saved(), history: [], why: scrubTokens(e.message) }); }
      }
      if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
      const b = await readBody(req), n = (v) => (v === null || v === undefined || v === "" ? NaN : Number(v));
      let index; try { index = addPinTo(profile, { label: b.label, lat: n(b.lat), lng: n(b.lng), place_key: b.place_key, place_name: b.place_name, radius_km: b.radius_km, location_types: b.location_types, callout: b.callout, always: b.always === true, source: b.source === "account-history" ? "account-history" : "owner" }); }
      catch (e) { return json(res, 400, { error: e.message }); }
      const { errors, warnings } = validateProfile(profile, { gymDir: brandDir(gym) }); if (errors.length) return json(res, 400, { error: errors[0] });
      writeWhole(pf, JSON.stringify(profile, null, 2) + "\n");
      return json(res, 200, { index, pins: saved(), warnings: warnings.filter((w) => /pin/.test(w)) });
    }

    const wdm = p.match(/^\/api\/client\/([^/]+)\/wording$/);
    if (wdm) {
      const gym = wdm[1], pf = join(brandDir(gym), "gym-profile.json");
      if (!okSlug(gym) || !existsSync(pf)) return json(res, 400, { error: "bad gym" });
      const profile = readJsonFile(pf) || {};
      if (req.method === "GET") return json(res, 200, { rules: sayInstead(profile) });
      if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
      const body = await readBody(req);
      try { addSayInstead(profile, { avoid: body.avoid, say: body.say, spoken: body.spoken === true }); } catch (e) { return json(res, 400, { error: e.message }); }
      const { errors } = validateProfile(profile, { gymDir: brandDir(gym) }); if (errors.length) return json(res, 400, { error: errors[0] });
      writeWhole(pf, JSON.stringify(profile, null, 2) + "\n");
      return json(res, 200, { rules: sayInstead(profile) });
    }

    // /api/client/{gym}/coaches — a gym's real coaches and their sample videos (2026-11-17; coach-look.mjs).
    //   GET → the view. PUT /sample/{name} (raw bytes: a video or a still; kept as it is, frames pulled; no call).
    //   POST /presents { presents: invented | coaches } · POST /uniform { words, logo } · POST /coach { name, note }
    //   PUT /coach/{id} { consent { face, voice, by } } | { on, reason } | { samples[] } | { voice } | { start, on, reason }
    // Reading the samples is the run `coach-read` (the owner's click).
    // The raw-footage editor, stage 1 (2026-11-19; footage-editor.mjs): a shoot is a script and the files it was filmed as.
    //   GET /footage — the gym's shoots; POST /footage { title, script, folder? } — a new one (the folder is read where it is)
    //   GET /footage/{id} — the shoot with its cutting sheet; PUT /footage/{id} { title | script | folder } or the owner's
    //   choice on the sheet { line, take | pictures | drop } | { order }; PUT /footage/{id}/file/{name} — a file dropped in (raw bytes).
    // Listening to the files is the run `footage-read` (the owner's click). Nothing here cuts a video: that is stage 2.
    // POST /footage/{id}/match — the script's B-roll notes matched to what the clips show (one text call: the owner's click;
    // a listening run does it by itself when it ends). A thing no clip shows is flagged, never filled.
    const ftx = p.match(/^\/api\/client\/([^/]+)\/footage\/([a-z0-9][a-z0-9-]{2,60})\/match$/);
    if (ftx && req.method === "POST") {
      const [, gym, id] = ftx;
      if (!okSlug(gym) || !existsSync(join(brandDir(gym), "gym-profile.json"))) return json(res, 400, { error: "bad gym" });
      try { const body = await readBody(req); const r = await matchFootage({ gymDir: brandDir(gym), id, force: body.again === true }); return json(res, 200, { ...footageView(gym, id), matched: { calls: r.calls } }); }
      catch (e) { return json(res, /^no such shoot/.test(e.message) ? 404 : 400, { error: scrubTokens(plainGemini(e)) }); }
    }
    // POST /footage/{id}/effects { graphic: i | cutaway: i, off } | { closer: true | false } — the owner leaves one thing of the effects plan out, or puts it back
    // (footage-effects.mjs: the plan keeps it, switched off; the next cut with effects follows). Planning and cutting are the run `footage-effects`.
    const fte = p.match(/^\/api\/client\/([^/]+)\/footage\/([a-z0-9][a-z0-9-]{2,60})\/effects$/);
    if (fte && req.method === "POST") {
      const [, gym, id] = fte;
      if (!okSlug(gym) || !existsSync(join(brandDir(gym), "gym-profile.json"))) return json(res, 400, { error: "bad gym" });
      try {
        const body = await readBody(req), view = footageView(gym, id);
        if (view.cutting) return json(res, 409, { error: "this shoot's video is being cut now: wait for it to end, or stop it" });
        const which = ["graphic", "cutaway"].filter((k) => Number.isInteger(body[k]));
        if (typeof body.closer === "boolean" && !which.length) setEffect(brandDir(gym), id, { closer: body.closer });
        else if (which.length === 1 && typeof body.off === "boolean") setEffect(brandDir(gym), id, { [which[0]]: body[which[0]], off: body.off });
        else return json(res, 400, { error: "say which graphic or cutaway, and whether it is left out" });
        return json(res, 200, footageView(gym, id));
      } catch (e) { return json(res, /^no such shoot/.test(e.message) ? 404 : 400, { error: e.message }); }
    }
    // POST /footage/{id}/ad { cut, offer, location, audience? } — a finished cut becomes a video ad of the gym, in a batch of its own
    // (footage-video.mjs: the file as it is, marked real footage, never run). The offer and the area are the owner's words.
    const fta = p.match(/^\/api\/client\/([^/]+)\/footage\/([a-z0-9][a-z0-9-]{2,60})\/ad$/);
    if (fta && req.method === "POST") {
      const [, gym, id] = fta;
      if (!okSlug(gym) || !existsSync(join(brandDir(gym), "gym-profile.json"))) return json(res, 400, { error: "bad gym" });
      try {
        const body = await readBody(req), dir = brandDir(gym), shoot = readFootageShoot(dir, id), cut = listCuts(dir, id).find((c) => c.name === body.cut);
        if (!cut) return json(res, 404, { error: "that cut is not on file: cut the video first" });
        const offer = typeof body.offer === "string" ? body.offer.trim() : "", location = typeof body.location === "string" ? body.location.trim() : "", audience = typeof body.audience === "string" && body.audience.trim() ? body.audience.trim() : null;
        if (!offer || !location) return json(res, 400, { error: "say the offer and the area this advert is for: they are your words, never filled in" });
        const day = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10), slug = shoot.title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 36) || "shoot";
        let batchId = `${day}-footage-${slug}`, k = 2; while (existsSync(briefPath(gym, batchId)) || existsSync(join(dir, "outputs", batchId))) batchId = `${day}-footage-${slug}-${k++}`;
        const r = addFootageBatch({ brandDir: dir, batchId, offer, locations: [location], audience, videos: [{ file: join(dir, "footage", id, "cuts", `${cut.name}.mp4`), title: shoot.title, words: cut.lines.map((l) => l.said), poster_at: Math.min(1.5, cut.seconds / 2), source: `footage/${id}/${cut.name}` }] });
        try { recordUse(dir, offer); } catch {}
        return json(res, 200, { ok: true, batch: r.batch_id, ads: r.ads });
      } catch (e) { return json(res, /^no such shoot/.test(e.message) ? 404 : 400, { error: e.message }); }
    }
    // ── Finished videos added from the page (2026-11-24) ──
    // The owner drops finished videos — the gym's own cuts, or members' testimonials — on Generate Creatives; before, they
    // went in by hand. GET /videos/held — the videos waiting, each with what stops it from being an ad of either kind, the
    // words to start from (the last batch's, his to change) and the areas the gym has used; PUT /videos/held/{name} — one
    // file, raw bytes (told by its first bytes; a MOV re-wrapped as MP4, nothing re-encoded; the same content never twice);
    // DELETE /videos/held/{id} — off the list, to _trash; POST /videos/add { ids, kind, offer, locations, audience?,
    // titles?, consent? } — the ticked videos as ONE new batch of ads (footage-video.mjs → addHeld). No model, no spend.
    // /api/client/{gym}/instagram/videos — the gym's own Instagram videos (instagram-videos.mjs, 2026-12-18): GET ?offer=&audience=
    // (sorted for that offer when given); PUT …/{id}/file — the owner's file for a post Instagram gave no download for
    // (raw bytes; a MOV re-wrapped, nothing re-encoded); POST …/choose { offer, id, choice: in | out | null } — his one click.
    const igv = p.match(/^\/api\/client\/([^/]+)\/instagram\/videos(?:\/(choose)|\/(ig-[\w-]{1,80})\/file)?$/);
    if (igv) {
      const [, gym, choose, vid] = igv;
      if (!okSlug(gym) || !existsSync(join(brandDir(gym), "gym-profile.json"))) return json(res, 400, { error: "bad gym" });
      const q = (k) => String(url.searchParams.get(k) || "").trim().slice(0, 120);
      try {
        if (!choose && !vid && req.method === "GET") return json(res, 200, igVideosView(gym, { offer: q("offer"), audience: q("audience") }));
        if (vid && req.method === "PUT") {
          if (!hasFfmpeg()) return json(res, 409, { error: "videos need ffmpeg on this Mac: run `brew install ffmpeg` once in Terminal" });
          if ([...runs.values()].some((r) => !r.done && r.gym === gym && /^instagram-videos-/.test(r.kind))) return json(res, 409, { error: "the Instagram videos are being read now: wait for it to end, or stop it" });
          let buf; try { buf = await readRaw(req, IGV_MAX_BYTES); } catch (e) { return json(res, e.status || 400, { error: e.message }); }
          let name = ""; try { name = decodeURIComponent(String(req.headers["x-original-name"] || "")); } catch {}
          dropVideoFile(brandDir(gym), vid, buf, { name });
          return json(res, 200, igVideosView(gym, { offer: q("offer"), audience: q("audience") }));
        }
        if (choose && req.method === "POST") {
          const body = await readBody(req), offer = String(body.offer || "").trim();
          chooseVideo(brandDir(gym), { offer, id: String(body.id || ""), choice: body.choice ?? null });
          return json(res, 200, igVideosView(gym, { offer, audience: String(body.audience || "").trim() }));
        }
      } catch (e) { return json(res, 400, { error: e.message }); }
    }
    const hvm = p.match(/^\/api\/client\/([^/]+)\/videos\/(held|add)(?:\/([^/]{1,200}))?$/);
    if (hvm) {
      const [, gym, what, last] = hvm;
      if (!okSlug(gym) || !existsSync(join(brandDir(gym), "gym-profile.json"))) return json(res, 400, { error: "bad gym" });
      const dir = brandDir(gym);
      const view = (extra = {}) => { const words = listBatches(gym)[0]?.words || {};
        return { videos: heldVideos(dir).map(({ file, ...v }) => ({ ...v, poster: v.poster ? `/files/brands/${gym}/${HELD_DIR}/${v.poster}` : null })), ffmpeg: hasFfmpeg(), kinds: FOOTAGE_KINDS,
          limits: { videos: FOOTAGE_LIMITS.videos, mb: Math.round(HELD_LIMITS.bytes / 1048576), seconds: FOOTAGE_LIMITS.seconds, width: { real: FOOTAGE_LIMITS.long_side, testimonial: FOOTAGE_LIMITS.testimonial_long_side } },
          words: { offer: words.offer || "", locations: words.locations || [], audience: words.audience || "" }, used_locations: usedLocations(gym), ...extra }; };
      try {
        if (what === "held" && !last && req.method === "GET") return json(res, 200, view());
        if (what === "held" && last && req.method === "PUT") {
          if (!hasFfmpeg()) return json(res, 409, { error: "adding videos needs ffmpeg on this Mac: run `brew install ffmpeg` once in Terminal" });
          let buf; try { buf = await readRaw(req, HELD_LIMITS.bytes); } catch (e) { return json(res, e.status || 400, { error: e.message }); }
          let name = last; try { name = decodeURIComponent(String(req.headers["x-original-name"] || last)); } catch {}
          const r = holdVideo(dir, name, buf);
          return json(res, 200, view({ held: r.video.id, already: r.already }));
        }
        if (what === "held" && last && req.method === "DELETE") { dropHeld(dir, last); return json(res, 200, view()); }
        if (what === "add" && !last && req.method === "POST") {
          const body = await readBody(req), str = (v) => (typeof v === "string" ? v.trim() : "");
          const offer = str(body.offer), locations = (Array.isArray(body.locations) ? body.locations : []).map(str).filter(Boolean), audience = str(body.audience) || null, kind = FOOTAGE_KINDS.includes(body.kind) ? body.kind : null;
          if (!kind) return json(res, 400, { error: "say what these videos are: the gym's own videos, or members' testimonials" });
          if (!offer || !locations.length) return json(res, 400, { error: "say the offer and the area these adverts are for: they are your words, never filled in" });
          const r = addHeld({ brandDir: dir, ids: Array.isArray(body.ids) ? body.ids.map(String) : [], kind, offer, locations, audience, titles: body.titles && typeof body.titles === "object" ? body.titles : {}, consent: kind === "testimonial" ? { by: str(body.consent?.by) } : null });
          try { recordUse(dir, offer); } catch {}
          try { savePicks(gym, r.batch_id, {}); } catch {}
          return json(res, 200, { ok: true, batch: r.batch_id, ads: r.ads, videos: r.videos, kind });
        }
        return json(res, 405, { error: "method not allowed" });
      } catch (e) { return json(res, 400, { error: e.message }); }
    }
    const ftm = p.match(/^\/api\/client\/([^/]+)\/footage(?:\/([a-z0-9][a-z0-9-]{2,60})(?:\/file\/([^/]{1,160}))?)?$/);
    if (ftm) {
      const [, gym, id, fileName] = ftm;
      if (!okSlug(gym) || !existsSync(join(brandDir(gym), "gym-profile.json"))) return json(res, 400, { error: "bad gym" });
      const dir = brandDir(gym), brief = (sh) => { const sheet = buildSheet(sh); return { id: sh.id, title: sh.title, created: sh.created, folder: sh.folder, files: sh.files.length, read: sh.files.filter((x) => x.read).length, lines: sheet.counts.lines, counts: sheet.counts, can_cut: sheet.can_cut }; };
      try {
        if (!id && req.method === "GET") return json(res, 200, { shoots: listShoots(dir).map(brief), ffmpeg: hasFfmpeg(), usd_per_file: FOOTAGE_USD_PER_FILE, media: FOOTAGE_MEDIA, limits: SHOOT_LIMITS });
        if (!id && req.method === "POST") { const body = await readBody(req); const sh = addShoot(dir, { title: body.title, script: body.script, folder: typeof body.folder === "string" && body.folder.trim() ? body.folder.trim() : null }); return json(res, 200, footageView(gym, sh.id)); }
        if (id && fileName && req.method === "PUT") {
          let name; try { name = decodeURIComponent(fileName); } catch { return json(res, 400, { error: "bad file name" }); }
          let buf; try { buf = await readRaw(req, MAX_SAMPLE_BYTES); } catch (e) { return json(res, e.status || 400, { error: e.status === 413 ? "this file is over 600 MB: put it in the shoot's folder instead (the folder is read where it is, with no limit)" : e.message }); }
          try { dropFile(dir, id, name, buf); } catch (e) { return json(res, e.duplicate ? 409 : 400, { error: e.message }); }
          return json(res, 200, footageView(gym, id));
        }
        if (id && !fileName && req.method === "GET") return json(res, 200, footageView(gym, id));
        if (id && !fileName && req.method === "PUT") {
          const body = await readBody(req);
          if (body.title !== undefined || body.script !== undefined || body.folder !== undefined) editShoot(dir, id, { title: body.title, script: body.script, folder: body.folder === undefined ? undefined : typeof body.folder === "string" ? body.folder.trim() : null });
          else decideSheet(dir, id, { line: body.line ?? null, take: body.take, pictures: body.pictures, show: body.show, drop: body.drop, order: body.order, tighten: body.tighten });
          return json(res, 200, footageView(gym, id));
        }
      } catch (e) { return json(res, /^no such shoot/.test(e.message) ? 404 : 400, { error: e.message }); }
      return json(res, 405, { error: "method not allowed" });
    }
    const chm = p.match(/^\/api\/client\/([^/]+)\/coaches(?:\/(sample|presents|uniform|coach)(?:\/([\w.-]+)(?:\/(sound))?)?)?$/);
    if (chm) {
      const [, gym, what, x1, x2] = chm;
      if (!okSlug(gym) || !existsSync(join(brandDir(gym), "gym-profile.json"))) return json(res, 400, { error: "bad gym" });
      const dir = brandDir(gym);
      if (!what && req.method === "GET") return json(res, 200, coachesView(gym));
      try {
        if (what === "sample" && x1 && req.method === "PUT") {
          if (!hasFfmpeg()) return json(res, 409, { error: "sample videos need ffmpeg on this machine: run `brew install ffmpeg` once in Terminal" });
          const ext = extname(x1).toLowerCase(); if (![...COACH_VIDEO_EXT, ...COACH_STILL_EXT].includes(ext)) return json(res, 400, { error: `a sample is a video (${COACH_VIDEO_EXT.join(", ")}) or a still (${COACH_STILL_EXT.join(", ")})` });
          let buf; try { buf = await readRaw(req, MAX_SAMPLE_BYTES); } catch (e) { return json(res, e.status || 400, { error: e.status === 413 ? "this file is over 600 MB: send a shorter clip" : e.message }); }
          const tmp = mkdtempSync(join(tmpdir(), "coach-sample-")), original = (req.headers["x-original-name"] ? decodeURIComponent(String(req.headers["x-original-name"])) : x1).replace(/[^\w.\- ]/g, "_").slice(0, 120), file = join(tmp, original.toLowerCase().endsWith(ext) ? original : `${original}${ext}`);
          try { writeFileSync(file, buf); const rec = addCoachSample(dir, file); if (rec.kind === "video" && !rec.already) extractFrames(dir, rec.name, { every: 2 }); return json(res, 200, { ...coachesView(gym), added: rec.name, already: !!rec.already }); }
          finally { rmSync(tmp, { recursive: true, force: true }); }
        }
        if (req.method !== "POST" && req.method !== "PUT") return json(res, 405, { error: "method not allowed" });
        const body = await readBody(req);
        if (what === "presents" && req.method === "POST") {
          if (!PRESENTS.includes(body.presents)) return json(res, 400, { error: "who presents is the invented presenter or the gym's own coaches" });
          const pf = join(dir, "gym-profile.json"), profile = readJsonFile(pf) || {};
          (profile.creative_defaults ||= {}).presents = body.presents;
          const { errors } = validateProfile(profile, { gymDir: dir }); if (errors.length) return json(res, 400, { error: errors[0] });
          writeWhole(pf, JSON.stringify(profile, null, 2) + "\n"); return json(res, 200, coachesView(gym));
        }
        if (what === "uniform" && req.method === "POST") { setUniform(dir, { words: body.words, logo: body.logo }); return json(res, 200, coachesView(gym)); }
        if (what === "coach" && !x1 && req.method === "POST") { addCoach(dir, { name: body.name, note: body.note }); return json(res, 200, coachesView(gym)); }
        // The sound check (2026-11-22): POST …/coach/{id}/sound films one short test line (the owner's click, about six
        // seconds of video); PUT …/coach/{id} { sound: { ok } } is his yes on how the coach sounds, or its withdrawal.
        if (what === "coach" && x1 && x2 === "sound" && req.method === "POST") {
          if (!hasFfmpeg()) return json(res, 409, { error: "videos need ffmpeg on this machine: run `brew install ffmpeg` once in Terminal" });
          const prof = readJsonFile(join(dir, "gym-profile.json")) || {};
          if (body.confirm !== true) return json(res, 409, { error: "filming a test line is about six seconds of video: confirm it first" });
          try { const r = await filmSound({ gymDir: dir, id: x1, lang: gymLanguage(prof), line: typeof body.line === "string" && body.line.trim() ? body.line : null, profile: prof }); return json(res, 200, { ...coachesView(gym), filmed: r }); }
          catch (e) { return json(res, 400, { error: plainGemini(e) }); }
        }
        if (x2) return json(res, 404, { error: "not found" });
        if (what === "coach" && x1 && req.method === "PUT") {
          if (body.sound && typeof body.sound === "object") approveSound(dir, x1, gymLanguage(readJsonFile(join(dir, "gym-profile.json")) || {}), { ok: body.sound.ok !== false, note: body.sound.note });
          else if (body.consent && typeof body.consent === "object") setConsent(dir, x1, { face: body.consent.face, voice: body.consent.voice === true, by: body.consent.by, note: body.consent.note });
          else if (typeof body.on === "boolean" && typeof body.start === "string") switchStart(dir, x1, body.start, { on: body.on, reason: body.reason });
          else if (typeof body.on === "boolean") switchCoach(dir, x1, { on: body.on, reason: body.reason });
          else if (Array.isArray(body.samples)) { setSamples(dir, x1, body.samples.map(String)); buildStarts(dir); }
          else if (typeof body.voice === "string") setVoice(dir, x1, body.voice);
          else return json(res, 400, { error: "say what changes: the consent, on or off, the samples that show this coach, the voice, or a starting picture" });
          return json(res, 200, coachesView(gym));
        }
      } catch (e) { return json(res, 400, { error: scrubTokens(e.message) }); }
      return json(res, 404, { error: "not found" });
    }

    // /api/client/{gym}/assets · /asset/{kind}/{name} — the gym's own files, from the panel's drop zone.
    const am = p.match(/^\/api\/client\/([^/]+)\/(assets|asset\/([a-z]+)\/([^/]+))$/);
    if (am) {
      const [, gym, what, kind, name] = am;
      if (!okSlug(gym) || !existsSync(brandDir(gym))) return json(res, 400, { error: "bad gym" });
      if (what === "assets" && req.method === "GET") return json(res, 200, { kinds: ASSET_KINDS, assets: listAssets(gym), clean: cleanPhotos(gym), flagged: flaggedCleans(gym), rooms: ROOMS, room_references: (readJsonFile(join(brandDir(gym), "gym-profile.json")) || {}).creative_defaults?.room_references || {}, room_reference: (readJsonFile(join(brandDir(gym), "gym-profile.json")) || {}).creative_defaults?.room_reference || null, heic: hasSips(), max_bytes: MAX_ASSET_BYTES, max_clean: MAX_CLEAN_PHOTOS });
      if (kind && req.method === "PUT") {
        let buf;
        try { buf = await readRaw(req, MAX_ASSET_BYTES); } catch (e) { return json(res, e.status || 400, { error: e.message }); }
        try {
          const original = req.headers["x-original-name"] ? decodeURIComponent(String(req.headers["x-original-name"])).slice(0, 200) : null;
          const row = saveAsset(gym, kind, name, buf, original, { keepLowRes: req.headers["x-keep-low-res"] === "1" });
          return json(res, 200, { ok: true, asset: { ...row, url: `/files/brands/${gym}/brand-assets/${row.path}` } });
        } catch (e) { return json(res, e.status || 400, { error: e.message, ...(e.low_res ? { low_res: true, size: e.size, min_px: MIN_PHOTO_PX } : {}) }); }
      }
      if (kind && req.method === "DELETE") {
        try { return json(res, 200, removeAsset(gym, kind, name)); } catch (e) { return json(res, e.status || 400, { error: e.message }); }
      }
    }

    // /api/client/{gym}/scenes · /scenes/approve · /scenes/reject · /reference/{name}
    const sm = p.match(/^\/api\/client\/([^/]+)\/(scenes|scenes\/approve|scenes\/reject|scenes\/copy|reference\/([^/]+))$/);
    if (sm) {
      const [, gym, what, name] = sm;
      if (!okSlug(gym) || !existsSync(brandDir(gym))) return json(res, 400, { error: "bad gym" });
      const scenesPath = join(brandDir(gym), "scenes.json");
      // The other gyms' libraries a new gym may start from: each with its live count (its own left out).
      const siblings = () => listClients().filter((c) => c.gym !== gym).map((c) => { const st = sceneStatus(c.gym); return { gym: c.gym, name: c.display_name || c.gym, live: st.exists ? st.total : 0 }; }).filter((c) => c.live > 0);
      if (what === "scenes" && req.method === "GET") return json(res, 200, { status: sceneStatus(gym), formats: SCENE_FORMATS, drafts: sceneDrafts(gym), references: listReferences(gym), audiences: AUDIENCES, maxCount: MAX_REFRESH_COUNT, maxWords: MAX_WORDS, siblings: siblings() });
      // A new gym's first scenes from another gym's library, as drafts for approval; the people's country swapped in the words.
      if (what === "scenes/copy" && req.method === "POST") {
        const { from } = await readBody(req);
        if (!okSlug(from) || from === gym || !existsSync(join(brandDir(from), "scenes.json"))) return json(res, 400, { error: "pick another gym that has a scene library" });
        const me = readJsonFile(join(brandDir(gym), "gym-profile.json")) || {}, them = readJsonFile(join(brandDir(from), "gym-profile.json")) || {};
        const cf = countryRules(profileCountry(them)), ct = countryRules(profileCountry(me));
        try { return json(res, 200, { ok: true, ...copyScenesFrom(scenesPath, join(brandDir(from), "scenes.json"), { fromGym: from, people: { from: { name: cf.name, demonym: cf.demonym }, to: { name: ct.name, demonym: ct.demonym } } }), status: sceneStatus(gym), drafts: sceneDrafts(gym) }); }
        catch (e) { return json(res, 400, { error: e.message }); }
      }
      if (!existsSync(scenesPath) && what.startsWith("scenes/")) return json(res, 404, { error: "no scene library for this client" });
      if (what === "scenes/approve" && req.method === "POST") {
        const { ids } = await readBody(req);
        if (!Array.isArray(ids) || !ids.length || !ids.every(okSlug)) return json(res, 400, { error: "ids must list the scenes to approve" });
        try { return json(res, 200, { ok: true, ...approveScenes(scenesPath, ids) }); } catch (e) { return json(res, 400, { error: e.message }); }
      }
      if (what === "scenes/reject" && req.method === "POST") {
        const { id, reason } = await readBody(req);
        if (!okSlug(id)) return json(res, 400, { error: "id must name the scene to reject" });
        if (typeof reason !== "string" || reason.trim().length < 3) return json(res, 400, { error: "rejecting a scene needs a reason (what was wrong with it)" });
        try { return json(res, 200, { ok: true, ...rejectScene(scenesPath, id, reason) }); } catch (e) { return json(res, 400, { error: e.message }); }
      }
      // A reference image, uploaded as raw bytes. Image files only, by their first bytes; kept in the
      // client's gitignored references folder; a replaced image loses its cached reading.
      if (name && req.method === "PUT") {
        if (!REFERENCE_NAME.test(name)) return json(res, 400, { error: "the file name must be lower-case letters, digits and hyphens, ending in .png, .jpg or .webp" });
        let buf;
        try { buf = await readRaw(req, MAX_REFERENCE_BYTES); } catch (e) { return json(res, e.status || 400, { error: e.message }); }
        const kind = imageKind(buf);
        const ext = extname(name).toLowerCase().replace(".jpeg", ".jpg");
        if (!kind || `.${kind}` !== ext) return json(res, 400, { error: kind ? `this is a ${kind} file; name it .${kind}` : "not an image file (png, jpg or webp)" });
        mkdirSync(referencesDir(gym), { recursive: true });
        writeFileSync(join(referencesDir(gym), name), buf);
        rmSync(join(referencesDir(gym), `${name}.description.json`), { force: true });
        return json(res, 200, { ok: true, name, url: `/files/brands/${gym}/${REFERENCES_DIR}/${name}` });
      }
    }

    // /api/client/{gym}/export — what can be exported (each batch with ads: kept, excluded, size, ticked to begin with), the exports on file, and whether one is being made.
    // /api/client/{gym}/exports/{file}.zip — an export on file, sent as it is read from disk (a zip can be gigabytes: never held in memory).
    const exv = p.match(/^\/api\/client\/([^/]+)\/export$/);
    if (exv && req.method === "GET") {
      const gym = exv[1];
      if (!okSlug(gym) || !existsSync(brandDir(gym))) return json(res, 400, { error: "bad gym" });
      const busy = [...runs.values()].find((r) => !r.done && r.kind === "gym-export" && r.gym === gym);
      return json(res, 200, { batches: exportBatches(brandDir(gym)), exports: listExports(brandDir(gym)).map((e) => ({ ...e, url: `/api/client/${gym}/exports/${encodeURIComponent(e.file)}` })), running: busy?.id || null });
    }
    const exf = p.match(/^\/api\/client\/([^/]+)\/exports\/([^/]+)$/);
    if (exf && req.method === "GET") {
      const gym = exf[1], file = decodeURIComponent(exf[2]);
      if (!okSlug(gym) || !existsSync(brandDir(gym))) return json(res, 400, { error: "bad gym" });
      if (!/^[A-Za-z0-9._-]+\.zip$/.test(file) || file.startsWith(".")) return json(res, 400, { error: "bad file" });
      const abs = join(brandDir(gym), ZIP_EXPORTS_DIR, file);
      if (!existsSync(abs)) return json(res, 404, { error: "no export of that name" });
      res.writeHead(200, { "content-type": "application/zip", "content-length": statSync(abs).size, "content-disposition": `attachment; filename="${file}"`, "cache-control": "no-store" });
      return createReadStream(abs).pipe(res);
    }
    // /api/client/{gym}/batch/{id}/progress · /review · /picks · /publish
    // /api/client/{gym}/batch/{id}/copy — the campaign's copy: drafts (the model, one call), the owner's own, keep / exclude / edit.
    // /api/client/{gym}/batch/{id}/images.zip — every kept ad's 1:1 and 9:16 by ad set, for building the ads by hand in Ads Manager.
    const zp = p.match(/^\/api\/client\/([^/]+)\/batch\/([^/]+)\/images\.zip$/);
    if (zp && req.method === "GET") {
      const [, gym, id] = zp;
      if (!okSlug(gym) || !existsSync(brandDir(gym))) return json(res, 400, { error: "bad gym" });
      if (!okSlug(id) || !existsSync(join(outDirOf(gym, id), "batch.json"))) return json(res, 404, { error: "no finished batch of that name" });
      const z = keptImagesZip(outDirOf(gym, id), { batchId: id });
      if (!z.ads) return json(res, 409, { error: "no kept ads in this batch" });
      res.writeHead(200, { "content-type": "application/zip", "content-length": z.buffer.length, "content-disposition": `attachment; filename="${id}-images.zip"`, "cache-control": "no-store" });
      return res.end(z.buffer);
    }
    const cp = p.match(/^\/api\/client\/([^/]+)\/batch\/([^/]+)\/copy(?:\/([^/]+))?$/);
    if (cp) {
      const [, gym, id, cid] = cp;
      if (!okSlug(gym) || !existsSync(brandDir(gym))) return json(res, 400, { error: "bad gym" });
      if (!okSlug(id) || !existsSync(briefPath(gym, id))) return json(res, 404, { error: "no such batch" });
      const out = outDirOf(gym, id), dir = brandDir(gym), brief = readJsonFile(briefPath(gym, id)) || {};
      const profile = readJsonFile(join(dir, "gym-profile.json")) || {};
      const offerDoc = (() => { const od = join(dir, "offers"); if (!existsSync(od)) return null; for (const f of readdirSync(od).filter((x) => x.endsWith(".json"))) { const o = readJsonFile(join(od, f)); if (o?.name && String(o.name).toLowerCase() === String(brief.offer || "").toLowerCase()) return o; } return null; })();
      const view = (extra = {}) => json(res, 200, { ...readCopy(out), flat: flatCopies(out).map((d) => d.id), kept: keptCopies(out).map((d) => d.id), kept_headlines: keptCopies(out, "headline").map((d) => d.id), references: referencesFor(dir).length, library: { copy: liveEntries(undefined, "copy", { language: gymLanguage(profile) }).length, headline: liveEntries(undefined, "headline", { language: gymLanguage(profile) }).length, language: gymLanguage(profile) }, angles: ANGLES, max_options: MAX_OPTIONS, ...extra });
      const kindOk = (k) => COPY_KINDS.includes(k);
      try {
        if (!cid && req.method === "GET") return view();
        if (cid === "draft" && req.method === "POST") {
          const { count = 10, kind = "copy" } = await readBody(req);
          if (!Number.isInteger(count) || count < 1 || count > 20) return json(res, 400, { error: "count must be 1 to 20" });
          if (!kindOk(kind)) return json(res, 400, { error: "kind is copy or headline" });
          mkdirSync(out, { recursive: true });
          const cta = (readJsonFile(join(out, "publish-settings.json")) || {}).words?.cta, button = ctaLabel(CTA_TYPES[cta] ? cta : "SIGN_UP", gymLanguage(profile));
          // Which copy won (2026-11-11): the skeletons whose drafts earned this gym's own leads on Meta lead the next round.
          const won = {}; for (const t of gymTextRows(dir)) if (t.kind === kind && t.from && t.leads > 0) { const w = won[t.from] ||= { leads: 0, spend: 0 }; w.leads += t.leads; w.spend += t.spend || 0; }
          const r = await draftCopy({ brandDir: dir, batchDir: out, kind, offer: brief.offer, audience: brief.audience || null, locations: brief.locations || [], count, button, won });
          return view({ added: r.added.length, dropped: r.dropped, calls: r.calls, recommended: r.recommended.length, skeletons: r.skeletons });
        }
        // Line breaks for the primary texts that came as one block (one text call; the words are not touched).
        if (cid === "layout" && req.method === "POST") { const r = await relayoutCopies(out); return view({ layout: r }); }
        // The owner's one click: keep the recommended drafts of a kind.
        if (cid === "recommended" && req.method === "POST") { const { kind = "copy" } = await readBody(req); if (!kindOk(kind)) return json(res, 400, { error: "kind is copy or headline" }); const recs = keepRecommended(out, kind); return view({ kept_now: recs.map((d) => d.id) }); }
        if (!cid && req.method === "POST") { const { kind = "copy", message, headline, description } = await readBody(req); if (!kindOk(kind)) return json(res, 400, { error: "kind is copy or headline" }); mkdirSync(out, { recursive: true }); const d = addCopy(out, { kind, message, headline, description }, { offer: brief.offer, profile, offerDoc, locations: brief.locations || [] }); return view({ added: 1, draft: d, warnings: seasonWarning(d, brief.offer) }); }
        if (cid && req.method === "PUT") {
          const b = await readBody(req), was = ((readJsonFile(join(out, "copy.json")) || {}).drafts || []).find((x) => x.id === cid) || null;
          const d = decideCopy(out, cid, { status: b.status, message: b.message, headline: b.headline, description: b.description }, { offer: brief.offer, profile, offerDoc, locations: brief.locations || [] });
          // An edit that swapped a phrase for a phrase is offered back as a rule for the gym (2026-11-28), with what the rule would touch.
          const edited = was && [b.message, b.headline, b.description].some((x) => x != null);
          const suggest_rules = edited ? adWordSuggestions([b.message != null ? was.message : null, b.headline != null ? was.headline : null, b.description != null ? was.description : null], [d.message, d.headline, d.description], profile, { offer: brief.offer, areas: brief.locations || [] }).map((r) => ({ ...r, spoken: false, touches: ruleTouches(gym, r.avoid, { out, except: cid }) })) : [];
          return view({ draft: d, suggest_rules, warnings: [b.message, b.headline, b.description].some((x) => x != null) ? seasonWarning(d, brief.offer) : [] });
        }
      } catch (e) { return json(res, e.code === 190 || e.trace ? 502 : 400, { error: scrubTokens(e.message) }); }
    }
    // The central copy library (CL3): one file for every gym, read and changed from Library → Copy. GET lists every
    // entry, live and retired, with what the gyms' batches made from each (`uses`); POST adds a skeleton the owner
    // writes themselves (checked by the library's own rules: known placeholders only, Meta's lengths); PUT edits one,
    // retires it with a reason (never deleted) or restores it. The answer is always the whole listing.
    const lib = p.match(/^\/api\/library\/copy(?:\/([^/]+))?$/);
    if (lib) {
      const id = lib[1] ? decodeURIComponent(lib[1]) : null;
      const view = (extra = {}) => { const L = readCopyLibrary(); return json(res, 200, { entries: L.entries, counts: { copy: L.entries.filter((e) => !e.retired && e.kind === "copy").length, headline: L.entries.filter((e) => !e.retired && e.kind === "headline").length, retired: L.entries.filter((e) => e.retired).length, zh: L.entries.filter((e) => !e.retired && (e.language || copyLanguageOf(e.text)) === "zh").length }, uses: usesIn(BRANDS), angles: ANGLES, placeholders: LIBRARY_PLACEHOLDERS, ...extra }); };
      try {
        if (!id && req.method === "GET") return view();
        if (!id && req.method === "POST") { const { kind, text, description, angle, note } = await readBody(req); const e = addEntry(COPY_LIBRARY, { kind, text, description, angle, note }); return view({ entry: e }); }
        if (id && req.method === "PUT") {
          const b = await readBody(req);
          if (b.retired === true) return view({ entry: retireEntry(COPY_LIBRARY, id, b.reason) });
          if (b.retired === false) return view({ entry: restoreEntry(COPY_LIBRARY, id) });
          return view({ entry: editEntry(COPY_LIBRARY, id, { text: b.text, description: b.description, angle: b.angle, note: b.note }) });
        }
      } catch (e) { return json(res, 400, { error: e.message }); }
    }
    // A gym's reference into the library on request: the account's imported ads are never sent on their own (only a
    // paste is), and a paste whose reading failed can be sent again. Two text calls at most; the reference remembers its ids.
    const crl = p.match(/^\/api\/client\/([^/]+)\/copy-refs\/([^/]+)\/library$/);
    if (crl && req.method === "POST") {
      const [, gym, rid] = crl;
      if (!okSlug(gym) || !existsSync(brandDir(gym))) return json(res, 400, { error: "bad gym" });
      const dir = brandDir(gym);
      try {
        const library = await sendToLibrary(dir, decodeURIComponent(rid), { gym });
        return json(res, 200, { refs: liveRefs(dir), retired: readCopyRefs(dir).refs.filter((r) => r.retired).length, shown: referencesFor(dir).map((r) => r.id), library });
      } catch (e) { return json(res, 400, { error: scrubTokens(String(e.message || e)).replace(/key=[^&\s]+/g, "key=…").slice(0, 300) }); }
    }
    const cr = p.match(/^\/api\/client\/([^/]+)\/copy-refs(?:\/([^/]+))?$/);
    if (cr) {
      const [, gym, rid] = cr;
      if (!okSlug(gym) || !existsSync(brandDir(gym))) return json(res, 400, { error: "bad gym" });
      const dir = brandDir(gym);
      const view = (extra = {}) => json(res, 200, { refs: liveRefs(dir), retired: readCopyRefs(dir).refs.filter((r) => r.retired).length, shown: referencesFor(dir).map((r) => r.id), ...extra });
      try {
        if (!rid && req.method === "GET") return view();
        if (!rid && req.method === "POST") {
          // A pasted copy is a reference for this gym AND goes to the central library as skeletons (its primary text
          // and its headline, the parts that change swapped for placeholders, verified in code) in the same step —
          // the owner's rule (2026-09-18): every upload is reusable at once. The reference's angle and note come
          // from that reading (or from a plain reading when no skeleton could be made); a model that cannot be
          // reached leaves the note empty and says so, the reference is kept either way.
          const { message, headline, description } = await readBody(req);
          let ref = addCopyRef(dir, { message, headline, description });
          const scrub = (e) => String(e?.message || e).replace(/key=[^&\s]+/g, "key=…").slice(0, 200);
          let library = { entries: [], skipped: [] };
          try { library = await sendToLibrary(dir, ref.id, { gym }); } catch (e) { library.skipped.push({ kind: "copy", why: scrub(e) }); }
          const read = library.entries.find((e) => e.kind === "copy") || library.entries[0];
          if (read) return view({ ref: editCopyRef(dir, ref.id, { note: read.note, angle: read.angle }), library });
          try { const a = await analyseCopy({ message: ref.message, headline: ref.headline }); return view({ ref: editCopyRef(dir, ref.id, { note: a.note, angle: a.angle }), library }); }
          catch (e) { return view({ ref, library, analysis_error: scrub(e) }); }
        }
        if (rid && req.method === "PUT") { const { note, retired } = await readBody(req); return view({ ref: editCopyRef(dir, decodeURIComponent(rid), { note, retired }) }); }
      } catch (e) { return json(res, 400, { error: e.message }); }
    }
    const rv = p.match(/^\/api\/client\/([^/]+)\/batch\/([^/]+)\/(progress|review|picks|publish|results|results\/pull|drift\/take|upload-check|video\/take|video\/music|grow|add-ads|sources|sources\/update|sources\/remove|sources\/undo|stories-plan|words-plan|footage-words|testimonials|testimonials\/read|testimonials\/draft|testimonials\/name)$/);
    if (rv) {
      const [, gym, id, what] = rv;
      if (!okSlug(gym) || !existsSync(brandDir(gym))) return json(res, 400, { error: "bad gym" });
      if (!okSlug(id) || !existsSync(briefPath(gym, id))) return json(res, 404, { error: "no such batch" });
      const out = outDirOf(gym, id), dir = brandDir(gym);
      if (what === "progress" && req.method === "GET") {
        const prog = readJsonFile(join(out, "progress.json"));
        if (prog) for (const x of Object.values(prog.photos || {})) x.url = x.file ? fileUrl(gym, resolve(out, x.file)) : null;
        // A run that failed on a Google error before these were said in plain words (2026-11-14) is said so now.
        if (prog?.error && !/\(Google said: /.test(prog.error)) prog.error = plainGemini(new Error(prog.error));
        const brief = readJsonFile(briefPath(gym, id));
        return json(res, 200, { progress: prog, run: activeRun(gym, id), orphan: !activeRun(gym, id) && !!orphanBatch(gym, id), words: { offer: brief.offer, locations: brief.locations, audience: brief.audience ?? null }, made: existsSync(join(out, "batch.json")) });
      }
      // /publish — the plan for the kept ads (nothing created), the owner's settings for this batch, and what the
      // screen needs to change them: the profile's pins, the presets, the words. PUT saves settings, answers the new plan.
      if (what === "publish" && (req.method === "GET" || req.method === "PUT")) {
        if (!existsSync(join(out, "batch.json"))) return json(res, 409, { error: "the batch has no ads yet" });
        const settingsPath = join(out, "publish-settings.json");
        let settings = readJsonFile(settingsPath) || {};
        if (req.method === "PUT") {
          const body = await readBody(req);
          // Only over what the page has seen (2026-11-22): a page open since before the settings were changed elsewhere
          // (another tab, the drift's "Use Meta's figure", the agent) sent its whole old copy and wiped the change. The
          // page sends the version it loaded; a file changed since is refused, and the page reloads it.
          const seen = req.headers["x-settings-version"];
          if (seen != null && seen !== settingsVersion(settingsPath)) return json(res, 409, { error: SETTINGS_STALE, stale: true });
          const err = settingsProblem(body);
          if (err) return json(res, 400, { error: err });
          settings = { ...body, updated: new Date().toISOString() };
          writeWhole(settingsPath, JSON.stringify(settings, null, 2) + "\n");
        }
        // The Singapore identity: read from the account's own ad sets when the profile has none (GET only).
        const identity = req.method === "GET" ? await singaporeIdentityFor(gym) : null;
        const presets_import = req.method === "GET" ? await presetsAutoImport(gym) : null;
        const batch = readJsonFile(join(out, "batch.json")), presets = readPresets(dir);
        const kept = keptAds(out);
        // A callout with no pin: filled from the ad account's most-used pin before the plan is built (GET only).
        const pin_fill = req.method === "GET" ? await pinFillFor(gym, [...new Set(kept.map((a) => a.location).filter(Boolean))]) : null;
        const profile = readJsonFile(join(dir, "gym-profile.json")) || {};
        let plan;
        const library = targetingLibrary();
        try { plan = buildPlan({ profile, batch, kept, presets, settings, copies: keptCopies(out), headlines: keptCopies(out, "headline"), own: ownCopies(out), library }); } catch (e) { return json(res, 400, { error: e.message }); }
        // The first ad as it is on Facebook now, while it waits for the owner's tick (one read; GET only).
        const first_live = req.method === "GET" ? await firstAdLive(gym, dir, out, plan, profile, settings) : null;
        const lead_form_name = formNameFor(dir, profile, plan.lead_form_id);
        const form_whatsapp = plan.lead_form_id ? whatsappOf(readLeadForms(dir), plan.lead_form_id) : null;
        const readiness = publishReadiness(plan, { formName: lead_form_name, formWhatsapp: form_whatsapp });
        const thumbs = Object.fromEntries(kept.map((a) => [a.folder, { url: fileUrl(gym, join(out, a.file)), story: a.story ? fileUrl(gym, join(out, a.story)) : null }]));
        return json(res, 200, { plan, readiness, merged: batch?.imported === MERGED ? { from: (batch.merged_from || []).map((x) => x.batch || x), on_meta: !!readJsonFile(join(out, "publish.json"))?.campaign?.id } : null, lead_form_name, form_whatsapp, whatsapp: profile.meta_assets?.lead_form_whatsapp || null, upload: ((u) => (u.first && first_live ? { ...u, first: { ...u.first, live: first_live } } : u))(uploadChecks(plan, readJsonFile(join(out, "publish.json")), settings, { whatsapp: profile.meta_assets?.lead_form_whatsapp || null, formWhatsapp: !!form_whatsapp?.whatsapp })), form_swap: formSwapFor(dir, profile, plan, out), settings, settings_version: settingsVersion(settingsPath), thumbs, identity, pin_fill, presets_import, offer: batch?.offer || batch?.ads?.[0]?.words?.offer || null, pins: profile.targeting_defaults?.geo?.radius_pins || [], presets: [...liveTargeting(library).filter((e) => e.approved_on).map((e) => ({ id: `lib:${e.id}`, name: e.name, summary: summarise(e.spec), cost_per_lead: null, group: "shared", audience: e.audience, role: e.role })), ...livePresets(presets).map((p) => ({ id: p.id, name: p.name, summary: p.summary, cost_per_lead: p.stats?.cost_per_lead ?? null, group: "account", retargeting: isRetargeting(p) }))], cta: Object.fromEntries(Object.keys(CTA_TYPES).map((k) => [k, ctaLabel(k, gymLanguage(profile))])), words: { offer: batch.ads?.[0]?.words?.offer || null, audience: batch.ads?.[0]?.words?.audience || null, locations: [...new Set(batch.ads.map((a) => a.location))], areas: [...new Set(batch.ads.map((a) => a.location))].map(titleCase) }, copy: { drafts: readCopy(out).drafts, flat: flatCopies(out).map((d) => d.id), references: referencesFor(dir).length, library: { copy: liveEntries(undefined, "copy").length, headline: liveEntries(undefined, "headline").length }, max_options: MAX_OPTIONS }, published: readJsonFile(join(out, "publish.json")), room: roomFor(plan, out),
          // Testimonial videos and their own copy (2026-11-22): each video with what was read of it and its drafts; null for a batch with none.
          testimonials: (() => { const all = testimonialAds(out); if (!all.length) return null; const unread = all.filter((a) => !readTestimonialReadings(out).videos[a.id]?.reading).length; return { videos: testimonialsView(out), unread, per_video: TESTIMONIAL_COPIES, usd_read: Math.round(unread * TESTIMONIAL_USD * 100) / 100 }; })() });
      }
      // Testimonial videos (2026-11-22; testimonial-video.mjs): GET — each video with what was read of it, what is for the
      // owner to decide, and its own drafts. POST /read { confirm: { videos } } reads the ones not read yet (three small
      // calls a video; the owner's click, only when what was confirmed is what is true now). POST /draft { only? } drafts
      // five copies and five headlines for each read video that has fewer (text calls). Nothing is generated.
      if (what === "testimonials" && req.method === "GET") {
        const all = testimonialAds(out), unread = all.filter((a) => !readTestimonialReadings(out).videos[a.id]?.reading).length;
        return json(res, 200, { videos: testimonialsView(out), unread, per_video: TESTIMONIAL_COPIES, usd_read: Math.round(unread * TESTIMONIAL_USD * 100) / 100 });
      }
      // POST /testimonials/name { id, name }: the member's name as the owner spells it, through the reading and every draft of that video.
      if (what === "testimonials/name" && req.method === "POST") {
        const body = await readBody(req);
        try { const r = correctTestimonialName(out, String(body.id || ""), String(body.name ?? "")); return json(res, 200, { ok: true, ...r, videos: testimonialsView(out) }); } catch (e) { return json(res, 400, { error: e.message }); }
      }
      if ((what === "testimonials/read" || what === "testimonials/draft") && req.method === "POST") {
        const body = await readBody(req), all = testimonialAds(out);
        if (!all.length) return json(res, 409, { error: "this batch has no testimonial video" });
        try {
          if (what === "testimonials/read") {
            const unread = all.filter((a) => !readTestimonialReadings(out).videos[a.id]?.reading).length;
            if (Number(body.confirm?.videos) !== unread) return json(res, 409, { error: `${unread} video${unread === 1 ? " is" : "s are"} not read yet: confirm that number`, unread });
            const r = await readTestimonials({ batchDir: out });
            return json(res, 200, { ok: true, read: r.read.length, left: r.left, videos: testimonialsView(out) });
          }
          const only = Array.isArray(body.only) ? body.only.map(String).filter((x) => /^t-[0-9a-f]{6,}$/.test(x)) : null;
          const r = await draftTestimonialCopy({ brandDir: dir, batchDir: out, only });
          return json(res, 200, { ok: true, drafted: r.videos.reduce((t, v) => t + v.added, 0), dropped: r.videos.reduce((t, v) => t + v.dropped.length, 0), videos: testimonialsView(out) });
        } catch (e) { return json(res, 400, { error: scrubTokens(plainGemini(e)) }); }
      }
      // The owner's two checks on an upload (2026-12-01). { first: true } — he looked at the first ad in Ads Manager and it is
      // right: the ad is read back from Meta once (read-only) and what he changed by hand there is taken — a creative made
      // in Ads Manager is the ad's from now on, and a form he put on it becomes this campaign's form, confirmed, so the
      // rest are made with it. { whatsapp: true } — he set the WhatsApp number on every ad by hand; kept with the ads'
      // signature, so an ad made or remade later asks again. false takes either back. Nothing is written to Meta.
      if (what === "upload-check" && req.method === "POST") {
        const body = await readBody(req), settingsPath = join(out, "publish-settings.json"), recPath = join(out, "publish.json");
        if (!isPlainObject(body) || [body.first, body.whatsapp].filter((x) => typeof x === "boolean").length !== 1) return json(res, 400, { error: "say which check: the first ad, or the WhatsApp number on every ad" });
        const rec = readJsonFile(recPath), first = firstAdOf(rec);
        if (!first) return json(res, 409, { error: "nothing of this campaign is on Facebook yet" });
        const settings = readJsonFile(settingsPath) || {}, saveSettings = () => writeWhole(settingsPath, JSON.stringify({ ...settings, updated: new Date().toISOString() }, null, 2) + "\n");
        settings.checked = { ...(settings.checked || {}) };
        if (typeof body.whatsapp === "boolean") { if (body.whatsapp) settings.checked.whatsapp = adsSignature(rec); else delete settings.checked.whatsapp; saveSettings(); return json(res, 200, { ok: true, whatsapp: body.whatsapp }); }
        if (!body.first) { delete settings.checked.first_ad; saveSettings(); return json(res, 200, { ok: true, first: false }); }
        const profile = readJsonFile(join(dir, "gym-profile.json")) || {}, planWith = (s) => buildPlan({ library: targetingLibrary(), profile, batch: readJsonFile(join(out, "batch.json")), kept: keptAds(out), presets: readPresets(dir), settings: s, copies: keptCopies(out), headlines: keptCopies(out, "headline"), own: ownCopies(out) });
        const taken = { read: false, why: null, creative: false, form: null };
        try {
          const cfg = metaConfig({ gym });
          if (!cfg.token) throw new Error("the Meta link is not set up");
          const client = graphClient({ config: cfg }), live = await client.get(first.ad_id, { fields: "id,creative{id,asset_feed_spec{call_to_actions},object_story_spec}" });
          const form = JSON.stringify(live.creative || {}).match(/"lead_gen_form_id":"(\d+)"/)?.[1] || null, was = planWith(settings).lead_form_id || null;
          taken.read = true;
          if (form && String(form) !== String(was || "")) { settings.destination = { ...(settings.destination || {}), lead_form_id: String(form), form_confirmed: String(form) }; taken.form = { id: String(form), was: was ? String(was) : null, name: null }; }
          const planAd = planWith(settings).ads.find((a) => a.folder === first.folder) || null, r = adoptHandFix(rec, first.folder, { creative_id: live.creative?.id, form_id: form }, planAd);
          taken.creative = !!r.creative;
          if (r.changed) writeWhole(recPath, JSON.stringify(rec, null, 2));
          if (taken.form) { // the form's name and button, for the screen (best effort; through the Page's own token)
            try { const pageId = profile.meta_assets?.page_id, token = await client.pageToken(pageId), fm = await client.get(String(form), { fields: "id,name,status,thank_you_page{button_type}" }, { token }), data = readLeadForms(dir);
              (data.seen ||= {})[String(form)] = { ...(data.seen[String(form)] || {}), name: fm.name || null, status: fm.status || null, button: fm.thank_you_page?.button_type || null, number: data.seen[String(form)]?.number ?? null }; writeLeadForms(dir, data); taken.form.name = fm.name || null; } catch { /* the name stays unknown */ }
          }
        } catch (e) { taken.why = scrubTokens(String(e.message || e)).slice(0, 300); }
        settings.checked.first_ad = first.ad_id; saveSettings();
        return json(res, 200, { ok: true, first: true, taken });
      }
      if (what === "drift/take" && req.method === "POST") {
        const { kind, callout, side } = await readBody(req);
        // Targeting changed in Ads Manager (2026-11-22; targeting-drift.mjs): keep it, or put the app's back on the next create.
        if (TARGETING_KINDS.includes(kind)) {
          if (!(typeof callout === "string" && callout && callout.length <= 80) || !["meta", "app", undefined].includes(side)) return json(res, 400, { error: "say which ad set, and whose version" });
          try { return json(res, 200, side === "app" ? acknowledgeTargeting(out, { callout }) : takeTargeting(out, { kind, callout })); } catch (e) { return json(res, 400, { error: e.message }); }
        }
        if (!["campaign_name", "campaign_budget", "adset_name", "adset_budget"].includes(kind) || (callout != null && !(typeof callout === "string" && callout.length <= 80))) return json(res, 400, { error: "say which line: a kind and, for an ad set, its callout" });
        const item = (readJsonFile(join(out, "results.json"))?.drift || []).find((d) => d.kind === kind && (d.callout || null) === (callout || null));
        if (!item) return json(res, 404, { error: "that difference is not in the last pull: pull results again" });
        if (!["meta", "app", undefined].includes(side) || (side === "app" && !/budget$/.test(kind))) return json(res, 400, { error: "only a budget changed in Ads Manager can be put back" });
        const cur = (readJsonFile(join(dir, "gym-profile.json")) || {}).locale?.currency || "SGD";
        try { const r = side === "app" ? putBudgetBack(out, item, { currency: cur }) : takeMetaValue(out, item, { currency: cur }); return json(res, 200, r); } catch (e) { return json(res, 400, { error: e.message }); }
      }
      if (what === "results" && req.method === "GET") return json(res, 200, { results: readJsonFile(join(out, "results.json")), rows: batchRows(dir, id), record: readJsonFile(join(out, "publish.json")), texts: textRows(dir, id) });
      if (what === "results/pull" && req.method === "POST") {
        const rec = readJsonFile(join(out, "publish.json"));
        if (!rec?.campaign?.id) return json(res, 409, { error: "this batch has not been created on Meta yet" });
        const c = metaConfig({ gym });
        if (!c.token) return json(res, 409, { error: "the Meta link is not set up yet (Meta link page)" });
        try {
          const r = await pullResults({ client: graphClient({ config: c }), record: rec, batchDir: out });
          writeGymCsv(dir);
          const every = allRows(dir);
          return json(res, 200, { results: r, rows: batchRows(dir, id), record: rec, campaigns: campaignRows(every), adsets: adsetRows(every), texts: textRows(dir, id) });
        } catch (e) { return json(res, 502, { error: scrubTokens(e.message) }); }
      }
      if (what === "review" && req.method === "GET") return json(res, 200, { ...reviewState(gym, id), words: (({ offer, locations, audience }) => ({ offer, locations, audience: audience ?? null }))(readJsonFile(briefPath(gym, id))), run: activeRun(gym, id) });
      // Add photos to a batch that has its ads (2026-11-18): GET says what it can take; POST { add, dry } says what
      // that would cost with nothing written; POST { add, confirm { total, calls } } adds them to the plan and the
      // brief — only when what was confirmed is what is true now — and the page then starts the batch's own run,
      // which makes the new photos alone: every ad already made keeps its look, its folder and the owner's pick.
      // A batch of added videos (footage-video.mjs): its offer name and audience are changed here, with nothing to render.
      if (what === "footage-words" && req.method === "POST") {
        const body = await readBody(req);
        try { const r = setFootageWords({ brandDir: brandDir(gym), batchId: id, offer: typeof body.offer === "string" ? body.offer.trim() : undefined, audience: body.audience === undefined ? undefined : String(body.audience || "").trim() }); try { recordUse(brandDir(gym), r.now.offer); } catch {} return json(res, 200, { ok: true, ...r }); }
        catch (e) { return json(res, /^no batch/.test(e.message) ? 404 : 400, { error: e.message }); }
      }
      // More ads for a merged batch (2026-11-28; merge-batches.mjs → addPlan / addToMerged): POST { sources, dry: true }
      // says what adding comes to with nothing written; { sources, confirm: { adds } } adds them, only when what was
      // confirmed is what is true now. Nothing that is in the batch moves; the picks file is written again.
      if (what === "add-ads" && req.method === "POST") {
        const dir = brandDir(gym), brief = readJsonFile(briefPath(gym, id));
        if (!brief) return json(res, 404, { error: "no such batch" });
        if (brief.imported !== MERGED) return json(res, 409, { error: "ads from another batch are added to a merged batch only: merge this batch with the other one instead (Publish Ads → Merge batches…)" });
        const body = await readBody(req), sources = Array.isArray(body.sources) ? [...new Set(body.sources.map(String))].filter(okSlug) : [];
        let plan; try { plan = addPlan({ brandDir: dir, batchId: id, sources }); } catch (e) { return json(res, 400, { error: e.message }); }
        const busy = [id, ...sources].filter((b) => activeRun(gym, b) || orphanBatch(gym, b));
        if (busy.length) plan.problems.push(`${busy.join(", ")} ${busy.length === 1 ? "has" : "have"} a run going right now: wait for it to end, or stop it`), plan.ready = false;
        if (body.dry === true) return json(res, 200, mergeView(plan));
        if (!plan.ready) return json(res, 409, { error: plan.problems[0], ...mergeView(plan) });
        if (Number(body.confirm?.adds) !== plan.adds) return json(res, 409, { error: "what adding these ads comes to is not what was confirmed: read the numbers again and confirm", ...mergeView(plan) });
        let made; try { made = addToMerged({ brandDir: dir, batchId: id, sources }); } catch (e) { return json(res, 400, { error: e.message }); }
        savePicks(gym, id, {});
        const { dir: _d, ...said } = made;
        return json(res, 200, { ok: true, ...said });
      }
      // A merged batch and the batches its ads came from (2026-12-02; merge-batches.mjs). GET /sources — each source with
      // what Update would bring, the steps so far, what Undo would do. POST /sources/update { sources?, dry } |
      // { confirm: { changes } } · /sources/remove { source, dry } | { confirm: { ads } } · /sources/undo { dry } |
      // { confirm: { n } } — each done only when what was confirmed is what is true now. GET /stories-plan and POST
      // /words-plan { offer, audience, areas } say what the two runs (merged-stories, merged-words) would do; nothing written.
      if (["sources", "sources/update", "sources/remove", "sources/undo", "stories-plan", "words-plan"].includes(what)) {
        const dir = brandDir(gym), brief = readJsonFile(briefPath(gym, id));
        if (!brief) return json(res, 404, { error: "no such batch" });
        if (brief.imported !== MERGED) return json(res, 409, { error: "that is for a merged batch, and this is not one" });
        const from = () => [...new Set((readJsonFile(join(dir, "outputs", id, "batch.json"))?.ads || []).map((a) => a.merged?.batch).filter(Boolean))];
        const busy = (list) => { const b = [id, ...list].filter((x) => activeRun(gym, x) || orphanBatch(gym, x)); return b.length ? `${b.join(", ")} ${b.length === 1 ? "has" : "have"} a run going right now: wait for it to end, or stop it` : null; };
        const guard = (plan, list) => { const why = busy(list); if (why) { plan.problems = [...(plan.problems || []), why]; plan.ready = false; } return plan; };
        try {
          if (what === "sources" && req.method === "GET") { const v = sourcesView({ brandDir: dir, batchId: id }), st = storiesPlan({ brandDir: dir, batchId: id }); return json(res, 200, { ...v, running: activeRun(gym, id), stories: { ads: st.ads, photos: st.photos, on_file: st.on_file, stuck: st.stuck, cap: st.cap }, words: { offer: brief.offer, audience: brief.audience ?? null, locations: brief.locations || [] } }); }
          if (what === "stories-plan" && req.method === "GET") return json(res, 200, { ...storiesPlan({ brandDir: dir, batchId: id }), max_calls: MAX_CALLS_CAP, usd_per_image: VIDEO_USD_PER_IMAGE });
          if (req.method !== "POST") return json(res, 405, { error: "POST" });
          const body = await readBody(req);
          if (what === "words-plan") { const w = wordsFrom(body); if (w.error) return json(res, 400, { error: w.error }); return json(res, 200, mergeView(guard(wordsPlan({ brandDir: dir, batchId: id, ...w, check: validateInputs }), from()))); }
          if (what === "sources/update") {
            const sources = Array.isArray(body.sources) ? [...new Set(body.sources.map(String))].filter(okSlug) : null, plan = guard(updatePlan({ brandDir: dir, batchId: id, sources }), sources || from());
            if (body.dry === true) return json(res, 200, mergeView(plan));
            if (!plan.ready) return json(res, 409, { error: plan.problems[0], ...mergeView(plan) });
            if (!plan.changes) return json(res, 409, { error: "nothing has changed in the batches these ads came from", ...mergeView(plan) });
            if (Number(body.confirm?.changes) !== plan.changes) return json(res, 409, { error: "what updating comes to is not what was confirmed: read the numbers again and confirm", ...mergeView(plan) });
            const done = updateSources({ brandDir: dir, batchId: id, sources }); savePicks(gym, id, {});
            return json(res, 200, { ok: true, ...done });
          }
          if (what === "sources/remove") {
            const source = String(body.source || ""); if (!okSlug(source)) return json(res, 400, { error: "name the batch whose ads to take out" });
            const plan = guard(removePlan({ brandDir: dir, batchId: id, source }), []);
            if (body.dry === true) return json(res, 200, mergeView(plan));
            if (!plan.ready) return json(res, 409, { error: plan.problems[0], ...mergeView(plan) });
            if (Number(body.confirm?.ads) !== plan.ads) return json(res, 409, { error: "the ads to take out are not what was confirmed: read the numbers again and confirm", ...mergeView(plan) });
            const done = removeSource({ brandDir: dir, batchId: id, source }); savePicks(gym, id, {});
            return json(res, 200, { ok: true, ...done });
          }
          if (what === "sources/undo") {
            const plan = guard(undoPlan({ brandDir: dir, batchId: id }), []);
            if (body.dry === true) return json(res, 200, mergeView(plan));
            if (!plan.ready) return json(res, 409, { error: plan.problems[0], ...mergeView(plan) });
            if (Number(body.confirm?.n) !== plan.step.n) return json(res, 409, { error: "the step to undo is not the one that was confirmed: read it again and confirm", ...mergeView(plan) });
            const done = undoLast({ brandDir: dir, batchId: id }); savePicks(gym, id, {});
            return json(res, 200, { ok: true, ...done });
          }
        } catch (e) { return json(res, 400, { error: e.message }); }
        return json(res, 405, { error: "not that way" });
      }
      if (what === "grow" && (req.method === "GET" || req.method === "POST")) {
        const dir = brandDir(gym), brief = readJsonFile(briefPath(gym, id));
        if (!brief) return json(res, 404, { error: "no such batch" });
        if (brief.imported) return json(res, 409, { error: noRunWhy(brief) });
        const options = () => { const o = growOptions({ brandDir: dir, brief }); return { ...o, max_photos: MAX_PHOTOS, videos: Object.values(brief.videos || {}).some((n) => n > 0) }; };
        if (req.method === "GET") return json(res, 200, options());
        const body = await readBody(req), add = Object.fromEntries(Object.entries(body.add || {}).filter(([, n]) => n !== 0 && n != null));
        const o = options();
        if (o.why) return json(res, 409, { error: o.why });
        if (!Object.keys(add).length || Object.values(add).some((n) => !Number.isInteger(n) || n < 1)) return json(res, 400, { error: "say how many photos to add: a whole number, one or more, for at least one kind" });
        let dry; const notes = [];
        try { dry = growBatch({ brandDir: dir, brief, add, dry: true, log: (m) => notes.push(String(m).replace(/^\s*(note:|·)\s*/, "")) }); } catch (e) { return json(res, 400, { error: e.message }); }
        const n = Object.values(add).reduce((t, x) => t + x, 0), answer = { add, photos: n, total: dry.total, calls: dry.calls, max_calls: dry.brief.max_calls, notes: notes.filter((m) => !/added to the plan/.test(m)), scenes: dry.added.map((v) => ({ id: v.id, scene: v.scene_id, format: v.format || "workout" })) };
        if (body.dry === true) return json(res, 200, { ...o, ...answer });
        if (activeRun(gym, id) || orphanBatch(gym, id)) return json(res, 409, { error: "this batch is being made right now: wait for the run to end, or stop it" });
        const c = body.confirm || {};
        if (c.total !== answer.total || c.calls !== answer.calls) return json(res, 409, { error: "what adding these photos comes to is not what was confirmed: read the numbers again and confirm" });
        let grown;
        try { grown = growBatch({ brandDir: dir, brief, add, briefPath: briefPath(gym, id) }); } catch (e) { return json(res, 400, { error: e.message }); }
        return json(res, 200, { ok: true, ...answer, brief: (({ offer, locations, audience, max_calls, generated }) => ({ offer, locations, audience: audience ?? null, max_calls, generated }))(grown.brief) });
      }
      // Another track under a white-paper video (2026-12-01): the owner's choice from the music list. The track is laid
      // under the finished video in place of the one it has (the picture is not touched; nothing is filmed), for every
      // location of that script, and the batch keeps the choice, so a later run cuts the same track in — on the beat.
      if (what === "video/music" && req.method === "POST") {
        if (activeRun(gym, id) || orphanBatch(gym, id)) return json(res, 409, { error: "this batch is being made right now: wait for the run to end, or stop it" });
        const body = await readBody(req), bpath = join(out, "batch.json"), batch = readJsonFile(bpath), ad = (batch?.ads || []).find((a) => a.folder === String(body.ad || ""));
        if (!ad || ad.video?.kind !== "paper") return json(res, 400, { error: "that is not a white-paper video of this batch" });
        const key = ad.video.music?.key || ad.video.script_id;
        try { setMusicPick({ outDir: out, key, id: String(body.track || ""), libDir: VIDEO_LIBRARY_DIR }); } catch (e) { return json(res, 400, { error: e.message }); }
        const music = musicFor({ gymDir: dir, outDir: out, key, libDir: VIDEO_LIBRARY_DIR }), same = batch.ads.filter((a) => a.video?.kind === "paper" && (a.video.music?.key || a.video.script_id) === key && a.video_file && existsSync(join(out, a.video_file)));
        try { for (const a of same) { const laid = layMusic({ video: join(out, a.video_file), music }); a.video.music = { ...laid, key }; } } catch (e) { return json(res, 500, { error: `the track could not be laid under the video: ${String(e.message || e).slice(0, 200)}` }); }
        writeWhole(bpath, JSON.stringify(batch, null, 2));
        return json(res, 200, { ok: true, music: { id: music.id, title: music.title, artist: music.artist }, videos: same.length, ...reviewState(gym, id) });
      }
      if (what === "video/take" && req.method === "POST") {
        if (activeRun(gym, id) || orphanBatch(gym, id)) return json(res, 409, { error: "this batch is being made right now: wait for the run to end, or stop it" });
        const body = await readBody(req), err = videoTake(gym, id, { ad: String(body.ad || ""), line: Number(body.line), action: body.action });
        if (err) return json(res, 400, { error: err });
        return json(res, 200, { ok: true, ...reviewState(gym, id) });
      }
      if (what === "picks" && req.method === "PUT") {
        const change = await readBody(req);
        const err = savePicks(gym, id, change);
        if (err) return json(res, 400, { error: err });
        return json(res, 200, { ok: true, counts: reviewState(gym, id).counts });
      }
    }

    // /api/client/{gym}/batches/merge · /batches/unmerge — two or more finished batches as one (2026-11-22; merge-batches.mjs).
    // merge { sources, dry: true } says what it comes to with nothing written; { sources, confirm: { ads } } makes the new
    // batch, only when what was confirmed is what is true now (409 otherwise) — the sources are left as they are, each
    // marked as merged. unmerge { batch } sets a merged batch that is not on Facebook aside in outputs/_discarded (never
    // deleted) and frees the batches it was made from.
    const mgm = p.match(/^\/api\/client\/([^/]+)\/batches\/(merge|unmerge)$/);
    if (mgm && req.method === "POST") {
      const [, gym, what] = mgm;
      if (!okSlug(gym) || !existsSync(join(brandDir(gym), "gym-profile.json"))) return json(res, 400, { error: "bad gym" });
      const dir = brandDir(gym), body = await readBody(req);
      if (what === "merge") {
        // Any batches (2026-12-02): with a merged batch among them the others join it (`into` names which, when there are
        // two and neither is on Facebook); `take` { batch: "kept" } leaves a batch's ads not looked at behind; `leave` is
        // the ads the owner unticked. The confirmation names the total the batch would hold.
        const sources = Array.isArray(body.sources) ? [...new Set(body.sources.map(String))].filter(okSlug) : [];
        const take = Object.fromEntries(Object.entries(body.take && typeof body.take === "object" ? body.take : {}).filter(([k, v]) => okSlug(k) && v === "kept"));
        const leave = Array.isArray(body.leave) ? body.leave.map(String).filter((k) => /^[a-z0-9][a-z0-9-]*\/[^/]+$/.test(k)).slice(0, 400) : [], into = okSlug(String(body.into || "")) ? String(body.into) : null;
        let plan; try { plan = mergeAnyPlan({ brandDir: dir, sources, into, take, leave }); } catch (e) { return json(res, 400, { error: e.message }); }
        const busy = sources.filter((id) => activeRun(gym, id) || orphanBatch(gym, id));
        if (busy.length) plan.problems.push(`${busy.join(", ")} ${busy.length === 1 ? "is" : "are"} being made right now: wait for the run to end, or stop it`), plan.ready = false;
        const view = () => ({ ...mergeView(plan), list: (plan.list || []).map((l) => ({ ...l, url: `/files/brands/${gym}/outputs/${l.file}` })) });
        if (body.dry === true) return json(res, 200, view());
        if (!plan.ready) return json(res, 409, { error: plan.problems[0], ...view() });
        if (Number(body.confirm?.total ?? body.confirm?.ads) !== plan.total) return json(res, 409, { error: "what merging these batches comes to is not what was confirmed: read the numbers again and confirm", ...view() });
        let made; try { made = mergeAny({ brandDir: dir, sources, into, take, leave }); } catch (e) { return json(res, 400, { error: e.message }); }
        savePicks(gym, made.batch_id, {});                 // the picks file, written from the Keeps that came along
        try { recordUse(dir, made.offer); } catch {}
        const { dir: _d, ...said } = made;
        return json(res, 200, { ok: true, ...said });
      }
      const id = String(body.batch || ""), bp = okSlug(id) ? briefPath(gym, id) : null, brief = bp ? readJsonFile(bp) : null, out = join(dir, "outputs", id);
      if (!brief || brief.imported !== MERGED) return json(res, 404, { error: "that is not a merged batch" });
      if (readJsonFile(join(out, "publish.json"))?.campaign?.id) return json(res, 409, { error: "this merged batch is on Facebook already: it is not undone from here" });
      const kept = join("outputs", "_discarded", `${id}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "")}`);
      mkdirSync(join(dir, "outputs", "_discarded"), { recursive: true });
      if (existsSync(out)) { renameSync(out, join(dir, kept)); try { renameSync(bp, join(dir, kept, "brief.json")); } catch {} }
      rmSync(join(dir, "batches", id), { recursive: true, force: true });
      const freed = [];
      for (const src of brief.merged_from || []) { const sp = okSlug(src) ? briefPath(gym, src) : null, sb = sp ? readJsonFile(sp) : null; if (sb?.merged_into === id) { delete sb.merged_into; writeFileSync(sp, JSON.stringify(sb, null, 2) + "\n"); freed.push(src); } }
      return json(res, 200, { ok: true, kept, freed });
    }

    // /api/client/{gym}/batch-setup · /batch/check · /batch · /batch/{id}
    const bm = p.match(/^\/api\/client\/([^/]+)\/(batch-setup|batch|batch\/check|batch\/([^/]+))$/);
    if (bm) {
      const [, gym, what, id] = bm;
      if (!okSlug(gym) || !existsSync(brandDir(gym))) return json(res, 400, { error: "bad gym" });
      if (what === "batch-setup" && req.method === "GET") { return json(res, 200, { photos: cleanPhotos(gym).filter((x) => !x.people), scenes: sceneStatus(gym), batches: listBatches(gym), maxLocations: MAX_LOCATIONS, limits: { photos: MAX_PHOTOS, calls: MAX_CALLS_CAP }, used_locations: usedLocations(gym), wordings: readWordings(brandDir(gym)), creative_defaults: profileView(gym).creative_defaults, cards_ready: cardsAvailable(brandDir(gym), { profile: readJsonFile(join(brandDir(gym), "gym-profile.json")) || {} }), max_cards: MAX_CARDS, videos: { presenter: presenterOf(readJsonFile(join(brandDir(gym), "gym-profile.json")) || {}), presents: presentsOf(readJsonFile(join(brandDir(gym), "gym-profile.json")) || {}), coaches: readCoaches(brandDir(gym)).coaches.map((c) => ({ id: c.id, name: c.name, why: coachWhy(c), paper_why: paperWhy(c) })), kept: readyScripts(brandDir(gym), null, { profile: readJsonFile(join(brandDir(gym), "gym-profile.json")) || {}, closing: closingLine(VIDEO_LIBRARY_DIR) }).map((x) => ({ id: x.id, offer: x.offer })), needs_edit: keptScripts(brandDir(gym)).filter((x) => scriptIssues(x, { profile: readJsonFile(join(brandDir(gym), "gym-profile.json")) || {}, closing: closingLine(VIDEO_LIBRARY_DIR), gymDir: brandDir(gym) }).length).map((x) => ({ id: x.id, offer: x.offer })), drafts: readScripts(brandDir(gym)).scripts.filter((x) => x.status === "draft").map((x) => ({ id: x.id, offer: x.offer })),
        // White-paper videos have scripts of their own kind (sheets): the ones ready, the kept ones that need an edit, the drafts.
        paper: (() => { const dir = brandDir(gym), prof = readJsonFile(join(dir, "gym-profile.json")) || {}, opts = { profile: prof, closing: closingLine(VIDEO_LIBRARY_DIR), gymDir: dir }, row = (x) => ({ id: x.id, offer: x.offer }); return { kept: readySheetScripts(dir, null, opts).map(row), needs_edit: keptSheetScripts(dir).filter((x) => sheetIssues(x, opts).length).map(row), drafts: readSheetScripts(dir).filter((x) => x.status === "draft").map(row) }; })(), samples: readSamples(VIDEO_LIBRARY_DIR).samples.filter((x) => !x.retired).length, max: MAX_VIDEOS, ffmpeg: hasFfmpeg(), usd_per_second: USD_PER_SECOND }, mix: gymMix(gym), formats: Object.keys(SCENE_FORMATS), photo_ages: [...PHOTO_AGES] }); } // the ages in the photos open at 25–45 for every gym (the owner, 2026-12-02); the ad set's ages are a separate thing
      if (what === "batch/check" && req.method === "POST") { const { brief } = await readBody(req); return json(res, 200, checkBrief(gym, brief)); }
      if (what === "batch" && req.method === "POST") {
        const { brief: raw, replace = false } = await readBody(req);
        const { errors, summary, brief } = checkBrief(gym, raw); // the brief as saved: the spread resolved to must_show
        if (errors.length) return json(res, 400, { errors });
        const path = briefPath(gym, brief.batch_id);
        const prior = readJsonFile(path);
        if (prior && !replace) return json(res, 409, { errors: [`a batch called ${brief.batch_id} already exists`] });
        // A batch that already has photos may only change its words (a free re-render); anything else
        // needs a new batch, so photos are never silently regenerated or orphaned.
        if (prior && existsSync(join(brandDir(gym), "outputs", brief.batch_id, "batch.json")) && !sameExceptWords(prior, brief)) {
          return json(res, 409, { errors: ["this batch already has photos, so only its words can change — start a new batch to change photos or counts"] });
        }
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, JSON.stringify(brief, null, 2) + "\n");
        return json(res, 200, { ok: true, batch_id: brief.batch_id, summary });
      }
      // Merging (2026-11-22; merge-batches.mjs): POST /batches/merge { sources, dry } says what merging comes to with nothing
      // written; { sources, confirm: { ads } } makes the new batch — only when what was confirmed is what is true now. The
      // sources are left as they are. POST /batches/unmerge { batch } sets a merged batch aside (never deleted) and frees its sources.
      // (routed below, beside the batch routes)
      // A planned batch (a brief with no ads yet) can be discarded; one with ads never can, from here.
      if (id && req.method === "DELETE") {
        if (!okSlug(id) || !existsSync(briefPath(gym, id))) return json(res, 404, { error: "no such batch" });
        if (existsSync(join(brandDir(gym), "outputs", id, "batch.json"))) return json(res, 409, { error: "this batch has ads; it is not deleted from the panel" });
        if (activeRun(gym, id) || orphanBatch(gym, id)) return json(res, 409, { error: "this batch is being made right now: stop it first" });
        // A stopped run's photos were paid for: they are set aside, never deleted. A plan's notes alone are removed.
        const outs = join(brandDir(gym), "outputs", id), vis = join(outs, "visuals");
        const photos = existsSync(vis) ? readdirSync(vis).filter((f) => IMAGE_EXT.has(extname(f).toLowerCase())).length : 0;
        let kept = null;
        if (photos) {
          kept = join("outputs", "_discarded", `${id}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "")}`);
          mkdirSync(join(brandDir(gym), "outputs", "_discarded"), { recursive: true });
          renameSync(outs, join(brandDir(gym), kept));
        } else rmSync(outs, { recursive: true, force: true });
        rmSync(join(brandDir(gym), "batches", id), { recursive: true, force: true });
        return json(res, 200, { ok: true, photos, kept });
      }
      if (id && req.method === "GET") {
        if (!okSlug(id) || !existsSync(briefPath(gym, id))) return json(res, 404, { error: "no such batch" });
        const out = join(brandDir(gym), "outputs", id);
        const batch = readJsonFile(join(out, "batch.json"));
        return json(res, 200, {
          brief: readJsonFile(briefPath(gym, id)),
          batch: batch && { ...batch, ads: batch.ads.map((a) => ({ ...a, url: `/files/brands/${gym}/outputs/${id}/${a.file}` })) },
          gallery: existsSync(join(out, "gallery.html")) ? `/files/brands/${gym}/outputs/${id}/gallery.html` : null,
          selected: existsSync(join(out, "selections.json")),
          stories: (() => { const s = readJsonFile(join(out, "stories.json")); return s ? { ads: s.ads.length, image_calls: s.image_calls, max_calls: s.max_calls, left_out: (s.failed?.length || 0) + (s.left_out?.length || 0) } : null; })(),
          scenes: batchScenes(gym, id), // what the direction drafted for this batch (drafts until the run is confirmed)
        });
      }
    }

    // /api/client/{gym}[/offer/{slug}]
    const m = p.match(/^\/api\/client\/([^/]+)(?:\/offer\/([^/]+))?$/);
    if (m) {
      const [, gym, offerSlug] = m;
      if (!okSlug(gym) || (offerSlug && !okSlug(offerSlug))) return json(res, 400, { error: "bad slug" });
      const dir = join(BRANDS, gym);
      if (!existsSync(dir)) return json(res, 404, { error: `no client "${gym}"` });

      if (req.method === "GET") {
        if (offerSlug) {
          const o = readJsonFile(join(dir, "offers", `${offerSlug}.json`));
          return o ? json(res, 200, o) : json(res, 404, { error: "offer not found" });
        }
        return json(res, 200, profileView(gym));
      }

      if (req.method === "PUT") {
        const body = await readBody(req);
        if (offerSlug) {
          mkdirSync(join(dir, "offers"), { recursive: true });
          writeFileSync(join(dir, "offers", `${offerSlug}.json`), JSON.stringify(body, null, 2) + "\n");
        } else {
          const { errors, warnings } = validateProfile(body, { gymDir: dir });
          if (errors.length) return json(res, 400, { error: errors[0], errors, warnings });
          // A pin with a postal code and no point is placed here, so it can be targeted (said back to the page).
          const pins = await fillPinPoints(body);
          writeFileSync(join(dir, "gym-profile.json"), JSON.stringify({ ...body, schema_version: Math.max(PROFILE_SCHEMA, Number(body.schema_version) || 0) }, null, 2) + "\n");
          return json(res, 200, { ok: true, warnings: [...warnings, ...pins.warnings], placed: pins.placed, ...profileView(gym) });
        }
        return json(res, 200, { ok: true });
      }
    }

    if (p === "/api/run" && req.method === "POST") {
      const body = await readBody(req);
      const { kind } = body;
      if (!RUNNABLE[kind]) return json(res, 400, { error: `unknown command "${kind}"` });
      for (const k of ["gym", "offer", "version", "batch"]) if (body[k] && !okSlug(body[k])) return json(res, 400, { error: `bad ${k}` });
      const spec = RUNNABLE[kind];
      if (kind === "scenes-refresh") {
        // A gym without a library yet: the first refresh starts it (the owner's first approval approves it).
        if (!okSlug(body.gym) || !existsSync(join(brandDir(body.gym), "gym-profile.json"))) return json(res, 400, { error: "a refresh needs a client with a profile" });
        if (!AUDIENCES.includes(body.audience)) return json(res, 400, { error: `audience must be one of ${AUDIENCES.join(", ")}` });
        if (!Number.isInteger(body.count) || body.count < 1 || body.count > MAX_REFRESH_COUNT) return json(res, 400, { error: `count must be 1 to ${MAX_REFRESH_COUNT}` });
        if (body.words != null && (typeof body.words !== "string" || body.words.trim().length < 3 || body.words.length > MAX_WORDS)) return json(res, 400, { error: `words must describe the pictures wanted, up to ${MAX_WORDS} characters` });
        if (body.reference != null && (!REFERENCE_NAME.test(String(body.reference)) || !existsSync(join(referencesDir(body.gym), body.reference)))) return json(res, 400, { error: "reference must name an uploaded reference image" });
        // The kind of photograph the drafts are (Phase 3): workout scenes, or studio portraits.
        if (body.format != null && !SCENE_FORMATS[body.format]) return json(res, 400, { error: `format must be one of ${Object.keys(SCENE_FORMATS).join(", ")}` });
        if (body.cover != null && body.format && body.format !== "workout") return json(res, 400, { error: "cover is about exercises and equipment: it applies to workout scenes only" });
        // What the drafts must cover (2026-10-15, the Generate Creatives screen's "Draft scenes for them"): tag:value pairs from the Spread's left-out list, checked against the vocabulary.
        if (body.cover != null) {
          const bad = !Array.isArray(body.cover) || !body.cover.length || body.cover.length > 8 || body.cover.some((c) => { const [tag, value] = String(c).split(":"); return !tag || !value || (tag !== "exercise" && !SCENE_TAGS[tag]) || (tag === "exercise" ? !/^[a-z][a-z-]{1,30}$/.test(value) : !SCENE_TAGS[tag].includes(value)); });
          if (bad) return json(res, 400, { error: `cover must list 1 to 8 tag:value pairs from the scene vocabulary (exercise, ${Object.keys(SCENE_TAGS).join(", ")})` });
        }
        // From the account's results (2026-11-11): the drafter is told what the gym's own ads of this kind have done. A direction of its own.
        if (body.from_results != null && typeof body.from_results !== "boolean") return json(res, 400, { error: "from_results must be true or false" });
        if (body.from_results && (body.words != null || body.reference != null)) return json(res, 400, { error: "from the results is a direction of its own: not together with words or a reference image" });
        const run = startRun(kind, { gym: body.gym, audience: body.audience, count: body.count, words: body.words?.trim() || null, reference: body.reference || null, cover: body.cover || null, format: body.format || null, from_results: body.from_results === true });
        return json(res, 200, { id: run.id, label: run.label });
      }
      if (kind === "website-read") {
        if (!okSlug(body.gym) || !existsSync(join(brandDir(body.gym), "gym-profile.json"))) return json(res, 400, { error: "reading a website needs a client with a profile" });
        let url;
        try { if (typeof body.url !== "string" || body.url.length > 300) throw new Error("give the gym's web address (up to 300 characters)"); url = checkSiteUrl(body.url, { allowLocal: ALLOW_LOCAL_SITES }).href; }
        catch (e) { return json(res, 400, { error: e.message }); }
        const run = startRun(kind, { gym: body.gym, url });
        return json(res, 200, { id: run.id, label: run.label });
      }
      if (kind === "instagram-read") {
        if (!okSlug(body.gym) || !existsSync(join(brandDir(body.gym), "gym-profile.json"))) return json(res, 400, { error: "reading Instagram needs a client with a profile" });
        const handle = cleanHandle(body.handle);
        if (!handle) return json(res, 400, { error: "give the gym's Instagram handle (letters, digits, dots and underscores)" });
        const posts = body.posts == null ? DEFAULT_POSTS : body.posts;
        if (!Number.isInteger(posts) || posts < 25 || posts > MAX_POSTS) return json(res, 400, { error: `how many posts to read must be 25 to ${MAX_POSTS}` });
        if (!metaConfig({ gym: body.gym }).token) return json(res, 409, { error: "the Meta link is not set up yet (Meta link page): Instagram is read through it" });
        const run = startRun(kind, { gym: body.gym, handle, posts });
        return json(res, 200, { id: run.id, label: run.label });
      }
      if (kind === "instagram-videos-read" || kind === "instagram-videos-listen" || kind === "instagram-videos-batch") {
        if (!okSlug(body.gym) || !existsSync(join(brandDir(body.gym), "gym-profile.json"))) return json(res, 400, { error: "reading Instagram videos needs a client with a profile" });
        if ([...runs.values()].some((r) => !r.done && r.gym === body.gym && /^instagram-videos-/.test(r.kind))) return json(res, 409, { error: "this gym's Instagram videos are being read now: wait for it to end, or stop it" });
        if (!hasFfmpeg()) return json(res, 409, { error: "videos need ffmpeg on this Mac: run `brew install ffmpeg` once in Terminal" });
        if (kind === "instagram-videos-read") {
          const handle = cleanHandle(body.handle);
          if (!handle) return json(res, 400, { error: "give the gym's Instagram handle (letters, digits, dots and underscores)" });
          const posts = body.posts == null ? DEFAULT_POSTS : body.posts;
          if (!Number.isInteger(posts) || posts < 25 || posts > MAX_POSTS) return json(res, 400, { error: `how many posts to read must be 25 to ${MAX_POSTS}` });
          if (!metaConfig({ gym: body.gym }).token) return json(res, 409, { error: "the Meta link is not set up yet (Meta link page): Instagram is read through it" });
          const run = startRun(kind, { gym: body.gym, handle, posts });
          return json(res, 200, { id: run.id, label: run.label });
        }
        // The offer's ticked videos as a batch (Stage B): only when what was confirmed is what is true now.
        if (kind === "instagram-videos-batch") {
          const str = (v) => (typeof v === "string" ? v.trim() : "");
          // The words ride as `words` (a run's own `offer` field is a slug: the old offer files).
          const w = body.words || {}, offer = str(w.offer), audience = str(w.audience) || "", locations = (Array.isArray(w.locations) ? w.locations : []).map(str).filter(Boolean);
          if (!offer) return json(res, 400, { error: "type the offer the videos are for" });
          if (!locations.length) return json(res, 400, { error: "name at least one location: the area around the gym, never the whole country" });
          const errs = []; for (const location of locations) for (const e of validateInputs({ location, audience: audience || null, offer })) if (!errs.includes(e)) errs.push(e);
          if (errs.length) return json(res, 400, { error: errs.join("; ") });
          let rows = []; try { rows = allRows(brandDir(body.gym)); } catch {}
          const plan = igBatchPlan(brandDir(body.gym), { offer, audience, rows });
          if (!plan.add.length) return json(res, 400, { error: `no video is ticked for ${offer} and ready to be an ad: tick them on Profile → From Instagram → Videos` });
          const c = body.confirm || {};
          if (c.add !== plan.add.length || c.cut !== plan.cut.length) return json(res, 409, { error: "the videos for this offer changed since you looked: check them again", plan });
          const gym = body.gym, run = startRun(kind, { gym, offer, locations, audience }, { onDone: (r) => {
            if (r.code !== 0) return;
            const id = r.lines.map((l) => String(l.line || "").match(/^BATCH (\S+)/)?.[1]).find(Boolean);
            if (!id) return;
            try { recordUse(brandDir(gym), offer); } catch {}
            try { savePicks(gym, id, {}); } catch {}
          } });
          return json(res, 200, { id: run.id, label: run.label });
        }
        // Listening is automatic (the owner, 2026-12-18: about US$0.01 a video, no approval needed): no confirmation asked.
        const unread = igToRead(readIgVideos(brandDir(body.gym))).length, max = Math.min(unread, IGV_MAX_LISTEN);
        if (!unread) return json(res, 400, { error: "every video with a file has been listened to already: nothing to do" });
        const run = startRun(kind, { gym: body.gym, max });
        return json(res, 200, { id: run.id, label: run.label });
      }
      if (kind === "creatives-read") {
        if (!okSlug(body.gym) || !existsSync(join(brandDir(body.gym), "gym-profile.json"))) return json(res, 400, { error: "reading the creatives needs a client with a profile" });
        if (!existsSync(join(brandDir(body.gym), "account-history.json"))) return json(res, 409, { error: "no account history yet: pull the account from Meta or import an Ads Manager export first (Results)" });
        const max = body.max ?? 60;
        if (!Number.isInteger(max) || max < 1 || max > MAX_READ_CALLS) return json(res, 400, { error: `how many pictures to read must be 1 to ${MAX_READ_CALLS}` });
        const run = startRun(kind, { gym: body.gym, max });
        return json(res, 200, { id: run.id, label: run.label });
      }
      if (kind === "account-review") {
        if (!okSlug(body.gym) || !existsSync(join(brandDir(body.gym), "gym-profile.json"))) return json(res, 400, { error: "a review needs a client with a profile" });
        const max = body.max ?? 0;
        if (!Number.isInteger(max) || max < 0 || max > MAX_READ_CALLS) return json(res, 400, { error: `how many new pictures to read must be 0 to ${MAX_READ_CALLS}` });
        const run = startRun(kind, { gym: body.gym, max });
        return json(res, 200, { id: run.id, label: run.label });
      }
      if (kind === "portfolio-refresh") {
        if (!metaConfig().token) return json(res, 409, { error: "the Meta link is not set up yet (Meta link page)" });
        saveSchedule({ last_started: new Date().toISOString(), last_finished: null, last_result: "running (started by you)" });
        const run = startRun(kind, {}, { onDone: (r) => saveSchedule({ last_finished: new Date().toISOString(), last_result: r.code === 0 ? "refreshed by you" : `the refresh ended with code ${r.code}` }) });
        return json(res, 200, { id: run.id, label: run.label });
      }
      if (kind === "library-survey") {
        // One button (2026-11-12): the app decides what the survey needs — read what is unread, or pull and read — and
        // the owner confirms exactly that. What he confirmed must be what is true now, as for a create on Meta.
        const country = String(body.country || "").toUpperCase(), fresh = body.fresh === true;
        if (!/^[A-Z]{2}$/.test(country)) return json(res, 400, { error: "the country is two letters, such as SG or TW" });
        if ([...runs.values()].some((r) => !r.done && r.kind === "library-survey")) return json(res, 409, { error: "a survey is already running: stop it, or wait for it to end" });
        const plan = surveyStatus(SWIPE_DIR, { country, ours: ownNames(), fresh }).plan, c = body.confirm || {};
        if (plan.action === "none") return json(res, 400, { error: `nothing to do: ${plan.text}` });
        if (c.action !== plan.action || c.pull !== plan.pull || c.reads !== plan.reads) return json(res, 409, { error: "what is on file changed since you looked: look again and confirm what it says now", plan });
        if (plan.action === "pull" && body.tos !== true) return json(res, 400, { error: "the pull scrapes Meta's Ad Library, a grey area under Meta's terms: it runs only once the notice is agreed to" });
        if (plan.action === "pull" && !hasApify()) return json(res, 409, { error: "no APIFY_TOKEN in .env: the Ad Library cannot be pulled" });
        const run = startRun(kind, { country, fresh, pulls: plan.action === "pull" });
        return json(res, 200, { id: run.id, label: run.label, plan });
      }
      if (kind === "portfolio-numbers") {
        if (!metaConfig().token) return json(res, 409, { error: "the Meta link is not set up yet (Meta link page)" });
        saveSchedule({ numbers_started: new Date().toISOString(), numbers_finished: null, numbers_result: "running (started by you)" });
        const run = startRun(kind, {}, { onDone: (r) => saveSchedule({ numbers_finished: new Date().toISOString(), numbers_result: r.code === 0 ? "read by you" : `the read ended with code ${r.code}` }) });
        return json(res, 200, { id: run.id, label: run.label });
      }
      if (kind === "portfolio-read") {
        const max = body.max ?? 100;
        if (!Number.isInteger(max) || max < 1 || max > MAX_READ_CALLS) return json(res, 400, { error: `how many pictures to read must be 1 to ${MAX_READ_CALLS}` });
        const run = startRun(kind, { max });
        return json(res, 200, { id: run.id, label: run.label });
      }
      if (kind === "footage-read") {
        if (!okSlug(body.gym) || !existsSync(brandDir(body.gym))) return json(res, 400, { error: "bad gym" });
        let view; try { view = footageView(body.gym, body.shoot); } catch (e) { return json(res, 404, { error: e.message }); }
        if (view.reading) return json(res, 409, { error: "this shoot's files are being read now: wait for it to end, or stop it" });
        if (!hasFfmpeg()) return json(res, 409, { error: "reading footage needs ffmpeg on this machine: run `brew install ffmpeg` once in Terminal" });
        if (!view.sheet.unread) return json(res, 400, { error: view.sheet.files.length ? "every file of this shoot has been read already: nothing to do" : "this shoot has no files yet: give it the folder they are in, or drop them in" });
        if (body.confirm?.unread !== view.sheet.unread) return json(res, 409, { error: "the files changed since you looked: look again and confirm what it says now", unread: view.sheet.unread });
        const run = startRun(kind, { gym: body.gym, shoot: body.shoot });
        return json(res, 200, { id: run.id, label: run.label });
      }
      if (kind === "footage-cut") {
        if (!okSlug(body.gym) || !existsSync(brandDir(body.gym))) return json(res, 400, { error: "bad gym" });
        let view; try { view = footageView(body.gym, body.shoot); } catch (e) { return json(res, 404, { error: e.message }); }
        if (view.cutting || view.reading) return json(res, 409, { error: "this shoot is being worked on now: wait for it to end, or stop it" });
        if (!hasFfmpeg()) return json(res, 409, { error: "cutting needs ffmpeg on this machine: run `brew install ffmpeg` once in Terminal" });
        if (!view.sheet.can_cut) return json(res, 400, { error: view.sheet.unread ? "listen to every file first: the sheet is not complete" : "the sheet is not ready to cut: every line needs a take (or to be left out), and a voice-only take needs footage under it" });
        const run = startRun(kind, { gym: body.gym, shoot: body.shoot });
        return json(res, 200, { id: run.id, label: run.label });
      }
      if (kind === "footage-effects") {
        // One button: what was confirmed (whether the agent plans first — one text call — or the plan on file is used) must be what is true now.
        if (!okSlug(body.gym) || !existsSync(brandDir(body.gym))) return json(res, 400, { error: "bad gym" });
        let view; try { view = footageView(body.gym, body.shoot); } catch (e) { return json(res, 404, { error: e.message }); }
        if (view.cutting || view.reading) return json(res, 409, { error: "this shoot is being worked on now: wait for it to end, or stop it" });
        if (!hasFfmpeg()) return json(res, 409, { error: "cutting needs ffmpeg on this machine: run `brew install ffmpeg` once in Terminal" });
        if (!view.sheet.can_cut) return json(res, 400, { error: view.sheet.unread ? "listen to every file first: the sheet is not complete" : "the sheet is not ready to cut: every line needs a take (or to be left out), and a voice-only take needs footage under it" });
        if (view.effects_error) return json(res, 400, { error: view.effects_error });
        const again = body.again === true, plans = again || view.effects_plans;
        if (body.confirm?.plans !== plans) return json(res, 409, { error: "the shoot changed since you looked: look again and confirm what it says now", plans });
        const run = startRun(kind, { gym: body.gym, shoot: body.shoot, again });
        return json(res, 200, { id: run.id, label: run.label });
      }
      if (kind === "gym-export") {
        if (!okSlug(body.gym) || !existsSync(join(brandDir(body.gym), "gym-profile.json"))) return json(res, 400, { error: "an export needs a client with a profile" });
        if ([...runs.values()].some((r) => !r.done && r.kind === "gym-export" && r.gym === body.gym)) return json(res, 409, { error: "this gym's ads are being exported now: wait for it to end, or stop it" });
        const ids = Array.isArray(body.batches) ? body.batches.filter((x) => typeof x === "string") : [];
        if (!ids.length || ids.some((x) => !okSlug(x))) return json(res, 400, { error: "tick at least one batch to export" });
        if (body.all != null && typeof body.all !== "boolean") return json(res, 400, { error: "all must be true or false" });
        const plan = exportPlan(brandDir(body.gym), { batches: ids, all: body.all === true });
        if (plan.unknown.length) return json(res, 400, { error: `no batch with ads by the name: ${plan.unknown.join(", ")}` });
        if (!plan.ads) return json(res, 400, { error: body.all ? "the ticked batches have no ads" : "the ticked batches have no kept ads: tick “every ad” to export the excluded ones too" });
        const run = startRun(kind, { gym: body.gym, batches: plan.batches, all: body.all === true });
        return json(res, 200, { id: run.id, label: run.label, plan });
      }
      if (kind === "music-read") {
        const view = musicView();
        if (view.reading) return json(res, 409, { error: "the tracks are being listened to now: wait for it to end" });
        if (!view.unread) return json(res, 400, { error: view.tracks.length ? "every track in the folder has been listened to already: nothing to do" : "put the tracks in the music folder first" });
        if (body.confirm?.unread !== view.unread) return json(res, 409, { error: "the folder changed since you looked: look again and confirm what it says now", unread: view.unread });
        const run = startRun(kind, {});
        return json(res, 200, { id: run.id, label: run.label });
      }
      if (kind === "coach-read") {
        if (!okSlug(body.gym) || !existsSync(brandDir(body.gym))) return json(res, 400, { error: "bad gym" });
        const view = coachesView(body.gym);
        if (view.reading) return json(res, 409, { error: "these samples are being read now: wait for it to end" });
        if (!view.unread) return json(res, 400, { error: view.samples.length ? "every sample video has been read already: nothing to do" : "add sample videos of the coaches first" });
        if (body.confirm?.unread !== view.unread) return json(res, 409, { error: "what is on file changed since you looked: look again and confirm what it says now", unread: view.unread });
        const run = startRun(kind, { gym: body.gym }, { onDone: () => { try { buildStarts(brandDir(body.gym)); } catch { /* the reading's own log says what happened */ } } });
        return json(res, 200, { id: run.id, label: run.label });
      }
      if (kind === "photo-survey" || kind === "photo-clean") {
        if (!okSlug(body.gym) || !existsSync(brandDir(body.gym))) return json(res, 400, { error: "bad gym" });
        const photos = Array.isArray(body.photos) ? body.photos : [];
        if (!photos.length || photos.length > MAX_CLEAN_PHOTOS) return json(res, 400, { error: `choose 1 to ${MAX_CLEAN_PHOTOS} photos` });
        const kinds = new Set();
        for (const ph of photos) {
          const [kind, name] = typeof ph === "string" && ph.includes("/") ? ph.split("/") : ["facility", ph];
          if (typeof name !== "string" || !CLEAN_KINDS.has(kind) || !ASSET_FILE.test(name) || !ASSET_NAME.test(name) || ph.split("/").length > 2 || !existsSync(join(assetsDir(body.gym), kind, name))) return json(res, 400, { error: `${JSON.stringify(ph)} is not one of the premises, coach or member photos` });
          kinds.add(kind === "facility" ? "premises" : "people");
        }
        if (kinds.size > 1) return json(res, 400, { error: "clean premises photos and people photos in separate runs: cleaned premises photos become real-photo ads, cleaned people photos only a room reference" });
        const params = { gym: body.gym, photos };
        if (kind === "photo-clean") {
          const cap = body.confirm?.max_calls;
          if (!Number.isInteger(cap) || cap < photos.length || cap > MAX_CALLS_CAP) return json(res, 400, { error: `confirm the call cap for the clean-up (${photos.length}–${MAX_CALLS_CAP}: at least one call per photo)` });
          params.confirm = { max_calls: cap };
        }
        const run = startRun(kind, params);
        return json(res, 200, { id: run.id, label: run.label });
      }
      if (spec.needsBrief) {
        if (!okSlug(body.gym) || !okSlug(body.batch)) return json(res, 400, { error: "a batch run needs gym and batch" });
        const brief = readJsonFile(briefPath(body.gym, body.batch));
        if (!brief) return json(res, 404, { error: `no brief for batch ${body.batch}` });
        // Videos added as they are (footage-video.mjs): nothing to plan, run, re-render or make Stories of. Publishing is as for any batch.
        const mergedRun = kind === "merged-stories" || kind === "merged-words";
        if (mergedRun && brief.imported !== MERGED) return json(res, 409, { error: "that is for a merged batch, and this is not one" });
        if (brief.imported && !mergedRun && !["batch-publish", "batch-form-swap"].includes(kind)) return json(res, 409, { error: noRunWhy(brief) });
        // A batch that went into a merged one is published as part of it, never a second time by itself.
        if (kind === "batch-publish" && mergedInto(brandDir(body.gym), brief)) return json(res, 409, { error: `this batch was merged into ${mergedInto(brandDir(body.gym), brief)}: publish that one. To publish this one by itself, undo the merge first` });
        // A directed batch: the scenes its plan drafted are approved by this confirmation — only when
        // the ids confirmed are exactly the drafts on disk now, so what runs is what was read.
        delete body.approveScenes;
        if (kind === "batch" && brief.direction) {
          const mine = batchScenes(body.gym, body.batch), pending = mine.filter((s) => s.draft).map((s) => s.id).sort();
          if (!mine.length) return json(res, 409, { error: "plan first: the plan drafts this batch's scenes for you to read before anything is generated" });
          if (pending.length) {
            const agreed = [body.confirm?.scenes].flat().filter(Boolean).map(String).sort();
            if (JSON.stringify(agreed) !== JSON.stringify(pending)) return json(res, 409, { error: "the batch's drafted scenes differ from what was confirmed — plan again, read them, and confirm" });
            body.approveScenes = true;
          }
        }
        // A run that spends must have been confirmed against the brief as it is on disk now: the words
        // and the call cap the person agreed to are exactly what will run.
        if (spec.spends === "stories") {
          // The cap is the one number the person confirms; the words are the batch's own. Nothing runs
          // until the gallery's picks are in the batch folder.
          const cap = body.confirm?.max_calls;
          if (!Number.isInteger(cap) || cap < 0 || cap > MAX_CALLS_CAP) return json(res, 400, { error: `confirm the call cap for the Stories versions (0–${MAX_CALLS_CAP})` });
          if (!existsSync(join(brandDir(body.gym), "outputs", body.batch, "selections.json"))) return json(res, 409, { error: "no picks yet: review the batch and keep or exclude its ads first" });
          // One ad's Stories version (2026-10-07): `only` names a candidate of this batch; its photo is tried again
          // even where earlier attempts failed, and the other ads' versions are left as they are.
          if (body.only != null) {
            const b = readJsonFile(join(brandDir(body.gym), "outputs", body.batch, "batch.json"));
            if (typeof body.only !== "string" || !/^c\d{2,3}$/.test(body.only) || !(b?.ads || []).some((a) => a.candidate === body.only)) return json(res, 400, { error: "only must name one of this batch's ads (its candidate, such as c11)" });
          }
        } else if (spec.spends === "publish") {
          const c = body.confirm || {}, out = join(brandDir(body.gym), "outputs", body.batch);
          if (!existsSync(join(out, "batch.json"))) return json(res, 409, { error: "the batch has no ads yet" });
          const cfg = metaConfig({ gym: body.gym });
          if (!cfg.token) return json(res, 409, { error: "the Meta link is not set up yet (Meta link page)" });
          let plan;
          try { plan = buildPlan({ library: targetingLibrary(), profile: readJsonFile(join(brandDir(body.gym), "gym-profile.json")) || {}, batch: readJsonFile(join(out, "batch.json")), kept: keptAds(out), presets: readPresets(brandDir(body.gym)), settings: readJsonFile(join(out, "publish-settings.json")) || {}, copies: keptCopies(out), headlines: keptCopies(out, "headline"), own: ownCopies(out) }); }
          catch (e) { return json(res, 400, { error: e.message }); }
          if (!plan.ready) return json(res, 409, { error: `the plan has problems: ${plan.problems.join("; ")}` });
          const agreed = c.ads === plan.counts.ads && c.adsets === plan.counts.adsets && c.per_day === plan.budget.per_day_total;
          if (!agreed) return json(res, 409, { error: "the plan differs from what was confirmed (ads, ad sets or the day's budget) — read the Publish Ads screen again and confirm" });
          if (c.first != null && !(Number.isInteger(c.first) && c.first >= 1 && c.first <= plan.counts.ads)) return json(res, 400, { error: `"first" is a whole number of ads, 1 to ${plan.counts.ads}` });
          // Archiving the old ads a full ad set's remade ads replace is the owner's tick, and only for the number
          // the screen showed: what was confirmed must be what is true now (an archived ad can never be turned on again).
          let archive = false;
          if (c.archive != null && c.archive !== 0 && c.archive !== false) {
            const room = roomFor(plan, out, c.first ?? null);
            if (!Number.isInteger(c.archive) || c.archive !== (room?.archive || 0)) return json(res, 409, { error: `the old ads to archive are not what was confirmed (${room?.archive || 0} now): read the Publish Ads screen again and confirm` });
            archive = true;
          }
          // The ads taken out on Pick Ads that still sit in a full ad set: archived on a second tick, for the number shown.
          let archiveRemoved = false;
          if (c.archive_removed != null && c.archive_removed !== 0 && c.archive_removed !== false) {
            const room = roomFor(plan, out, c.first ?? null);
            if (!Number.isInteger(c.archive_removed) || c.archive_removed !== (room?.archive_removed || 0)) return json(res, 409, { error: `the ads you took out, to archive, are not what was confirmed (${room?.archive_removed || 0} now): read the Publish Ads screen again and confirm` });
            archiveRemoved = true;
          }
          // Always one ad first (2026-12-01): a campaign of several ads with nothing on Facebook yet makes ONE, whatever was asked;
          // the owner checks it in Ads Manager, then the next run makes the rest.
          const oneFirst = uploadChecks(plan, readJsonFile(join(out, "publish.json")), {}).one_first;
          body.confirm = { first: oneFirst ? 1 : c.first ?? null, archive, archive_removed: archiveRemoved };
        } else if (spec.spends === "merged-stories" || spec.spends === "merged-words") {
          // From inside a merged batch: what was confirmed must be what is true now, and no batch it works in may be busy.
          const dir = brandDir(body.gym), c = body.confirm || {};
          let plan, also;
          try {
            if (kind === "merged-stories") {
              if (!Number.isInteger(c.max_calls) || c.max_calls < 0 || c.max_calls > MAX_CALLS_CAP) return json(res, 400, { error: `confirm the call cap for the Stories versions (0–${MAX_CALLS_CAP})` });
              plan = storiesPlan({ brandDir: dir, batchId: body.batch }); also = plan.sources.filter((x) => !x.why).map((x) => x.id);
              if (!plan.ready) return json(res, 409, { error: "every image here that can have a Stories version has one" });
              if (c.ads !== plan.ads) return json(res, 409, { error: `the images to make Stories versions for are not what was confirmed (${plan.ads} now): read it again and confirm` });
              body.confirm = { max_calls: c.max_calls };
            } else {
              const w = wordsFrom(body.words || {}); if (w.error) return json(res, 400, { error: w.error });
              plan = wordsPlan({ brandDir: dir, batchId: body.batch, ...w, check: validateInputs }); also = plan.sources.filter((x) => x.how === "render" || x.how === "videos").map((x) => x.id);
              if (!plan.ready) return json(res, 409, { error: plan.problems[0] });
              if (c.renders !== plan.renders || c.images !== plan.images) return json(res, 409, { error: "what changing the words comes to is not what was confirmed: read it again and confirm" });
              body.words = w; try { recordUse(dir, plan.now.offer); } catch {}
            }
          } catch (e) { return json(res, 400, { error: e.message }); }
          const going = [body.batch, ...also].filter((b) => activeRun(body.gym, b) || orphanBatch(body.gym, b));
          if (going.length) return json(res, 409, { error: `${going.join(", ")} ${going.length === 1 ? "has" : "have"} a run going right now: wait for it to end, or stop it` });
          if (kind === "merged-stories") for (const b of also) { try { savePicks(body.gym, b, {}); } catch {} }    // each source's picks file, as the panel writes it
          body.also = also;
        } else if (spec.spends === "form-swap") {
          // What was confirmed must be what is true now: the form the ads are given, and which ads.
          const c = body.confirm || {}, dir = brandDir(body.gym), out = join(dir, "outputs", body.batch), profile = readJsonFile(join(dir, "gym-profile.json")) || {};
          if (!metaConfig({ gym: body.gym }).token) return json(res, 409, { error: "the Meta link is not set up yet (Meta link page)" });
          let plan;
          try { plan = buildPlan({ library: targetingLibrary(), profile, batch: readJsonFile(join(out, "batch.json")), kept: keptAds(out), presets: readPresets(dir), settings: readJsonFile(join(out, "publish-settings.json")) || {}, copies: keptCopies(out), headlines: keptCopies(out, "headline"), own: ownCopies(out) }); }
          catch (e) { return json(res, 400, { error: e.message }); }
          if (!plan.ready) return json(res, 409, { error: `the plan has problems: ${plan.problems.join("; ")}` });
          const record = readJsonFile(join(out, "publish.json"));
          if (!record?.campaign?.id) return json(res, 409, { error: "this campaign is not on Facebook yet: there is no ad to change" });
          const pre = formSwapPreview(plan, record), only = Array.isArray(c.only) && c.only.length ? c.only.map(String) : null;
          if (!pre.swap.length) return json(res, 409, { error: "no ad on Facebook differs from this campaign by its form alone: nothing to change" });
          if (String(c.to || "") !== pre.to) return json(res, 409, { error: "the campaign's form is not the one that was confirmed: read the Publish Ads screen again and confirm" });
          if (only && only.some((f) => !pre.swap.some((x) => x.folder === f))) return json(res, 409, { error: "an ad that was confirmed no longer differs by its form alone: read the Publish Ads screen again and confirm" });
          if (c.ads !== (only ? only.length : pre.swap.length)) return json(res, 409, { error: `the ads to change are not what was confirmed (${only ? only.length : pre.swap.length} now): read the Publish Ads screen again and confirm` });
          body.confirm = { only };
        } else if (spec.spends) {
          const c = body.confirm || {};
          const agreed = c.offer === brief.offer && JSON.stringify(c.locations) === JSON.stringify(brief.locations) && (c.audience ?? null) === (brief.audience ?? null) && c.max_calls === (brief.max_calls ?? brief.generated ?? 0);
          if (!agreed) return json(res, 409, { error: "the brief on disk differs from what was confirmed — review it and confirm again" });
        }
      }
      const run = startRun(kind, body);
      if ((kind === "batch" || kind === "batch-rerender") && body.gym && body.batch) {
        try { const b = readJsonFile(briefPath(body.gym, body.batch)); if (b?.offer) recordUse(brandDir(body.gym), b.offer); } catch {}
      }
      return json(res, 200, { id: run.id, label: run.label });
    }

    // Stop a run by its id (the log's Stop), or whatever is working on a batch (the Generating screen's).
    const stopM = p.match(/^\/api\/run\/([A-Za-z0-9-]+)\/stop$/);
    if (stopM && req.method === "POST") {
      const run = runs.get(stopM[1]);
      if (!run) return json(res, 404, { error: "no such run" });
      try { return json(res, 200, stopRun(run)); } catch (e) { return json(res, e.status || 400, { error: e.message }); }
    }
    const stopB = p.match(/^\/api\/client\/([^/]+)\/batch\/([^/]+)\/stop$/);
    if (stopB && req.method === "POST") {
      const [, gym, id] = stopB;
      if (!okSlug(gym) || !okSlug(id) || !existsSync(briefPath(gym, id))) return json(res, 404, { error: "no such batch" });
      try { return json(res, 200, await stopBatch(gym, id)); } catch (e) { return json(res, e.status || 400, { error: e.message }); }
    }

    // A run's state by id (2026-10-10): a page whose stream dropped asks this instead of guessing. A run the panel does
    // not know (it restarted since) is `gone` — over as far as the page is concerned; what it finished is on disk.
    const rstate = p.match(/^\/api\/run\/([A-Za-z0-9-]+)$/);
    if (rstate && req.method === "GET") {
      const run = runs.get(rstate[1]);
      if (!run) return json(res, 404, { error: "no such run: the panel has restarted since it was started, or it never existed", gone: true });
      return json(res, 200, { id: run.id, kind: run.kind, label: run.label, gym: run.gym, batch: run.batch, done: run.done, code: run.code, stopped: !!run.stopped, lines: run.lines.length });
    }
    const rm = p.match(/^\/api\/run\/([A-Za-z0-9-]+)\/stream$/);
    if (rm) {
      const run = runs.get(rm[1]);
      if (!run) return json(res, 404, { error: "no such run" });
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      for (const entry of run.lines) res.write(`data: ${JSON.stringify(entry)}\n\n`);
      if (run.done) { res.write(`event: done\ndata: ${JSON.stringify({ code: run.code })}\n\n`); return res.end(); }
      run.clients.add(res);
      req.on("close", () => run.clients.delete(res));
      return;
    }

    // Generated artefacts (galleries, swipe reviews, their images) and brand images — nothing else.
    if (p.startsWith("/files/")) {
      let rel;
      try { rel = decodeURIComponent(p.slice("/files/".length)); } catch { return json(res, 400, { error: "bad path" }); }
      const abs = allowedFile(rel);
      if (!abs) return json(res, 404, { error: "not found" });
      return sendFile(res, abs, req);
    }

    if (p === "/api/artifacts") {
      const out = [];
      for (const c of listClients()) {
        for (const v of c.outputs) {
          const g = join(BRANDS, c.gym, "outputs", v, "gallery.html");
          if (existsSync(g)) out.push({ gym: c.gym, version: v, url: `/files/brands/${c.gym}/outputs/${v}/gallery.html` });
        }
      }
      for (const niche of existsSync(SWIPE) ? readdirSync(SWIPE) : []) {
        const r = join(SWIPE, niche, "swipe-report.html");
        if (existsSync(r)) out.push({ gym: `swipe/${niche}`, version: "review", url: `/files/swipe/${niche}/swipe-report.html` });
      }
      return json(res, 200, { artifacts: out });
    }

    json(res, 404, { error: "not found" });
  } catch (e) {
    json(res, 500, { error: e.message });
  }
});

const shutdown = async () => { try { if (browserP) await (await browserP).close(); } catch {} process.exit(0); };
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// Local only. This exposes the filesystem and can spawn processes — it must never bind publicly.
const scheduleTick = () => { try { if (weeklyTick() !== "started") numbersTick(); } catch {} };
if (WEEKLY_ON) { setTimeout(scheduleTick, Number(process.env.PANEL_WEEKLY_FIRST_MS) || 90000).unref(); setInterval(scheduleTick, 3600000).unref(); }
server.listen(PORT, "127.0.0.1", () => {
  PORT = server.address().port; // --port 0 picks a free port (tests); the Host and Origin checks use the real one
  console.log(`Gym Ads control panel → http://localhost:${PORT}`);
});
