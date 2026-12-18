/**
 * meta-results.mjs — what a published batch is doing on Meta, and the table that ties every result to
 * everything the batch knew about the ad: its photo and scene, layout, style, palette, words, callout,
 * pin, ages, gender, targeting preset, budget, form, copy. The table is what the iteration loop reads.
 *
 *   outputs/{batch}/results.json   — the last pull: statuses and insights per campaign, ad set and ad
 *   brands/{gym}/results.csv       — every published ad of every batch, one row each (rebuilt on demand)
 *
 * `pullResults` is the only thing here that calls Meta (read-only: statuses, all-time and last-7-day
 * insights at ad level, the campaign's daily spend and leads for the last 30 days). Everything else
 * joins files on disk.
 */

import { readFileSync, writeFileSync, existsSync, readdirSync, renameSync, mkdirSync } from "fs";
import { join, resolve } from "path";
import { fileURLToPath } from "url";
import { parseArgs } from "util";
import { metaConfig, graphClient, scrubTokens, actId, budgetFrom, budgetUnits, dateWindow } from "./meta-api.mjs";
import { titleCase } from "./client-config.mjs";
import { audienceLabel, summarise, adsetCountries, isAbroad, readPresets } from "./meta-targeting.mjs";
import { targetingItems } from "./targeting-drift.mjs";

const readJson = (p) => { try { return JSON.parse(readFileSync(p, "utf-8")); } catch { return null; } };
const writeWhole = (p, text) => { writeFileSync(p + ".tmp", text); renameSync(p + ".tmp", p); };
const num = (v) => (v == null || v === "" ? 0 : Number(v));
const round2 = (v) => Math.round(v * 100) / 100;

/** Meta's effective statuses in words. */
export const STATUS_WORDS = {
  ACTIVE: "live", PAUSED: "paused", CAMPAIGN_PAUSED: "paused with its campaign", ADSET_PAUSED: "paused with its ad set", DELETED: "deleted", ARCHIVED: "archived",
  IN_PROCESS: "in Meta's review", WITH_ISSUES: "has issues", PENDING_REVIEW: "pending review", DISAPPROVED: "disapproved", PREAPPROVED: "pre-approved", PENDING_BILLING_INFO: "waiting for billing details",
};
export const statusWords = (s) => STATUS_WORDS[s] || (s ? String(s).toLowerCase().replace(/_/g, " ") : "unknown");

/** One insights row → the numbers we keep. `lead` is Meta's count of instant-form leads. */
export function metrics(r) {
  const act = (name) => num((r?.actions || []).find((a) => a.action_type === name)?.value);
  const spend = num(r?.spend), impressions = num(r?.impressions), clicks = num(r?.inline_link_clicks ?? r?.clicks), leads = act("lead");
  const reach = num(r?.reach), rank = (k) => (r?.[k] && r[k] !== "UNKNOWN" ? String(r[k]).toLowerCase().replace(/_/g, " ") : null);
  return {
    spend: round2(spend), impressions, reach, clicks, leads,
    cost_per_lead: leads ? round2(spend / leads) : null, ctr: impressions ? round2((clicks / impressions) * 100) : null, cpm: impressions ? round2((spend / impressions) * 1000) : null,
    frequency: r?.frequency != null ? round2(num(r.frequency)) : reach ? round2(impressions / reach) : null,
    ...(r?.quality_ranking || r?.engagement_rate_ranking || r?.conversion_rate_ranking ? { quality_ranking: rank("quality_ranking"), engagement_ranking: rank("engagement_rate_ranking"), conversion_ranking: rank("conversion_rate_ranking") } : {}),
    from: r?.date_start || null, to: r?.date_stop || null,
  };
}
const EMPTY = () => metrics(null);
/** The account's currency and time zone, from the gym's profile (the batch folder sits in brands/{gym}/outputs/). */
const localeOf = (gymDir) => { const l = readJson(join(gymDir, "gym-profile.json"))?.locale || {}; return { currency: l.currency || "SGD", timezone: l.timezone || "Asia/Singapore" }; };

/** Pull the campaign's statuses and numbers from Meta into results.json (2–5 read-only calls). Budgets come back in the
 *  account's currency's own units (NT$2,000 is "2000" on Meta, SGD 20.00 is "2000" too); the 7-day and 30-day windows
 *  run up to and including today in the account's time zone (Meta's own presets end yesterday). */
export async function pullResults({ client, record, batchDir, now = new Date().toISOString(), currency, timezone }) {
  const cid = record?.campaign?.id;
  if (!cid) throw new Error("this batch has not been created on Meta yet");
  const locale = localeOf(resolve(batchDir, "..", ".."));
  currency = currency || locale.currency; timezone = timezone || locale.timezone;
  const windows = { last_7d: dateWindow(7, { timezone, now }), daily: dateWindow(30, { timezone, now }) };
  const fields = "ad_id,adset_id,spend,impressions,reach,clicks,inline_link_clicks,actions,date_start,date_stop";
  const assetFields = "ad_id,spend,impressions,reach,clicks,inline_link_clicks,actions";
  const [campaign, adsets, ads, allTime, week, daily, bodyRows, titleRows] = await Promise.all([
    client.get(cid, { fields: "id,name,status,effective_status,daily_budget,updated_time" }),
    client.list(`${cid}/adsets`, { fields: "id,name,status,effective_status,daily_budget,targeting" }),
    client.list(`${cid}/ads`, { fields: "id,name,status,effective_status,adset_id,updated_time" }),
    client.list(`${cid}/insights`, { level: "ad", fields, date_preset: "maximum" }),
    client.list(`${cid}/insights`, { level: "ad", fields, time_range: JSON.stringify(windows.last_7d) }),
    client.list(`${cid}/insights`, { level: "campaign", fields: "spend,actions,date_start", time_increment: 1, time_range: JSON.stringify(windows.daily) }).catch(() => []),
    // Which copy wins (2026-10-11): Meta's numbers per text option — one row per ad per body, and per headline — all time.
    client.list(`${cid}/insights`, { level: "ad", fields: assetFields, date_preset: "maximum", breakdowns: "body_asset" }).catch(() => []),
    client.list(`${cid}/insights`, { level: "ad", fields: assetFields, date_preset: "maximum", breakdowns: "title_asset" }).catch(() => []),
  ]);
  const byAd = (rows) => Object.fromEntries(rows.map((r) => [r.ad_id, metrics(r)]));
  const all = byAd(allTime), last7 = byAd(week);
  const sum = (rows) => rows.reduce((t, m) => ({ spend: round2(t.spend + m.spend), impressions: t.impressions + m.impressions, reach: t.reach + m.reach, clicks: t.clicks + m.clicks, leads: t.leads + m.leads }), { spend: 0, impressions: 0, reach: 0, clicks: 0, leads: 0 });
  const finish = (s) => ({ ...s, cost_per_lead: s.leads ? round2(s.spend / s.leads) : null, ctr: s.impressions ? round2((s.clicks / s.impressions) * 100) : null });
  const out = {
    pulled: now, currency, timezone, windows,
    campaign: { id: campaign.id, name: campaign.name, status: campaign.status, effective_status: campaign.effective_status, words: statusWords(campaign.effective_status), daily_budget: budgetFrom(campaign.daily_budget, currency), all_time: finish(sum(Object.values(all))), last_7d: finish(sum(Object.values(last7))) },
    adsets: Object.fromEntries(adsets.map((s) => {
      const mine = ads.filter((a) => a.adset_id === s.id).map((a) => a.id);
      return [s.id, { id: s.id, name: s.name, status: s.status, effective_status: s.effective_status, words: statusWords(s.effective_status), daily_budget: budgetFrom(s.daily_budget, currency), ...(s.targeting ? { targeting: s.targeting } : {}), ads: mine.length, all_time: finish(sum(mine.map((id) => all[id] || EMPTY()))), last_7d: finish(sum(mine.map((id) => last7[id] || EMPTY()))) }];
    })),
    ads: Object.fromEntries(ads.map((a) => [a.id, { id: a.id, name: a.name, adset_id: a.adset_id, status: a.status, effective_status: a.effective_status, words: statusWords(a.effective_status), updated: a.updated_time || null, all_time: all[a.id] || EMPTY(), last_7d: last7[a.id] || EMPTY() }])),
    daily: daily.map((r) => ({ date: r.date_start, ...(({ spend, leads }) => ({ spend, leads }))(metrics(r)) })),
    texts: { bodies: byText(bodyRows, "body_asset"), titles: byText(titleRows, "title_asset") },
    drift: driftFrom({ record, campaign, adsets, ads, currency, presets: readPresets(resolve(batchDir, "..", "..")) }),
  };
  writeWhole(join(batchDir, "results.json"), JSON.stringify(out, null, 2) + "\n");
  return out;
}

const normText = (s) => String(s || "").replace(/\s+/g, " ").trim();
/** Meta's per-asset rows (one per ad per text) summed per distinct text, the best lead-getter first. */
function byText(rows, key) {
  const m = new Map();
  for (const r of rows || []) {
    const a = r?.[key], text = typeof a === "string" ? a : a?.text;
    if (!text) continue;
    const k = normText(text), g = m.get(k) || { text, asset_id: a?.id || null, ads: new Set(), spend: 0, impressions: 0, reach: 0, clicks: 0, leads: 0 };
    const mm = metrics(r);
    g.spend = round2(g.spend + mm.spend); g.impressions += mm.impressions; g.reach += mm.reach; g.clicks += mm.clicks; g.leads += mm.leads;
    if (r.ad_id) g.ads.add(r.ad_id);
    m.set(k, g);
  }
  return [...m.values()].map(({ ads, ...g }) => ({ ...g, ads: ads.size, cost_per_lead: g.leads ? round2(g.spend / g.leads) : null, ctr: g.impressions ? round2((g.clicks / g.impressions) * 100) : null }))
    .sort((a, b) => b.leads - a.leads || (a.cost_per_lead ?? Infinity) - (b.cost_per_lead ?? Infinity) || (b.ctr ?? 0) - (a.ctr ?? 0) || b.impressions - a.impressions);
}

/** Where Meta differs from what the app last sent (2026-10-11): an archived campaign or ad set, a name or budget changed in
 *  Ads Manager, ads gone or added by hand. The app's record is what it sent; the next create sends it again unless the
 *  setting here is changed to match. Read-only; in words, for the Publish Ads screen's On Facebook card and the CLI. */
export function driftFrom({ record, campaign, adsets, ads, currency = "SGD", presets = { presets: [] } }) {
  const items = [], rec = record || {};
  const say = (kind, text, extra = {}) => items.push({ kind, text, fixable: false, ...extra });
  const gone = (o) => [o?.status, o?.effective_status].map((x) => String(x || "").toUpperCase()).find((x) => x === "ARCHIVED" || x === "DELETED") || null;
  const money = (raw) => `${currency} ${budgetFrom(raw, currency)}`;
  if (rec.campaign?.id && campaign) {
    const g = gone(campaign);
    if (g) say("campaign_gone", `the campaign is ${g.toLowerCase()} on Meta: the next create makes a new one, with its ad sets and ads`);
    if (campaign.name && rec.campaign.name && campaign.name !== rec.campaign.name) say("campaign_name", `the campaign is named "${campaign.name}" on Meta; the app sent "${rec.campaign.name}" — the next create renames it back unless the campaign name here is changed to match`, { meta: campaign.name, app: rec.campaign.name, fixable: true });
    if (rec.campaign.daily_budget != null && campaign.daily_budget != null && Number(campaign.daily_budget) !== Number(rec.campaign.daily_budget)) say("campaign_budget", `the campaign's budget on Meta is ${money(campaign.daily_budget)} a day; the app sent ${money(rec.campaign.daily_budget)}. A create leaves Ads Manager's budget as it is until you choose`, { meta: budgetFrom(campaign.daily_budget, currency), app: budgetFrom(rec.campaign.daily_budget, currency), fixable: true, back: true });
  }
  for (const [callout, had] of Object.entries(rec.adsets || {})) {
    const live = (adsets || []).find((s) => s.id === had.id);
    if (!live) { say("adset_missing", `ad set ${callout} (${had.id}) is no longer on Meta`, { callout }); continue; }
    const g = gone(live);
    if (g) say("adset_gone", `ad set ${callout} is ${g.toLowerCase()} on Meta: the next create makes a new one and its ads again`, { callout });
    if (live.name && had.name && live.name !== had.name) say("adset_name", `ad set ${callout} is named "${live.name}" on Meta; the app sent "${had.name}" — the next create renames it back unless the ad set name here is changed to match`, { callout, meta: live.name, app: had.name, fixable: true });
    const appDaily = had.facts?.daily;
    if (appDaily != null && live.daily_budget != null && budgetFrom(live.daily_budget, currency) !== Number(appDaily)) say("adset_budget", `ad set ${callout}'s budget on Meta is ${money(live.daily_budget)} a day; the app's setting is ${currency} ${appDaily}. A create leaves Ads Manager's budget as it is until you choose`, { callout, meta: budgetFrom(live.daily_budget, currency), app: Number(appDaily), fixable: true, back: true });
    // The place, ages, gender and detailed targeting changed by hand (2026-11-22; targeting-drift.mjs).
    if (!g) for (const t of targetingItems(callout, had, live.targeting, presets)) items.push(t);
  }
  const recorded = new Set([...Object.values(rec.ads || {}), ...(rec.superseded || [])].map((a) => a.id).filter(Boolean));
  const liveIds = new Set((ads || []).map((a) => a.id));
  const missing = Object.values(rec.ads || {}).filter((a) => a.id && !liveIds.has(a.id)).length;
  const extra = (ads || []).filter((a) => !recorded.has(a.id)).length;
  if (missing) say("ads_missing", `${missing} ad${missing === 1 ? "" : "s"} recorded here ${missing === 1 ? "is" : "are"} no longer on Meta`, { count: missing });
  if (extra) say("ads_extra", `${extra} ad${extra === 1 ? "" : "s"} in the campaign ${extra === 1 ? "was" : "were"} not made by this app`, { count: extra });
  return items;
}

/** Take Meta's figure (2026-10-11): a name or budget changed in Ads Manager becomes the app's setting for this campaign and
 *  the record of what the app sent, so the next create keeps it instead of putting the old one back; the drift line goes. */
export function takeMetaValue(batchDir, item, { currency = "SGD" } = {}) {
  if (!item?.fixable) throw new Error("nothing to take from Meta for that line");
  const sp = join(batchDir, "publish-settings.json"), rp = join(batchDir, "publish.json"), xp = join(batchDir, "results.json");
  const settings = readJson(sp) || {}, rec = readJson(rp), results = readJson(xp);
  const c = item.callout;
  if (item.kind === "campaign_name") { if (typeof item.meta !== "string" || !item.meta) throw new Error("no name to take"); settings.campaign = { ...(settings.campaign || {}), name: item.meta }; if (rec?.campaign) rec.campaign.name = item.meta; }
  else if (item.kind === "campaign_budget") { if (!(Number(item.meta) > 0)) throw new Error("no budget to take"); settings.campaign = { ...(settings.campaign || {}), daily: Number(item.meta) }; if (rec?.campaign) rec.campaign.daily_budget = Math.round(Number(item.meta) * budgetUnits(currency)); }
  else if (item.kind === "adset_name") { if (!c || typeof item.meta !== "string" || !item.meta) throw new Error("no ad set name to take"); settings.adsets = { ...(settings.adsets || {}), [c]: { ...((settings.adsets || {})[c] || {}), name: item.meta } }; if (rec?.adsets?.[c]) rec.adsets[c].name = item.meta; }
  else if (item.kind === "adset_budget") { if (!c || !(Number(item.meta) > 0)) throw new Error("no ad set budget to take"); settings.adsets = { ...(settings.adsets || {}), [c]: { ...((settings.adsets || {})[c] || {}), daily: Number(item.meta) } }; if (rec?.adsets?.[c]) { rec.adsets[c].facts = { ...(rec.adsets[c].facts || {}), daily: Number(item.meta) }; rec.adsets[c].daily_budget = Math.round(Number(item.meta) * budgetUnits(currency)); } }
  else throw new Error(`"${item.kind}" is not something to take from Meta`);
  settings.updated = new Date().toISOString();
  writeWhole(sp, JSON.stringify(settings, null, 2) + "\n");
  if (rec) writeWhole(rp, JSON.stringify(rec, null, 2) + "\n");
  if (results) { results.drift = (results.drift || []).filter((d) => !(d.kind === item.kind && (d.callout || null) === (c || null))); writeWhole(xp, JSON.stringify(results, null, 2) + "\n"); }
  return { settings, drift: results?.drift || [] };
}

/** Put the app's budget back (2026-11-23): Meta's budget is known and not wanted; the record of what was sent takes
 *  Meta's figure, so the next create no longer sees a change made by hand and sends the app's own setting. */
export function putBudgetBack(batchDir, item, { currency = "SGD" } = {}) {
  if (!item?.back || !["campaign_budget", "adset_budget"].includes(item.kind) || !(Number(item.meta) > 0)) throw new Error("nothing to put back for that line");
  const rp = join(batchDir, "publish.json"), xp = join(batchDir, "results.json"), rec = readJson(rp), results = readJson(xp), c = item.callout, raw = Math.round(Number(item.meta) * budgetUnits(currency)), at = new Date().toISOString();
  if (item.kind === "campaign_budget") { if (!rec?.campaign) throw new Error("the campaign is not on the record"); Object.assign(rec.campaign, { daily_budget: raw, budget_back: at }); }
  else { const had = rec?.adsets?.[c]; if (!had) throw new Error("that ad set is not on the record"); Object.assign(had, { daily_budget: raw, key: null, budget_back: at }); }
  writeWhole(rp, JSON.stringify(rec, null, 2) + "\n");
  if (results) { results.drift = (results.drift || []).filter((d) => !(d.kind === item.kind && (d.callout || null) === (c || null))); writeWhole(xp, JSON.stringify(results, null, 2) + "\n"); }
  return { drift: results?.drift || [] };
}

/** Which copy wins (2026-10-11): the pulled per-text numbers tied back to the drafts that made them — each kept copy and
 *  headline with its library skeleton (`from`) and angle. A text on Meta is matched to a draft by its words with the
 *  area and the button filled (any of the record's callouts, any button name), spacing aside; one Meta cannot be tied
 *  back (a placeholder, a hand edit in Ads Manager) is listed unmatched. The best lead-getter first. */
export function textRows(gymDir, id) {
  const out = join(gymDir, "outputs", id), res = readJson(join(out, "results.json")), copy = readJson(join(out, "copy.json")), rec = readJson(join(out, "publish.json"));
  if (!res?.texts) return [];
  const drafts = Array.isArray(copy?.drafts) ? copy.drafts : [];
  const callouts = Object.keys(rec?.adsets || {});
  const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const areaRe = callouts.length ? `(?:${callouts.map((c) => escRe(titleCase(c))).join("|")})` : "[^\\n]+?";
  const matcher = (text) => new RegExp("^" + normText(text).split(/(\{AREA\}|\{BUTTON\})/).map((p) => (p === "{AREA}" ? areaRe : p === "{BUTTON}" ? "[^\\n]{1,40}?" : escRe(p))).join("") + "$");
  const rows = [];
  for (const [kind, key, field] of [["copy", "bodies", "message"], ["headline", "titles", "headline"]]) {
    const ds = drafts.filter((d) => (d.kind || "copy") === kind && d[field]).map((d) => ({ d, re: matcher(d[field]) }));
    for (const t of res.texts[key] || []) {
      const hit = ds.find((x) => x.re.test(normText(t.text)));
      rows.push({ kind, batch: id, campaign_id: rec?.campaign?.id || null, text: t.text, draft_id: hit?.d.id || null, from: hit?.d.from || null, angle: hit?.d.angle || null, status: hit?.d.status || null, matched: !!hit,
        ads: t.ads, spend: t.spend, impressions: t.impressions, clicks: t.clicks, leads: t.leads, cost_per_lead: t.cost_per_lead, ctr: t.ctr, currency: res.currency || null, pulled: res.pulled || null });
    }
  }
  return rows.sort((a, b) => b.leads - a.leads || (a.cost_per_lead ?? Infinity) - (b.cost_per_lead ?? Infinity) || (b.ctr ?? 0) - (a.ctr ?? 0) || b.impressions - a.impressions);
}
/** Every batch's text rows for a gym (those with results pulled). */
export function gymTextRows(gymDir) {
  const outs = join(gymDir, "outputs");
  if (!existsSync(outs)) return [];
  return readdirSync(outs).filter((id) => existsSync(join(outs, id, "results.json"))).flatMap((id) => textRows(gymDir, id));
}

/**
 * One row per ad this batch put on Meta: what it was (from batch.json, visuals.json, the publish record's
 * facts) and what it did (from the last pull). Ads superseded by a later creative are rows too, marked.
 */
export function batchRows(gymDir, batchId) {
  const out = join(gymDir, "outputs", batchId);
  const batch = readJson(join(out, "batch.json")), rec = readJson(join(out, "publish.json")), res = readJson(join(out, "results.json"));
  if (!batch || !rec?.campaign?.id) return [];
  const visuals = Object.fromEntries((readJson(join(out, "visuals.json"))?.visuals || []).map((v) => [v.id, v]));
  const photoOf = Object.fromEntries((batch.photos || []).map((p) => [p.id, p]));
  const byFolder = Object.fromEntries(batch.ads.map((a) => [a.folder, a]));
  const rows = [];
  const row = (folder, entry, superseded) => {
    const a = byFolder[folder]; if (!a) return;
    const set = rec.adsets?.[entry.adset] || {}, sf = set.facts || {}, af = entry.facts || {};
    const r = res?.ads?.[entry.id], s = res?.adsets?.[set.id];
    // An ad that came in by a merge (merge-batches.mjs) stands by itself: its photos' scenes, tags and room are on its own record.
    const mv = a.merged?.visuals || null, photoIds = mv ? a.merged.photos || [] : a.photos;
    const scenes = mv ? mv.map((v) => v.scene_id).filter(Boolean) : a.photos.map((id) => visuals[id]?.scene_id || (photoOf[id]?.kind === "real" ? "real photo" : null)).filter(Boolean);
    const tags = mv ? mv.map((v) => v.tags).filter(Boolean) : a.photos.map((id) => visuals[id]?.tags).filter(Boolean);
    rows.push({
      source: "app", gym: gymDir.split("/").pop(), batch: batchId, folder, ad_id: entry.id, creative_id: entry.creative_id, adset_id: set.id || null, adset_name: set.name || null, campaign_id: rec.campaign.id, campaign: res?.campaign?.name || rec.campaign.name || batchId, campaign_status: res?.campaign?.words || null, published: entry.at || null, superseded,
      offer: a.words?.offer || null, location: a.words?.location || null, audience: a.words?.audience || null, callout: entry.adset || null,
      photos: photoIds.join("+"), scenes: scenes.join("+") || null, ...(a.merged ? { merged_from: a.merged.batch } : {}), exercise: tags.map((t) => t.exercise).filter(Boolean).join("+") || null, age_tag: tags.map((t) => t.age).filter(Boolean).join("+") || null, setting: tags.map((t) => t.setting).filter(Boolean).join("+") || null, equipment: tags.map((t) => t.equipment).filter(Boolean).join("+") || null,
      format: a.format || af.format || null, // the kind of photograph, from the batch's own record (never guessed from the picture)
      // By record (2026-11-11): the room each photo was matched to, and how much of the picture the words cover, as the batch measured it.
      room: (mv ? mv.map((v) => v.room) : a.photos.map((id) => visuals[id]?.room)).filter(Boolean).join("+") || null, text_cover: typeof a.text_cover === "number" ? a.text_cover : null,
      layout: a.treatment, style: a.style, palette: a.palette, has_story: !!entry.hashes?.story,
      ...(a.video_file ? { media: "video", video_style: a.video?.style || null, video_pain: a.video?.pain || null, video_kind: a.video?.kind === "paper" ? "white paper" : a.video?.kind === "active" ? "with exercises" : a.video?.kind === "real" ? "real footage" : a.video?.kind === "testimonial" ? "testimonial" : a.video?.kind === "instagram" ? "instagram" : "talking", video_coach: a.video?.coach?.name || null, video_music: a.video?.music?.title ? `${a.video.music.title}${a.video.music.artist ? ` — ${a.video.music.artist}` : ""}` : null } : {}), // a video this app made is read on the video track, by record — with the style its script follows (2026-11-14), so results can be read per style
      pin: sf.pin || null, radius_km: sf.radius_km ?? null, age_min: sf.age_min ?? null, age_max: sf.age_max ?? null, gender: sf.gender || null, preset: sf.preset || null, preset_id: sf.preset_id || null, daily_budget: sf.daily ?? null, budget_level: sf.level || null,
      form_id: af.form_id || null, cta: af.cta || null, headline: af.headline || null, primary_text: af.message || null, placeholder_words: af.placeholders ?? null,
      status: r?.words || (superseded ? "superseded" : "not pulled yet"), adset_status: s?.words || null,
      ...Object.fromEntries(Object.entries(r?.all_time || EMPTY()).filter(([k]) => !["from", "to"].includes(k))),
      leads_7d: r?.last_7d?.leads ?? null, spend_7d: r?.last_7d?.spend ?? null, pulled: res?.pulled || null,
    });
  };
  for (const [folder, entry] of Object.entries(rec.ads || {})) row(folder, entry, false);
  for (const old of rec.superseded || []) if (old.folder && old.id) row(old.folder, old, true);
  return rows;
}
/** Every published ad of every batch of a gym, the cheapest lead first, unpulled last. */
export function gymRows(gymDir) {
  const dir = join(gymDir, "outputs");
  if (!existsSync(dir)) return [];
  const rows = readdirSync(dir).filter((id) => existsSync(join(dir, id, "publish.json"))).sort().flatMap((id) => batchRows(gymDir, id));
  return rows.sort((a, b) => (a.cost_per_lead ?? Infinity) - (b.cost_per_lead ?? Infinity) || b.leads - a.leads || (b.spend || 0) - (a.spend || 0));
}
export const CSV_COLUMNS = ["source", "gym", "batch", "countries", "abroad", "folder", "ad_id", "adset_id", "campaign_id", "published", "superseded", "status", "adset_status", "offer", "location", "audience", "callout", "photos", "scenes", "exercise", "age_tag", "setting", "equipment", "format", "layout", "style", "palette", "has_story", "pin", "radius_km", "age_min", "age_max", "gender", "preset", "preset_id", "daily_budget", "budget_level", "form_id", "cta", "headline", "primary_text", "placeholder_words", "spend", "impressions", "reach", "clicks", "leads", "cost_per_lead", "ctr", "cpm", "spend_7d", "leads_7d", "pulled"];
const cell = (v) => { if (v == null) return ""; const s = Array.isArray(v) ? v.join("|") : String(v); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
export function resultsCsv(rows) { return [CSV_COLUMNS.join(","), ...rows.map((r) => CSV_COLUMNS.map((k) => cell(r[k])).join(","))].join("\n") + "\n"; }
/** The gym's results.csv on disk, rebuilt from every batch. */
export function writeGymCsv(gymDir) { const rows = gymRows(gymDir); writeWhole(join(gymDir, "results.csv"), resultsCsv(rows)); return rows; }

// ── the account's history: every campaign, ad set and ad it ran before (or beside) this app ─────────
const HISTORY = "account-history.json", COPY_REFS = "copy-references.json";
const CDN_HOSTS = /^https:\/\/[a-z0-9.-]+\.(fbcdn\.net|facebook\.com|xx\.fbcdn\.net)\//i;
const gender = (t) => (!t?.genders?.length ? "all" : t.genders.includes(1) && !t.genders.includes(2) ? "men" : t.genders.includes(2) && !t.genders.includes(1) ? "women" : "all");
const geoWords = (g) => [...(g?.places || []).map((p) => `${p.name || p.key} +${p.radius}km`), ...(g?.custom_locations || []).map((p) => `${p.latitude},${p.longitude} +${p.radius}km`), ...(g?.cities || []).map((c) => c.name), ...(g?.countries || [])].join("; ") || null;
/** The account's campaigns, ad sets and ads with their creatives and all-time numbers → brands/{gym}/account-history.json (read-only, ~6 calls). */
export async function pullAccountHistory({ client, accountId, gymDir, now = new Date().toISOString(), home = null, currency = null, timezone = null }) {
  const acct = actId(accountId);
  const locale = readJson(join(gymDir, "gym-profile.json"))?.locale || {};
  home = home || locale.country || "SG"; currency = currency || locale.currency || "SGD"; timezone = timezone || locale.timezone || "Asia/Singapore";
  const last30 = dateWindow(30, { timezone, now });
  const [campaigns, adsets, ads, allTime, month] = await Promise.all([
    client.list(`${acct}/campaigns`, { fields: "id,name,status,effective_status,objective,created_time,daily_budget", limit: 100 }),
    client.list(`${acct}/adsets`, { fields: "id,name,campaign_id,status,effective_status,daily_budget,created_time,targeting{genders,age_min,age_max,flexible_spec,exclusions,custom_audiences,excluded_custom_audiences,geo_locations}", limit: 100 }),
    client.list(`${acct}/ads`, { fields: "id,name,adset_id,campaign_id,status,effective_status,created_time,creative{id,object_type,thumbnail_url,image_hash,video_id,body,title,effective_instagram_media_id,source_instagram_media_id,object_story_spec,asset_feed_spec{images,videos,bodies,titles,call_to_actions}}", limit: 100 }),
    client.list(`${acct}/insights`, { level: "ad", fields: "ad_id,spend,impressions,reach,frequency,clicks,inline_link_clicks,actions,quality_ranking,engagement_rate_ranking,conversion_rate_ranking,date_start,date_stop", date_preset: "maximum", limit: 100 }),
    client.list(`${acct}/insights`, { level: "ad", fields: "ad_id,spend,impressions,reach,clicks,inline_link_clicks,actions,date_start,date_stop", time_range: JSON.stringify(last30), limit: 100 }).catch(() => []),
  ]);
  const all = Object.fromEntries(allTime.map((r) => [r.ad_id, metrics(r)])), month30 = Object.fromEntries(month.map((r) => [r.ad_id, metrics(r)]));
  const setOf = Object.fromEntries(adsets.map((s) => [s.id, s])), campOf = Object.fromEntries(campaigns.map((c) => [c.id, c]));
  const out = {
    pulled: now, account: acct, currency, timezone, window_30d: last30,
    campaigns: campaigns.map((c) => ({ id: c.id, name: c.name, status: c.status, effective_status: c.effective_status, words: statusWords(c.effective_status), objective: c.objective || null, created: (c.created_time || "").slice(0, 10), daily_budget: budgetFrom(c.daily_budget, currency) })),
    adsets: adsets.map((s) => { const t = s.targeting || {}; return { id: s.id, campaign_id: s.campaign_id, name: s.name, status: s.status, effective_status: s.effective_status, words: statusWords(s.effective_status), created: (s.created_time || "").slice(0, 10), daily_budget: budgetFrom(s.daily_budget, currency), gender: gender(t), age_min: t.age_min ?? null, age_max: t.age_max ?? null, geo: geoWords(t.geo_locations), countries: adsetCountries(t), abroad: isAbroad(t, home), audience: audienceLabel(s.name), targeting: summarise(t).join(" · ") }; }),
    ads: ads.map((a) => {
      const cr = a.creative || {}, afs = cr.asset_feed_spec || {}, oss = cr.object_story_spec || {}, vd = oss.video_data || null;
      const hashes = [...new Set([...(afs.images || []).map((i) => i.hash), ...(cr.image_hash ? [cr.image_hash] : [])].filter(Boolean))];
      // A video ad (their best ones are, whatever "Image:" in the name says) keeps its poster frame as its picture.
      const isVideo = cr.object_type === "VIDEO" || !!cr.video_id || !!vd || (afs.videos || []).length > 0;
      const poster = vd?.image_hash || afs.videos?.[0]?.thumbnail_hash || null;
      const body = afs.bodies?.[0]?.text || cr.body || oss.link_data?.message || vd?.message || null, title = afs.titles?.[0]?.text || cr.title || oss.link_data?.name || vd?.title || null;
      const form = afs.call_to_actions?.[0]?.value?.lead_gen_form_id || oss.link_data?.call_to_action?.value?.lead_gen_form_id || vd?.call_to_action?.value?.lead_gen_form_id || null;
      const set = setOf[a.adset_id] || {}, camp = campOf[a.campaign_id] || {};
      return { id: a.id, name: a.name, adset_id: a.adset_id, campaign_id: a.campaign_id, campaign: camp.name || null, adset: set.name || null, status: a.status, effective_status: a.effective_status, words: statusWords(a.effective_status), created: (a.created_time || "").slice(0, 10),
        // The Instagram post an ad was made from in Ads Manager (a boosted Reel), when it was (2026-12-18: "have we used these videos before?").
        ...(cr.source_instagram_media_id || cr.effective_instagram_media_id ? { ig_media: String(cr.source_instagram_media_id || cr.effective_instagram_media_id) } : {}),
        media: isVideo ? "video" : hashes.length ? "image" : "other", hashes, poster, importable: !!(hashes[0] || poster), thumbnail: cr.thumbnail_url || null, creative_id: cr.id || null, body, title, form_id: form,
        all_time: all[a.id] || EMPTY(), last_30d: month30[a.id] || EMPTY() };
    }),
  };
  // Rows brought in from an Ads Manager export (ads-export.mjs: an account the system user does not reach) stay.
  const before = readJson(join(gymDir, HISTORY));
  if (before?.exports?.length) { out.exports = before.exports; for (const k of ["campaigns", "adsets", "ads"]) out[k].push(...(before[k] || []).filter((x) => x.origin === "export")); }
  writeWhole(join(gymDir, HISTORY), JSON.stringify(out, null, 2) + "\n");
  return out;
}
export const readHistory = (gymDir) => readJson(join(gymDir, HISTORY));
/** The ids of every ad this app made for the gym (their rows come from the batches, not the history). */
export function appAdIds(gymDir) {
  const dir = join(gymDir, "outputs");
  if (!existsSync(dir)) return new Set();
  const ids = new Set();
  for (const id of readdirSync(dir)) { const r = readJson(join(dir, id, "publish.json")); for (const a of Object.values(r?.ads || {})) if (a.id) ids.add(a.id); for (const a of r?.superseded || []) if (a.id) ids.add(a.id); }
  return ids;
}
/** The account's ads that were not made here, as rows in the same shape (the parameters Meta knows; the rest empty), cheapest lead first. */
export function historyRows(gymDir) {
  const h = readHistory(gymDir); if (!h) return [];
  const ours = appAdIds(gymDir), setOf = Object.fromEntries(h.adsets.map((s) => [s.id, s])), campOf = Object.fromEntries(h.campaigns.map((c) => [c.id, c]));
  const imported = new Set(readCopyRefs(gymDir).refs.map((r) => r.ad_id).filter(Boolean));
  const refDir = join(gymDir, "references");
  return h.ads.filter((a) => !ours.has(a.id)).map((a) => { const s = setOf[a.adset_id] || {}; return {
    source: "account", origin: a.origin || "account", gym: gymDir.split("/").pop(), batch: null, folder: null, ad_id: a.id, creative_id: a.creative_id, adset_id: a.adset_id, campaign_id: a.campaign_id, published: a.created, superseded: false,
    campaign: a.campaign, campaign_status: campOf[a.campaign_id]?.words || null, campaign_created: campOf[a.campaign_id]?.created || null, objective: campOf[a.campaign_id]?.objective || null, adset_name: a.adset, ad_name: a.name, media: a.media, hashes: a.hashes, importable: !!a.importable,
    thumbnail: a.origin === "export" ? (a.creative_file && a.media === "image" ? `/files/brands/${gymDir.split("/").pop()}/${a.creative_file}` : null) : a.thumbnail,
    creative_file: a.creative_file || null, description: a.description || null, frequency: a.all_time?.frequency ?? null, quality_ranking: a.export?.quality_ranking ?? a.all_time?.quality_ranking ?? null, engagement_ranking: a.export?.engagement_ranking ?? a.all_time?.engagement_ranking ?? null, conversion_ranking: a.export?.conversion_ranking ?? a.all_time?.conversion_ranking ?? null,
    offer: a.offer || null, location: null, audience: s.audience || null, callout: null, photos: null, scenes: null, exercise: null, age_tag: null, setting: null, equipment: null, layout: null, style: null, palette: null, has_story: null,
    pin: s.geo || null, countries: (s.countries || []).join("+") || null, abroad: !!s.abroad, radius_km: null, age_min: s.age_min ?? null, age_max: s.age_max ?? null, gender: s.gender || null, preset: s.targeting || null, preset_id: null, daily_budget: s.daily_budget ?? null, budget_level: null,
    form_id: a.form_id, cta: null, headline: a.title, primary_text: a.body, placeholder_words: null,
    status: a.words, adset_status: s.words || null, ...Object.fromEntries(Object.entries(a.all_time).filter(([k]) => !["from", "to", "frequency", "quality_ranking", "engagement_ranking", "conversion_ranking"].includes(k))), leads_7d: null, spend_7d: null, leads_30d: a.last_30d?.leads ?? null, spend_30d: a.last_30d?.spend ?? null, pulled: h.pulled,
    in_library: imported.has(a.id) || existsSync(join(refDir, `meta-${a.id}.jpg`)) || existsSync(join(refDir, `meta-${a.id}.png`)) || !!(a.creative_file && existsSync(join(gymDir, a.creative_file))),
  }; }).sort((x, y) => (x.cost_per_lead ?? Infinity) - (y.cost_per_lead ?? Infinity) || y.leads - x.leads || (y.spend || 0) - (x.spend || 0));
}
/** The ad-set level: every ad set the rows belong to (both sources), its facts and the sum of its ads' numbers, the cheapest lead first. */
export function adsetRows(rows) {
  const by = new Map();
  for (const r of rows) {
    if (!r.adset_id) continue;
    const g = by.get(r.adset_id) || { adset_id: r.adset_id, source: r.source, origin: r.origin || (r.source === "app" ? "app" : "account"), name: r.source === "app" ? (r.callout ? `${r.callout} · ${r.batch}` : r.batch) : (r.adset_name || r.adset_id), callout: r.callout || null, batch: r.batch || null, campaign: r.source === "app" ? r.batch : (r.campaign || null), campaign_id: r.campaign_id || null,
      status: r.adset_status || null, gender: r.gender || null, age_min: r.age_min ?? null, age_max: r.age_max ?? null, pin: r.pin || null, countries: r.countries || null, abroad: !!r.abroad, targeting: r.preset || null, daily_budget: r.daily_budget ?? null, audience: r.audience || null,
      ads: 0, superseded: 0, spend: 0, impressions: 0, reach: 0, clicks: 0, leads: 0, pulled: r.pulled || null };
    if (r.superseded) g.superseded++; else g.ads++;
    g.spend = Math.round((g.spend + (r.spend || 0)) * 100) / 100; g.impressions += r.impressions || 0; g.reach += r.reach || 0; g.clicks += r.clicks || 0; g.leads += r.leads || 0;
    by.set(r.adset_id, g);
  }
  return [...by.values()].map((g) => ({ ...g, cost_per_lead: g.leads ? round2(g.spend / g.leads) : null, ctr: g.impressions ? round2((g.clicks / g.impressions) * 100) : null }))
    .sort((a, b) => (a.cost_per_lead ?? Infinity) - (b.cost_per_lead ?? Infinity) || b.leads - a.leads || (b.spend || 0) - (a.spend || 0));
}
/** The campaign level: every campaign the rows belong to, its ad sets and ads counted, its numbers summed, the cheapest lead first. */
export function campaignRows(rows) {
  const by = new Map();
  for (const r of rows) {
    if (!r.campaign_id) continue;
    const g = by.get(r.campaign_id) || { campaign_id: r.campaign_id, source: r.source, origin: r.origin || (r.source === "app" ? "app" : "account"), name: r.campaign || r.batch || r.campaign_id, batch: r.batch || null, status: r.campaign_status || null, created: r.source === "app" ? (r.published || "").slice(0, 10) || null : r.campaign_created || null, adset_ids: new Set(), ads: 0, superseded: 0, spend: 0, impressions: 0, reach: 0, clicks: 0, leads: 0, abroad: false, pulled: r.pulled || null };
    if (r.adset_id) g.adset_ids.add(r.adset_id);
    if (r.superseded) g.superseded++; else g.ads++;
    if (r.abroad) g.abroad = true;
    g.spend = Math.round((g.spend + (r.spend || 0)) * 100) / 100; g.impressions += r.impressions || 0; g.reach += r.reach || 0; g.clicks += r.clicks || 0; g.leads += r.leads || 0;
    by.set(r.campaign_id, g);
  }
  return [...by.values()].map(({ adset_ids, ...g }) => ({ ...g, adsets: adset_ids.size, cost_per_lead: g.leads ? round2(g.spend / g.leads) : null, ctr: g.impressions ? round2((g.clicks / g.impressions) * 100) : null }))
    .sort((a, b) => (a.cost_per_lead ?? Infinity) - (b.cost_per_lead ?? Infinity) || b.leads - a.leads || (b.spend || 0) - (a.spend || 0));
}
/** Every row the gym has: the app's and the account's, the cheapest lead first. */
export const allRows = (gymDir) => [...gymRows(gymDir), ...historyRows(gymDir)].sort((a, b) => (a.cost_per_lead ?? Infinity) - (b.cost_per_lead ?? Infinity) || b.leads - a.leads || (b.spend || 0) - (a.spend || 0));
// ── into the library: the best ads' images as references, their words as copy references ──────────
export const readCopyRefs = (gymDir) => { const j = readJson(join(gymDir, COPY_REFS)); return { schema: 1, refs: [], ...(j || {}), refs: Array.isArray(j?.refs) ? j.refs : [] }; };
const imageExt = (buf) => (buf[0] === 0xff && buf[1] === 0xd8 ? "jpg" : buf[0] === 0x89 && buf[1] === 0x50 ? "png" : buf.slice(0, 4).toString() === "RIFF" && buf.slice(8, 12).toString() === "WEBP" ? "webp" : null);
/**
 * Bring chosen ads from the account into the library: each ad's first image (through the account's adimages, fetched
 * from Meta's CDN) as `references/meta-{ad}.{ext}` with its record beside it, and its primary text + headline as a copy
 * reference with its results. Their own ads, never another operator's. Nothing is fetched twice.
 */
export async function importFromAccount({ client, accountId, gymDir, adIds, fetchImpl = globalThis.fetch, maxBytes = 25 * 1024 * 1024 }) {
  const h = readHistory(gymDir); if (!h) throw new Error("pull the account's history first");
  const chosen = adIds.map((id) => h.ads.find((a) => a.id === String(id))).filter(Boolean);
  if (!chosen.length) throw new Error("none of those ads is in the account's history");
  const refDir = join(gymDir, "references"); mkdirSync(refDir, { recursive: true });
  const picture = (a) => a.hashes[0] || a.poster || null;
  const wanted = [...new Set(chosen.map(picture).filter(Boolean))];
  const urls = {};
  for (let i = 0; i < wanted.length; i += 20) {
    const r = await client.get(`${actId(accountId)}/adimages`, { hashes: JSON.stringify(wanted.slice(i, i + 20)), fields: "hash,url,permalink_url" });
    for (const x of r.data || []) urls[x.hash] = x.url || x.permalink_url || null;
  }
  const copy = readCopyRefs(gymDir), done = { images: 0, images_kept: 0, copy: 0, copy_kept: 0, skipped: [] };
  for (const a of chosen) {
    const hash = picture(a);
    if (hash) {
      const have = ["jpg", "png", "webp"].map((e) => join(refDir, `meta-${a.id}.${e}`)).find(existsSync);
      if (have) done.images_kept++;
      else if (!urls[hash] || !CDN_HOSTS.test(urls[hash]) && !/^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(urls[hash])) done.skipped.push(`${a.id}: no image url from Meta`);
      else {
        try {
          const res = await fetchImpl(urls[hash]);
          if (!res.ok) throw new Error(`Meta's CDN answered ${res.status}`);
          const buf = Buffer.from(await res.arrayBuffer());
          const ext = imageExt(buf);
          if (!ext) throw new Error("not an image");
          if (buf.length > maxBytes) throw new Error("too large");
          writeFileSync(join(refDir, `meta-${a.id}.${ext}`), buf);
          writeFileSync(join(refDir, `meta-${a.id}.${ext}.meta.json`), JSON.stringify({ ad_id: a.id, ad: a.name, campaign: a.campaign, adset: a.adset, hash, kind: a.media === "video" ? "the video's poster frame" : "the ad's image", leads: a.all_time.leads, spend: a.all_time.spend, cost_per_lead: a.all_time.cost_per_lead, body: a.body, title: a.title, imported: new Date().toISOString() }, null, 2) + "\n");
          done.images++;
        } catch (e) { done.skipped.push(`${a.id}: image ${scrubTokens(e.message)}`); }
      }
    } else done.skipped.push(`${a.id}: ${a.media} ad with no picture to bring`);
    if (a.body || a.title) {
      const at = copy.refs.find((r) => r.ad_id === a.id);
      const set = h.adsets.find((x) => x.id === a.adset_id);
      const entry = { id: `meta-${a.id}`, source: "account", ad_id: a.id, ad: a.name, campaign: a.campaign, message: a.body, headline: a.title, results: { leads: a.all_time.leads, spend: a.all_time.spend, cost_per_lead: a.all_time.cost_per_lead, ctr: a.all_time.ctr, ...(set?.abroad ? { abroad: set.countries.join("+") } : {}) }, pulled: h.pulled, added: at?.added || new Date().toISOString().slice(0, 10), note: at?.note || "" };
      if (at) { Object.assign(at, entry); done.copy_kept++; } else { copy.refs.push(entry); done.copy++; }
    }
  }
  writeWhole(join(gymDir, COPY_REFS), JSON.stringify(copy, null, 2) + "\n");
  return done;
}

/** Where the pictures of the account's own delivered ads are kept for the creative reader: one file per image hash. */
export const PICTURES_DIR = "history-pictures";
/**
 * The picture of every ad in the history that spent anything (a video's poster frame counts): fetched once per image
 * hash through the account's adimages into brands/{gym}/history-pictures/{hash}.{ext}. Not the app's own ads (their
 * pictures are in outputs/), not an export's (their files came with it), not ad sets reaching outside the country.
 * Read-only on Meta. These are reading material for What wins, never references for an image call.
 */
export async function fetchPictures({ client, accountId, gymDir, fetchImpl = globalThis.fetch, maxBytes = 25 * 1024 * 1024, log = () => {} }) {
  const h = readHistory(gymDir); if (!h) throw new Error("pull the account's history first");
  const ours = appAdIds(gymDir), abroad = new Set((h.adsets || []).filter((s) => s.abroad).map((s) => s.id));
  const dir = join(gymDir, PICTURES_DIR); mkdirSync(dir, { recursive: true });
  const have = (hash) => ["jpg", "png", "webp"].some((e) => existsSync(join(dir, `${hash}.${e}`)));
  const wanted = [...new Set(h.ads.filter((a) => a.origin !== "export" && !ours.has(a.id) && !abroad.has(a.adset_id) && (a.all_time?.spend || 0) > 0).map((a) => a.hashes?.[0] || a.poster).filter((x) => x && /^[a-f0-9]{16,64}$/i.test(x)))];
  const missing = wanted.filter((x) => !have(x)), done = { wanted: wanted.length, kept: wanted.length - missing.length, fetched: 0, skipped: [] };
  for (let i = 0; i < missing.length; i += 20) {
    const part = missing.slice(i, i + 20), urls = {};
    try { const r = await client.get(`${actId(accountId)}/adimages`, { hashes: JSON.stringify(part), fields: "hash,url,permalink_url" }); for (const x of r.data || []) urls[x.hash] = x.url || x.permalink_url || null; }
    catch (e) { done.skipped.push(`${part.length} pictures: ${scrubTokens(e.message)}`); continue; }
    for (const hash of part) {
      const url = urls[hash];
      if (!url || (!CDN_HOSTS.test(url) && !/^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url))) { done.skipped.push(`${hash}: no image url from Meta`); continue; }
      try {
        const res = await fetchImpl(url); if (!res.ok) throw new Error(`Meta's CDN answered ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer()), ext = imageExt(buf);
        if (!ext) throw new Error("not an image"); if (buf.length > maxBytes) throw new Error("too large");
        writeFileSync(join(dir, `${hash}.${ext}`), buf); done.fetched++;
      } catch (e) { done.skipped.push(`${hash}: ${scrubTokens(e.message)}`); }
    }
    log(`pictures ${Math.min(i + 20, missing.length)} of ${missing.length}`);
  }
  return done;
}

// ── CLI ──────────────────────────────────────────────────────────────────────
const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const { values: v } = parseArgs({ options: { gym: { type: "string" }, "brand-dir": { type: "string" }, batch: { type: "string" }, pull: { type: "boolean", default: false }, table: { type: "boolean", default: false }, csv: { type: "boolean", default: false }, history: { type: "boolean", default: false }, "import-top": { type: "string" } } });
  if (!v.gym || !(v.pull || v.table || v.csv || v.history || v["import-top"])) { console.error("Usage: meta-results.mjs --gym <slug> [--batch <id>] (--pull | --table | --csv | --history | --import-top N) [--brand-dir <dir>]"); process.exit(1); }
  try {
    const gymDir = v["brand-dir"] ? resolve(v["brand-dir"]) : join(REPO_ROOT, "brands", v.gym);
    if (v.history || v["import-top"]) {
      const config = metaConfig({ gym: v.gym });
      if (!config.token) throw new Error(`no ${config.names.META_ACCESS_TOKEN} in .env`);
      const client = graphClient({ config });
      const profile = readJson(join(gymDir, "gym-profile.json")), accountId = profile?.meta_assets?.ad_account_id;
      if (!accountId) throw new Error("the profile has no ad account (Meta link)");
      if (v.history) {
        const h = await pullAccountHistory({ client, accountId, gymDir });
        const rows = historyRows(gymDir);
        console.log(`history: ${h.campaigns.length} campaigns, ${h.adsets.length} ad sets, ${h.ads.length} ads (${rows.length} not made here) · ${rows.reduce((t, r) => t + r.spend, 0).toFixed(2)} spent, ${rows.reduce((t, r) => t + r.leads, 0)} leads all time`);
        for (const r of rows.slice(0, 15)) console.log(`  ${(r.cost_per_lead ?? "—").toString().padStart(7)}  ${String(r.leads).padStart(4)} leads  ${String(r.spend).padStart(9)}  ${r.media.padEnd(5)} ${r.status.padEnd(10)} ${(r.gender || "").padEnd(5)} ${r.ad_name.slice(0, 70)}`);
      }
      if (v["import-top"]) {
        const n = parseInt(v["import-top"], 10);
        const top = historyRows(gymDir).filter((r) => r.importable && r.leads > 0 && !r.abroad).sort((a, b) => b.leads - a.leads).slice(0, n).map((r) => r.ad_id);
        const d = await importFromAccount({ client, accountId, gymDir, adIds: top });
        console.log(`imported: ${d.images} image(s) into references/ (${d.images_kept} already there), ${d.copy} copy reference(s) (${d.copy_kept} updated)${d.skipped.length ? `; skipped: ${d.skipped.join("; ")}` : ""}`);
      }
    }
    if (v.pull) {
      const config = metaConfig({ gym: v.gym });
      if (!config.token) throw new Error(`no ${config.names.META_ACCESS_TOKEN} in .env`);
      const client = graphClient({ config });
      const ids = v.batch ? [v.batch] : readdirSync(join(gymDir, "outputs")).filter((id) => existsSync(join(gymDir, "outputs", id, "publish.json")));
      for (const id of ids) {
        const rec = readJson(join(gymDir, "outputs", id, "publish.json"));
        if (!rec?.campaign?.id) { console.log(`${id}: not on Meta yet`); continue; }
        const r = await pullResults({ client, record: rec, batchDir: join(gymDir, "outputs", id) });
        console.log(`${id}: campaign ${r.campaign.words} · ${Object.keys(r.ads).length} ads · all time ${r.campaign.all_time.spend} spent, ${r.campaign.all_time.leads} leads${r.campaign.all_time.cost_per_lead != null ? ` at ${r.campaign.all_time.cost_per_lead}` : ""} · last 7 days ${r.campaign.last_7d.spend} spent, ${r.campaign.last_7d.leads} leads`);
        for (const d of r.drift || []) console.log(`  differs from the app's record: ${d.text}`);
        const texts = textRows(gymDir, id);
        if (texts.length) { console.log(`  which copy wins (${texts.length} texts):`); for (const t of texts) console.log(`    ${t.kind.padEnd(8)} ${String(t.leads).padStart(3)} leads ${(t.cost_per_lead ?? "—").toString().padStart(7)}  ${t.ctr ?? "—"}% ctr  ${t.from ? `skeleton ${t.from}` : t.matched ? "own words" : "not from this app"}  ${t.text.slice(0, 70).replace(/\n/g, " ")}`); }
      }
    }
    if (v.table || v.csv || v.pull) {
      const rows = writeGymCsv(gymDir);
      if (v.table) for (const r of rows.filter((x) => !v.batch || x.batch === v.batch)) console.log(`${(r.cost_per_lead ?? "—").toString().padStart(7)}  ${String(r.leads).padStart(4)} leads  ${String(r.spend).padStart(8)}  ${r.status.padEnd(12)}  ${r.batch}/${r.folder}  ${r.layout} ${r.style} ${r.palette}  ${r.scenes || ""}  ${r.callout || ""} ${r.gender || ""} ${r.preset || ""}${r.superseded ? "  (superseded)" : ""}`);
      if (v.csv) console.log(`results.csv: ${rows.length} rows → ${join(gymDir, "results.csv")}`);
    }
  } catch (e) { console.error(scrubTokens(e.message)); process.exit(1); }
}
