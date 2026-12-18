/**
 * Tests for a gym's ads exported as a zip (gym-export.mjs): which batches are offered and ticked, kept ads only by
 * default, every ad on request, each batch's ads.csv and copy.txt, parts under the limit that each open by
 * themselves, nothing half-written left behind.
 *
 *   node --test skills/references/gym-export.test.mjs
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { exportBatches, exportPlan, exportGym, listExports, adsOf, copyText } from "./gym-export.mjs";

const hasUnzip = (() => { try { execFileSync("unzip", ["-v"], { stdio: "ignore" }); return true; } catch { return false; } })();
const namesIn = (buf) => {
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06])), n = buf.readUInt16LE(end + 10);
  let at = buf.readUInt32LE(end + 16); const out = [];
  for (let i = 0; i < n; i++) { const len = buf.readUInt16LE(at + 28), extra = buf.readUInt16LE(at + 30), com = buf.readUInt16LE(at + 32); out.push(buf.slice(at + 46, at + 46 + len).toString("utf8")); at += 46 + len + extra + com; }
  return out;
};

/** A gym with three batches: one with a kept, an excluded and a video ad; one merged into a third. */
function gym() {
  const root = mkdtempSync(join(tmpdir(), "gx-")), dir = join(root, "test-gym");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "gym-profile.json"), JSON.stringify({ display_name: "Test Gym", locale: { meta_locale: "en_GB" } }));
  const batch = (id, ads, { brief = {}, review = null, copy = null, stories = null } = {}) => {
    const out = join(dir, "outputs", id);
    for (const a of ads) {
      mkdirSync(join(out, a.folder, "4x5"), { recursive: true }); mkdirSync(join(out, a.folder, "video"), { recursive: true });
      if (a.file) writeFileSync(join(out, a.file), Buffer.from(`feed ${a.folder}`.padEnd(400, ".")));
      if (a.video_file) { writeFileSync(join(out, a.video_file), Buffer.from(`mp4 ${a.folder}`.padEnd(900, "."))); }
    }
    writeFileSync(join(out, "batch.json"), JSON.stringify({ ads }));
    if (review) writeFileSync(join(out, "review.json"), JSON.stringify(review));
    if (copy) writeFileSync(join(out, "copy.json"), JSON.stringify(copy));
    if (stories) { for (const s of stories.ads) writeFileSync(join(out, s.file), Buffer.from(`story ${s.folder}`)); writeFileSync(join(out, "stories.json"), JSON.stringify(stories)); }
    mkdirSync(join(dir, "batches", id), { recursive: true });
    writeFileSync(join(dir, "batches", id, "brief.json"), JSON.stringify({ offer: "6 Week Reset", locations: ["BISHAN"], audience: "Women", ...brief }));
  };
  const img = (folder, loc = "BISHAN", photos = ["g01"]) => ({ folder, file: `${folder}/4x5/${folder}_4x5_v1.png`, ratio: "4x5", location: loc, photos, words: { offer: "6 Week Reset", location: loc } });
  batch("2026-12-01-a", [img("101-c01-bishan-t1"), img("102-c02-bishan-t1", "BISHAN", ["g02"]), { folder: "103-v01-bishan-instagram-video", file: "103-v01-bishan-instagram-video/video/v_v1.jpg", video_file: "103-v01-bishan-instagram-video/video/v_v1.mp4", location: "BISHAN", photos: [], video: { kind: "instagram", id: "ig-x" }, words: { offer: "6 Week Reset", location: "BISHAN" } }], {
    review: { ads: { "101-c01-bishan-t1": "keep", "102-c02-bishan-t1": "exclude" }, photos: {} },
    stories: { ads: [{ folder: "101-c01-bishan-t1", file: "101-c01-bishan-t1/4x5/story_9x16_v1.png" }] },
    copy: { drafts: [
      { id: "c1", kind: "copy", status: "keep", kept_at: "1", message: "People in {AREA}: tap {BUTTON} for the 6 Week Reset.", headline: "" },
      { id: "c2", kind: "copy", status: "exclude", message: "Not kept {AREA}" },
      { id: "h1", kind: "headline", status: "keep", kept_at: "2", headline: "6 Week Reset in {AREA}", description: "" },
      { id: "o1", kind: "copy", status: "keep", kept_at: "3", for: "ig-x", message: "This member's own story." },
    ] },
  });
  batch("2026-12-02-b", [img("101-c01-bishan-t2")], { brief: { merged_into: "2026-12-03-merged" } });
  batch("2026-12-03-merged", [img("101-c01-bishan-t2")], { brief: { imported: "merged" } });
  batch("2026-12-04-none-kept", [img("101-c09-bishan-t1")], { review: { ads: { "101-c09-bishan-t1": "exclude" }, photos: {} } });
  return { root, dir };
}

test("GX1 what is offered: every batch with ads, newest first; ticked when it has kept ads and is not merged into another (that one carries them)", () => {
  const { dir } = gym();
  const list = exportBatches(dir);
  assert.deepEqual(list.map((b) => [b.id, b.kept, b.excluded, b.ticked, b.merged_into]), [
    ["2026-12-04-none-kept", 0, 1, false, null],
    ["2026-12-03-merged", 1, 0, true, null],
    ["2026-12-02-b", 1, 0, false, "2026-12-03-merged"],
    ["2026-12-01-a", 2, 1, true, null],
  ]);
  assert.ok(list[3].bytes > 0 && list[3].bytes_all > list[3].bytes, "the excluded ad's file counts only toward every ad");
  const plan = exportPlan(dir);
  assert.deepEqual([plan.batches, plan.ads, plan.parts], [["2026-12-03-merged", "2026-12-01-a"], 3, 1]);
  assert.deepEqual(exportPlan(dir, { batches: ["nope"] }).unknown, ["nope"]);
  assert.equal(exportPlan(dir, { batches: ["2026-12-04-none-kept"], all: true }).ads, 1);
  // Kept ads are what would be published; with every ad, the rest are said.
  const all = adsOf(join(dir, "outputs", "2026-12-01-a"), { all: true });
  assert.deepEqual(all.map((a) => [a.folder, a.status, a.kind, a.files.map((f) => f.name)]), [
    ["101-c01-bishan-t1", "kept", "image", ["Bishan/101-c01-bishan-t1_4x5.png", "Bishan/101-c01-bishan-t1_9x16.png"]],
    ["102-c02-bishan-t1", "excluded", "image", ["_excluded/Bishan/102-c02-bishan-t1_4x5.png"]],
    ["103-v01-bishan-instagram-video", "kept (not looked at)", "video", ["Bishan/103-v01-bishan-instagram-video_9x16.mp4"]],
  ]);
});

test("GX2 the export: one folder per batch and ad set, the kept ads only by default, ads.csv and copy.txt as the ads read, the README; written to exports/, listed", () => {
  const { dir } = gym();
  const lines = [];
  const r = exportGym({ brandDir: dir, batches: ["2026-12-01-a"], now: new Date("2026-12-18T09:00:00Z"), log: (l) => lines.push(l) });
  assert.equal(r.parts.length, 1);
  assert.equal(r.parts[0].file, "test-gym-ads-2026-12-18.zip");
  assert.deepEqual([r.ads, r.files], [2, 3]);
  assert.ok(lines.includes(`EXPORT test-gym-ads-2026-12-18.zip ${r.parts[0].bytes}`), "the run says each file it wrote");
  const buf = readFileSync(r.parts[0].path);
  assert.deepEqual(namesIn(buf), [
    "Test Gym/2026-12-01-a/ads.csv", "Test Gym/2026-12-01-a/copy.txt",
    "Test Gym/2026-12-01-a/Bishan/101-c01-bishan-t1_4x5.png", "Test Gym/2026-12-01-a/Bishan/101-c01-bishan-t1_9x16.png",
    "Test Gym/2026-12-01-a/Bishan/103-v01-bishan-instagram-video_9x16.mp4", "README.txt",
  ]);
  const copy = copyText(join(dir, "outputs", "2026-12-01-a"), { brief: { locations: ["BISHAN", "ANG MO KIO"] }, profile: {}, ads: adsOf(join(dir, "outputs", "2026-12-01-a")) });
  assert.match(copy, /COPIES · 1 kept \(the button reads "Sign up"\)/);
  assert.match(copy, /1\. \(Bishan\)\nPeople in Bishan: tap Sign up for the 6 Week Reset\.\n\n1\. \(Ang Mo Kio\)\nPeople in Ang Mo Kio: tap Sign up/, "the area and the button filled, once per area");
  assert.match(copy, /HEADLINES · 1 kept[^]*6 Week Reset in Bishan/);
  assert.match(copy, /THIS VIDEO'S OWN COPY · 103-v01-bishan-instagram-video[^]*This member's own story\./);
  assert.ok(!copy.includes("Not kept"), "an excluded copy is never in it");
  if (hasUnzip) {
    const x = join(dir, "x"); execFileSync("unzip", ["-tq", r.parts[0].path]); execFileSync("unzip", ["-q", r.parts[0].path, "-d", x]);
    const csv = readFileSync(join(x, "Test Gym", "2026-12-01-a", "ads.csv"), "utf8").split("\n");
    assert.equal(csv[0], "ad set,ad,kept,kind,format,feed image,9x16 image,video,on Facebook (ad id),status,leads,spend,cost per lead,results read");
    assert.equal(csv[1], "Bishan,101-c01-bishan-t1,kept,image,,Bishan/101-c01-bishan-t1_4x5.png,Bishan/101-c01-bishan-t1_9x16.png,,,,,,,");
    assert.match(readFileSync(join(x, "README.txt"), "utf8"), /^Test Gym: 2 ads from 1 batch \(the kept ads\)\. Exported 2026-12-18\./);
  }
  // A second export the same day takes another name, and both are listed.
  const r2 = exportGym({ brandDir: dir, batches: ["2026-12-01-a"], all: true, now: new Date("2026-12-18T10:00:00Z") });
  assert.equal(r2.parts[0].file, "test-gym-ads-2026-12-18-2.zip");
  assert.ok(namesIn(readFileSync(r2.parts[0].path)).includes("Test Gym/2026-12-01-a/_excluded/Bishan/102-c02-bishan-t1_4x5.png"), "every ad: the excluded one in its own folder");
  assert.deepEqual(listExports(dir).map((e) => e.file).sort(), ["test-gym-ads-2026-12-18-2.zip", "test-gym-ads-2026-12-18.zip"]);
  assert.throws(() => exportGym({ brandDir: dir, batches: ["2026-12-04-none-kept"] }), /no kept ads/);
  assert.throws(() => exportGym({ brandDir: dir, batches: [] }), /no batch chosen/);
});

test("GX3 a large export is split into parts under the limit, each a whole zip that opens by itself; a half-written part is cleared before the next export", () => {
  const { dir } = gym();
  mkdirSync(join(dir, "exports"), { recursive: true });
  writeFileSync(join(dir, "exports", "old.part-1.zip.tmp"), "half");
  const r = exportGym({ brandDir: dir, batches: ["2026-12-01-a", "2026-12-03-merged"], all: true, now: new Date("2026-12-18T09:00:00Z"), max: 1500 });
  assert.ok(r.parts.length >= 3, `${r.parts.length} parts`);
  assert.deepEqual(r.parts.map((p) => p.file), r.parts.map((_, i) => `test-gym-ads-2026-12-18-part-${i + 1}-of-${r.parts.length}.zip`));
  const names = r.parts.flatMap((p) => namesIn(readFileSync(p.path)));
  assert.equal(names.length, new Set(names).size, "every file once");
  assert.equal(names.filter((n) => /\.(png|mp4)$/.test(n)).length, r.files);
  for (const p of r.parts) { if (hasUnzip) execFileSync("unzip", ["-tq", p.path]); assert.ok(p.files >= 1); }
  assert.deepEqual(readdirSync(join(dir, "exports")).filter((f) => f.endsWith(".tmp")), [], "nothing half-written is left");
});
