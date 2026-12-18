/**
 * gym-export.mjs — a gym's ads as a zip, every batch it chooses at once (2026-12-18, the owner: "export (in a .ZIP
 * file) the ads that we have generated for each of the set of ads for the gyms that we have done previously";
 * the plan approved the same day, kept ads only by default).
 *
 *   {Gym}/{batch}/{Ad set}/{ad}_4x5.png        the feed image (1x1 on a batch made before 2026-11-10)
 *   {Gym}/{batch}/{Ad set}/{ad}_9x16.png       its Stories and Reels version, where there is one
 *   {Gym}/{batch}/{Ad set}/{ad}_9x16.mp4       a video ad (one 9:16 video runs on every placement)
 *   {Gym}/{batch}/_excluded/{Ad set}/…         only with "every ad": the ones the owner excluded
 *   {Gym}/{batch}/ads.csv                      every ad in the export: ad set, files, kept or not, on Facebook, results
 *   {Gym}/{batch}/copy.txt                     the kept copies and headlines as they read on the ad (area, button filled)
 *   README.txt
 *
 * Built ON DISK, never in memory (the gyms' outputs are 0.1–2.5 GB): each file is read and written in turn into
 * `brands/{gym}/exports/` (never committed). A zip over `PART_MAX` is split into parts, each a whole zip that opens
 * by itself ("…-part-2-of-3.zip"), so a 32-bit zip is enough and any Mac opens it. Stored, not compressed: the images
 * and videos are compressed already. No model is called, nothing is sent anywhere: it costs nothing.
 */

import { readFileSync, writeFileSync, existsSync, statSync, readdirSync, mkdirSync, openSync, writeSync, closeSync, renameSync, rmSync } from "fs";
import { join, extname, basename, dirname } from "path";
import { crc32 } from "zlib";
import { fileURLToPath } from "url";
import { parseArgs } from "util";
import { keptAds } from "./meta-publish.mjs";
import { keptCopies, ownCopies, fillButton, ctaLabel, gymLanguage } from "./draft-copy.mjs";
import { titleCase } from "./client-config.mjs";
import { batchRows } from "./meta-results.mjs";

export const EXPORTS_DIR = "exports";
export const PART_MAX = 1900 * 1024 * 1024; // under 2 GB a part: a plain zip, opened by any Mac
const readJson = (p) => { try { return JSON.parse(readFileSync(p, "utf-8")); } catch { return null; } };
/** A name safe in a zip on every system: no path separators, no control characters. */
export const safe = (s) => String(s || "").replace(/[\\/:*?"<>|\x00-\x1f]+/g, "-").replace(/\s+/g, " ").trim() || "untitled";
const size = (p) => { try { return statSync(p).size; } catch { return 0; } };

/** The batches of a gym that have ads, newest first: what the dialog lists. */
export function exportBatches(brandDir) {
  const outRoot = join(brandDir, "outputs"), briefs = join(brandDir, "batches");
  if (!existsSync(outRoot)) return [];
  const list = [];
  for (const id of readdirSync(outRoot)) {
    if (id.startsWith("_") || id.startsWith(".")) continue;
    const out = join(outRoot, id), batch = readJson(join(out, "batch.json"));
    if (!batch?.ads?.length) continue;
    const brief = readJson(join(briefs, id, "brief.json")) || {};
    const kept = adsOf(out, { all: false }), all = adsOf(out, { all: true });
    const rec = readJson(join(out, "publish.json"));
    const mergedInto = brief.merged_into && existsSync(join(outRoot, brief.merged_into, "batch.json")) ? brief.merged_into : null;
    list.push({
      id, offer: brief.offer || batch.offer || null, locations: brief.locations || batch.locations || [], audience: brief.audience ?? null,
      made: batch.generated_at || batch.made || null, ads: batch.ads.length, kept: kept.length, excluded: all.length - kept.length,
      bytes: kept.reduce((n, a) => n + a.files.reduce((m, f) => m + size(f.src), 0), 0),
      bytes_all: all.reduce((n, a) => n + a.files.reduce((m, f) => m + size(f.src), 0), 0),
      on_facebook: Object.keys(rec?.ads || {}).length, imported: batch.imported || brief.imported || null,
      merged_into: mergedInto,
      // Ticked to begin with: a batch with kept ads whose ads are not already in a merged batch (exported there).
      ticked: kept.length > 0 && !mergedInto,
    });
  }
  return list.sort((a, b) => b.id.localeCompare(a.id));
}

/**
 * The ads of one batch with their files. `all` false → keptAds' own (what would be published: the excluded ones,
 * an excluded photo's ads, a flagged video and a "decide" video not kept are out). `all` true → every ad, each said.
 */
export function adsOf(out, { all = false } = {}) {
  const batch = readJson(join(out, "batch.json"));
  if (!batch?.ads) return [];
  const review = readJson(join(out, "review.json")) || { ads: {}, photos: {} };
  const stories = readJson(join(out, "stories.json"));
  const storyOf = new Map((stories?.ads || []).filter((s) => s.file && existsSync(join(out, s.file))).map((s) => [s.folder, s.file]));
  let kept; try { kept = new Set(keptAds(out).map((a) => a.folder)); } catch { kept = new Set(); }
  const ads = [];
  for (const a of batch.ads) {
    const isKept = kept.has(a.folder);
    if (!isKept && !all) continue;
    const decided = review.ads?.[a.folder];
    const status = isKept ? (decided === "keep" ? "kept" : "kept (not looked at)") : a.video?.flags?.length ? "waiting for you (a line did not pass)" : a.video?.decide?.length && decided !== "keep" ? "waiting for your Keep" : "excluded";
    const set = safe(titleCase(a.location || a.words?.location || "All")), base = safe(a.folder), files = [];
    const root = isKept ? set : `_excluded/${set}`;
    if (a.video_file) {
      const v = join(out, a.video_file);
      if (existsSync(v)) files.push({ role: "video", src: v, name: `${root}/${base}_9x16${extname(v).toLowerCase() || ".mp4"}` });
    } else if (a.file) {
      const f = join(out, a.file);
      const feed = a.ratio || (/[\\/]4x5[\\/]/.test(a.file) ? "4x5" : "1x1");
      if (existsSync(f)) files.push({ role: "feed", src: f, name: `${root}/${base}_${feed}${extname(f).toLowerCase() || ".png"}` });
      const st = storyOf.get(a.folder) || (a.story_file && existsSync(join(out, a.story_file)) ? a.story_file : null);
      if (st) files.push({ role: "story", src: join(out, st), name: `${root}/${base}_9x16${extname(st).toLowerCase() || ".png"}` });
    }
    ads.push({ folder: a.folder, set, status, kept: isKept, kind: a.video_file ? "video" : a.card ? "card" : "image", format: a.format || a.video?.kind || null, offer: a.words?.offer || null, video_id: a.video?.id || null, files });
  }
  return ads;
}

/** What an export would hold, nothing written: the batches, ads, files and bytes, and how many parts. */
export function exportPlan(brandDir, { batches = null, all = false } = {}) {
  const list = exportBatches(brandDir), want = batches == null ? list.filter((b) => b.ticked).map((b) => b.id) : batches;
  const known = new Set(list.map((b) => b.id)), unknown = want.filter((id) => !known.has(id));
  const chosen = list.filter((b) => want.includes(b.id));
  const ads = chosen.reduce((n, b) => n + (all ? b.ads : b.kept), 0), bytes = chosen.reduce((n, b) => n + (all ? b.bytes_all : b.bytes), 0);
  return { batches: chosen.map((b) => b.id), unknown, ads, bytes, parts: Math.max(1, Math.ceil(bytes / PART_MAX)), all: !!all };
}

/** The kept copies and headlines as they read on the ad: the button named in the gym's language, the area filled per area. */
export function copyText(out, { brief = {}, profile = {}, settings = null, ads = [] } = {}) {
  const lang = gymLanguage(profile), key = settings?.words?.cta || "SIGN_UP", label = ctaLabel(key, lang);
  const areas = (brief.locations || []).map((l) => titleCase(l));
  const fill = (t) => { const s = fillButton(String(t || ""), label); if (!/\{AREA\}/.test(s)) return [s]; return (areas.length ? areas : ["{AREA}"]).map((a) => s.replace(/\{AREA\}/g, a)); };
  const lines = [];
  const block = (title, list, field) => {
    if (!list.length) return;
    lines.push(title, "");
    list.forEach((d, i) => { const texts = fill(d[field]); texts.forEach((t, j) => { lines.push(texts.length > 1 ? `${i + 1}. (${areas[j] || "area"})` : `${i + 1}.`, t, ""); }); if (field === "headline" && d.description) lines.push(`   description: ${fillButton(d.description, label)}`, ""); });
  };
  let copies = [], heads = [];
  try { copies = keptCopies(out, "copy"); heads = keptCopies(out, "headline"); } catch {}
  block(`COPIES · ${copies.length} kept (the button reads "${label}")`, copies, "message");
  block(`HEADLINES · ${heads.length} kept`, heads, "headline");
  let own = {}; try { own = ownCopies(out); } catch {}
  for (const a of ads.filter((x) => x.video_id && own[x.video_id])) {
    const o = own[a.video_id];
    lines.push(`THIS VIDEO'S OWN COPY · ${a.folder}`, "");
    block("Copies", o.copies, "message"); block("Headlines", o.headlines, "headline");
  }
  if (!lines.length) lines.push("No copy or headline is kept for this batch yet (Publish Ads → Copy and Headlines).");
  return lines.join("\n") + "\n";
}

const csvLine = (r) => r.map((v) => (v == null ? "" : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v))).join(",");

/** One batch's ads.csv: every ad in the export with its files, whether it is kept, and what it did on Facebook. */
export function adsCsv(ads, results = {}) {
  const head = ["ad set", "ad", "kept", "kind", "format", "feed image", "9x16 image", "video", "on Facebook (ad id)", "status", "leads", "spend", "cost per lead", "results read"];
  const rows = ads.map((a) => {
    const r = results[a.folder] || {}, file = (role) => a.files.find((f) => f.role === role)?.name || "";
    return [a.set, a.folder, a.status, a.kind, a.format, file("feed"), file("story"), file("video"), r.ad_id, r.ad_id ? r.status : "", r.leads, r.spend, r.cost_per_lead, r.pulled];
  });
  return [head, ...rows].map(csvLine).join("\n") + "\n";
}

/** A zip written to disk part by part: each part a whole zip of its own. */
class PartWriter {
  constructor(base, max = PART_MAX) { this.base = base; this.max = max; this.parts = []; this.fd = null; this.n = 0; }
  #open() {
    this.n += 1; const path = `${this.base}.part-${this.n}.zip.tmp`;
    this.fd = openSync(path, "w"); this.offset = 0; this.central = []; this.parts.push({ path, files: 0, bytes: 0 });
  }
  #close() {
    if (this.fd == null) return;
    const cd = Buffer.concat(this.central), end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(this.central.length / 2, 8); end.writeUInt16LE(this.central.length / 2, 10);
    end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(this.offset, 16);
    writeSync(this.fd, cd); writeSync(this.fd, end); closeSync(this.fd); this.fd = null;
    const p = this.parts.at(-1); p.bytes = this.offset + cd.length + 22;
  }
  add(name, data, when = new Date()) {
    const nm = Buffer.from(name, "utf8"), need = 30 + nm.length + data.length + 46 + nm.length;
    if (this.fd == null) this.#open();
    else if (this.parts.at(-1).files && this.offset + need > this.max) { this.#close(); this.#open(); }
    const crc = crc32(data) >>> 0;
    const t = ((when.getHours() << 11) | (when.getMinutes() << 5) | (when.getSeconds() >> 1)) & 0xffff, d = (((when.getFullYear() - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate()) & 0xffff;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(t, 10); lh.writeUInt16LE(d, 12);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nm.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(t, 12); ch.writeUInt16LE(d, 14);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nm.length, 28); ch.writeUInt32LE(this.offset, 42);
    writeSync(this.fd, lh); writeSync(this.fd, nm); writeSync(this.fd, data);
    this.central.push(ch, nm); this.offset += 30 + nm.length + data.length; this.parts.at(-1).files += 1;
  }
  /** Close the last part and give every part its final name: one part has no "part" in its name. */
  finish(final) {
    this.#close();
    const n = this.parts.length;
    return this.parts.map((p, i) => { const to = n === 1 ? `${final}.zip` : `${final}-part-${i + 1}-of-${n}.zip`; renameSync(p.path, to); return { file: basename(to), path: to, files: p.files, bytes: p.bytes }; });
  }
  abort() { if (this.fd != null) { try { closeSync(this.fd); } catch {} this.fd = null; } for (const p of this.parts) rmSync(p.path, { force: true }); }
}

/**
 * Write the export: every chosen batch's ads (kept, or every ad with `all`), its ads.csv and copy.txt, and a README,
 * into `brands/{gym}/exports/{gym}-ads-{date}[-part-i-of-n].zip`. Returns the parts written.
 */
export function exportGym({ brandDir, batches = null, all = false, outDir = null, name = null, now = new Date(), log = () => {}, max = PART_MAX }) {
  const gym = basename(brandDir), profile = readJson(join(brandDir, "gym-profile.json")) || {};
  const plan = exportPlan(brandDir, { batches, all });
  if (plan.unknown.length) throw new Error(`no batch with ads by the name: ${plan.unknown.join(", ")}`);
  if (!plan.batches.length) throw new Error("no batch chosen: tick at least one batch with ads");
  if (!plan.ads) throw new Error(all ? "the chosen batches have no ads" : "the chosen batches have no kept ads: tick “every ad” to export the excluded ones too");
  const dir = outDir || join(brandDir, EXPORTS_DIR); mkdirSync(dir, { recursive: true });
  // A part left half-written by a stopped export is never a zip: cleared before the next one.
  for (const f of readdirSync(dir)) if (f.endsWith(".zip.tmp")) rmSync(join(dir, f), { force: true });
  const day = now.toISOString().slice(0, 10), top = safe(profile.display_name || profile.name || gym);
  let stem = name || `${gym}-ads-${day}`, k = 1;
  const taken = (s) => readdirSync(dir).some((f) => f === `${s}.zip` || f.startsWith(`${s}-part-`));
  while (taken(stem)) stem = `${name || `${gym}-ads-${day}`}-${++k}`;
  const w = new PartWriter(join(dir, stem), max);
  const missing = [], totals = { ads: 0, files: 0, bytes: 0 };
  try {
    const sets = [];
    for (const [i, id] of plan.batches.entries()) {
      const out = join(brandDir, "outputs", id), brief = readJson(join(brandDir, "batches", id, "brief.json")) || {};
      const settings = readJson(join(out, "publish-settings.json")), ads = adsOf(out, { all });
      let results = {}; try { results = Object.fromEntries(batchRows(brandDir, id).filter((r) => !r.superseded).map((r) => [r.folder, r])); } catch {}
      log(`${i + 1}/${plan.batches.length} ${id}: ${ads.length} ad${ads.length === 1 ? "" : "s"}`);
      const at = `${top}/${safe(id)}`;
      w.add(`${at}/ads.csv`, Buffer.from(adsCsv(ads, results), "utf8"));
      w.add(`${at}/copy.txt`, Buffer.from(copyText(out, { brief, profile, settings, ads }), "utf8"));
      for (const a of ads) {
        if (!a.files.length) missing.push(`${id}/${a.folder}`);
        for (const f of a.files) { const data = readFileSync(f.src); w.add(`${at}/${f.name}`, data, statSync(f.src).mtime); totals.files += 1; totals.bytes += data.length; }
        totals.ads += 1;
      }
      sets.push(`${id}: ${ads.length} ad${ads.length === 1 ? "" : "s"} · ${[...new Set(ads.map((a) => a.set))].join(", ")}${brief.offer ? ` · ${brief.offer}` : ""}`);
    }
    const readme = [
      `${top}: ${totals.ads} ad${totals.ads === 1 ? "" : "s"} from ${plan.batches.length} batch${plan.batches.length === 1 ? "" : "es"}${all ? " (every ad: the excluded ones are in each batch's _excluded folder)" : " (the kept ads)"}. Exported ${day}.`,
      "", ...sets, "",
      "One folder per batch, and in it one folder per ad set (one ad set per area). Each image ad has two files that pair by name:",
      "  ..._4x5 (or _1x1)  the feed image (Facebook and Instagram feeds, and everything else)",
      "  ..._9x16           the Stories and Reels version (where there is one)",
      "A video ad is one 9:16 video for every placement. Each batch has ads.csv (every ad, kept or not, on Facebook or not,",
      "its results when they were read) and copy.txt (the kept copies and headlines as they read on the ad).",
      ...(missing.length ? ["", `Ads with no file on disk (left out): ${missing.join(", ")}`] : []),
    ].join("\n") + "\n";
    w.add("README.txt", Buffer.from(readme, "utf8"));
    const parts = w.finish(join(dir, stem));
    for (const p of parts) log(`EXPORT ${p.file} ${p.bytes}`);
    return { parts, ...totals, batches: plan.batches, missing, all: !!all };
  } catch (e) { w.abort(); throw e; }
}

/** The exports on file, newest first: one entry per zip (a part is its own file). */
export function listExports(brandDir) {
  const dir = join(brandDir, EXPORTS_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".zip")).map((f) => { const s = statSync(join(dir, f)); return { file: f, bytes: s.size, made: s.mtime.toISOString() }; }).sort((a, b) => b.made.localeCompare(a.made) || a.file.localeCompare(b.file));
}

// CLI: node gym-export.mjs --brand-dir brands/x [--batches a,b | all] [--all-ads] [--list]
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { values: v } = parseArgs({ options: { "brand-dir": { type: "string" }, batches: { type: "string" }, "all-ads": { type: "boolean" }, list: { type: "boolean" }, out: { type: "string" } } });
  if (!v["brand-dir"]) { console.error("usage: gym-export.mjs --brand-dir brands/{gym} [--batches a,b | all] [--all-ads] [--list]"); process.exit(2); }
  const gb = (n) => `${(n / 1073741824).toFixed(2)} GB`;
  if (v.list) {
    for (const b of exportBatches(v["brand-dir"])) console.log(`${b.ticked ? "[x]" : "[ ]"} ${b.id} · ${b.kept} kept of ${b.ads} · ${gb(b.bytes)}${b.merged_into ? ` · in ${b.merged_into}` : ""}`);
    process.exit(0);
  }
  const all = exportBatches(v["brand-dir"]);
  const batches = !v.batches ? null : v.batches === "all" ? all.map((b) => b.id) : v.batches.split(",").map((s) => s.trim()).filter(Boolean);
  try {
    const r = exportGym({ brandDir: v["brand-dir"], batches, all: !!v["all-ads"], outDir: v.out || null, log: (l) => console.log(l) });
    console.log(`done: ${r.ads} ads, ${r.files} files, ${gb(r.bytes)} in ${r.parts.length} zip${r.parts.length === 1 ? "" : "s"}`);
  } catch (e) { console.error(e.message); process.exit(1); }
}
