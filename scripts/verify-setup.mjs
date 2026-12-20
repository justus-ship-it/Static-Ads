#!/usr/bin/env node
/**
 * Is this Mac ready to run the app, with nothing lost on the way here? (2026-12-20, the move to a new MacBook.)
 *
 *   node scripts/verify-setup.mjs --write-manifest      on the old Mac: every file of the data the repo never holds
 *                                                       (brands/, library/, swipe/, plans/, Reference-Sep-10/, .env,
 *                                                       .claude/settings.local.json), its size and its checksum →
 *                                                       plans/move-manifest-{date}.json (gitignored, travels with the data)
 *   node scripts/verify-setup.mjs                       on the new Mac: the tools, the keys (by name — a value is never
 *                                                       printed), the data against the newest manifest, Meta and Gemini
 *                                                       answering (read-only, free), and the panel starting
 *   node scripts/verify-setup.mjs --tests               … and the whole test suite (one file at a time; several minutes)
 *   --manifest <file>   a manifest other than the newest · --offline   no Meta or Gemini call · --no-panel
 *
 * Read-only: nothing is installed, changed or sent anywhere but Meta's and Google's own "who am I" answers.
 * Exit 0 when every check passes, 1 otherwise.
 */
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readdirSync, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { join, relative, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawn } from "node:child_process";
import { parseArgs } from "node:util";
import { hostname } from "node:os";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const AREAS = ["brands", "library", "swipe", "plans", "Reference-Sep-10"];
const SINGLE = [".env", ".claude/settings.local.json"];
const SKIP = /(^|\/)(\.DS_Store|move-manifest-[^/]*\.json)$/;
const KEYS = { GEMINI_KEY: true, META_ACCESS_TOKEN: true, META_APP_ID: true, META_APP_SECRET: true, APIFY_TOKEN: false, GOOGLE_PLACES_KEY: false, FAL_KEY: false };
const CHROME = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

function walk(dir, out = []) {
  let list = []; try { list = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of list) {
    const p = join(dir, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) walk(p, out); else if (e.isFile()) out.push(p);
  }
  return out;
}
const sha = (file) => new Promise((ok, bad) => { const h = createHash("sha256"); createReadStream(file).on("data", (d) => h.update(d)).on("end", () => ok(h.digest("hex"))).on("error", bad); });
/** The area a file is counted under: each gym on its own, every other folder whole. */
const areaOf = (rel) => rel.startsWith("brands/") ? rel.split("/").slice(0, 2).join("/") : rel.split("/")[0] === ".claude" ? rel : AREAS.find((a) => rel === a || rel.startsWith(`${a}/`)) || rel;

async function writeManifest(out) {
  const files = {}, areas = {};
  const all = [...AREAS.flatMap((a) => walk(join(ROOT, a))), ...SINGLE.map((f) => join(ROOT, f)).filter(existsSync)];
  let n = 0;
  for (const abs of all) {
    const rel = relative(ROOT, abs); if (SKIP.test(rel)) continue;
    const st = statSync(abs); files[rel] = [st.size, await sha(abs)];
    const a = areas[areaOf(rel)] ||= { files: 0, bytes: 0 }; a.files++; a.bytes += st.size;
    if (++n % 2000 === 0) process.stdout.write(`  ${n} files…\n`);
  }
  for (const [name, a] of Object.entries(areas)) a.sha = createHash("sha256").update(Object.keys(files).filter((f) => areaOf(f) === name).sort().map((f) => `${f}\t${files[f][0]}\t${files[f][1]}`).join("\n")).digest("hex");
  const m = { made: new Date().toISOString(), host: hostname(), node: process.version, root: ROOT, areas, files };
  mkdirSync(dirname(out), { recursive: true }); writeFileSync(out, JSON.stringify(m));
  const bytes = Object.values(areas).reduce((s, a) => s + a.bytes, 0);
  console.log(`Manifest written: ${relative(ROOT, out)} — ${Object.keys(files).length} files, ${(bytes / 1073741824).toFixed(1)} GB in ${Object.keys(areas).length} areas.`);
  for (const [name, a] of Object.entries(areas).sort()) console.log(`  ${name.padEnd(34)} ${String(a.files).padStart(6)} files  ${(a.bytes / 1048576).toFixed(0).padStart(7)} MB`);
}

const results = [];
const say = (ok, what, note = "") => { results.push(ok); console.log(`${ok === true ? "✓" : ok === null ? "·" : "✗"} ${what}${note ? ` — ${note}` : ""}`); };
const run = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim(); } catch { return null; } };

function checkTools() {
  console.log("\nTools");
  const major = Number(process.versions.node.split(".")[0]);
  say(major >= 22, `Node ${process.version}`, major >= 22 ? "" : "Node 22 or newer is needed: brew install node");
  for (const [cmd, args, fix] of [["ffmpeg", ["-version"], "brew install ffmpeg"], ["ffprobe", ["-version"], "brew install ffmpeg"], ["whisper-cli", ["--help"], "brew install whisper-cpp"], ["gh", ["--version"], "brew install gh, then gh auth login"], ["git", ["--version"], "xcode-select --install"]]) {
    const out = run("/bin/sh", ["-c", `command -v ${cmd}`]);
    say(!!out, cmd, out ? out : `not found: ${fix}`);
  }
  const clt = run("xcode-select", ["-p"]), swift = run("/bin/sh", ["-c", "command -v swiftc"]);
  say(!!(clt && swift), "Xcode command-line tools (swiftc, for the face finder)", clt && swift ? clt : "xcode-select --install");
  say(existsSync(CHROME), "Google Chrome", existsSync(CHROME) ? "" : `not at ${CHROME}: install Chrome (it draws every ad)`);
  say(existsSync(join(ROOT, "node_modules")), "node_modules", existsSync(join(ROOT, "node_modules")) ? "" : "run npm install in the repo");
  const model = join(ROOT, "library/models/ggml-small.en.bin");
  say(existsSync(model), "whisper model (library/models/ggml-small.en.bin)", existsSync(model) ? "" : "missing: it came with library/ on the old Mac");
}

function envKeys() {
  const file = join(ROOT, ".env"), keys = {};
  if (!existsSync(file)) return null;
  for (const line of readFileSync(file, "utf8").split("\n")) { const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/); if (m) keys[m[1]] = m[2].replace(/^["']|["']$/g, "").trim().length > 0; }
  return keys;
}
function checkKeys() {
  console.log("\nKeys (.env — names only, never a value)");
  const k = envKeys();
  if (!k) return say(false, ".env", "not found in the repo folder: copy it from the old Mac (it is never on GitHub)");
  for (const [name, needed] of Object.entries(KEYS)) say(k[name] ? true : needed ? false : null, name, k[name] ? "set" : needed ? "missing or empty" : "not set (optional)");
}

async function checkData(file) {
  console.log("\nData against the manifest");
  if (!file) { const dir = join(ROOT, "plans"); const list = existsSync(dir) ? readdirSync(dir).filter((f) => /^move-manifest-.*\.json$/.test(f)).sort() : []; file = list.length ? join(dir, list.at(-1)) : null; }
  if (!file || !existsSync(file)) return say(false, "manifest", "none found in plans/: was plans/ brought over? (write one on the old Mac with --write-manifest)");
  const m = JSON.parse(readFileSync(file, "utf8")), made = Date.parse(m.made);
  console.log(`  ${relative(ROOT, file)}: made ${m.made} on ${m.host}, ${Object.keys(m.files).length} files`);
  const missing = [], changed = [], used = [];
  let n = 0;
  for (const [rel, [size, sum]] of Object.entries(m.files)) {
    const abs = join(ROOT, rel);
    if (!existsSync(abs)) { missing.push(rel); continue; }
    const st = statSync(abs);
    if (st.size !== size || (await sha(abs)) !== sum) (st.mtimeMs > made ? used : changed).push(rel);
    if (++n % 4000 === 0) process.stdout.write(`  ${n} checked…\n`);
  }
  const byArea = (list) => Object.entries(list.reduce((o, f) => ((o[areaOf(f)] = (o[areaOf(f)] || 0) + 1), o), {})).map(([a, c]) => `${a} ${c}`).join(", ");
  for (const [name, a] of Object.entries(m.areas).sort()) {
    const miss = missing.filter((f) => areaOf(f) === name).length, ch = changed.filter((f) => areaOf(f) === name).length;
    say(!miss && !ch, name, `${a.files} files, ${(a.bytes / 1048576).toFixed(0)} MB${miss ? ` · ${miss} MISSING` : ""}${ch ? ` · ${ch} different` : ""}`);
  }
  if (missing.length) console.log(`  Missing (first 15): ${missing.slice(0, 15).join(", ")}`);
  if (changed.length) console.log(`  Different, and not touched since the manifest (first 15): ${changed.slice(0, 15).join(", ")}`);
  if (used.length) say(null, "changed since the manifest was made", `${used.length} files the app rewrote while in use (${byArea(used)}): expected, not a loss`);
}

async function checkOnline() {
  console.log("\nOnline (read-only, free)");
  try {
    const { graphClient, metaConfig } = await import("../skills/references/meta-api.mjs");
    const cfg = metaConfig();
    if (!cfg.token) say(false, "Meta", "no META_ACCESS_TOKEN");
    else { const me = await graphClient({ config: cfg }).me(); say(!!me?.id, "Meta answers", me?.name ? `as ${me.name}` : ""); }
  } catch (e) { say(false, "Meta", String(e.message || e).replace(/EAA[A-Za-z0-9]+/g, "[token]").slice(0, 200)); }
  try {
    const k = (readFileSync(join(ROOT, ".env"), "utf8").match(/^\s*GEMINI_KEY\s*=\s*(.+)$/m)?.[1] || "").replace(/^["']|["']$/g, "").trim();
    if (!k) say(false, "Gemini", "no GEMINI_KEY");
    else { const r = await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", { headers: { "x-goog-api-key": k } }); say(r.ok, "Gemini answers", r.ok ? "" : `HTTP ${r.status}`); }
  } catch (e) { say(false, "Gemini", String(e.message || e).slice(0, 200)); }
}

async function checkPanel() {
  console.log("\nPanel");
  const port = 4391;
  const child = spawn(process.execPath, [join(ROOT, "ui/server.mjs"), "--port", String(port)], { cwd: ROOT, env: { ...process.env, PANEL_WEEKLY: "0" }, stdio: "ignore" });
  let ok = false;
  for (let i = 0; i < 40 && !ok; i++) { await new Promise((r) => setTimeout(r, 250)); try { const r = await fetch(`http://localhost:${port}/api/status`); ok = r.ok; } catch {} }
  let gyms = null; try { gyms = (await (await fetch(`http://localhost:${port}/api/clients`)).json()).clients?.length ?? null; } catch {}
  child.kill("SIGTERM");
  say(ok, "the panel starts", ok ? `${gyms ?? "?"} gyms listed (started on port ${port} for this check, then stopped)` : "it did not answer within 10 s: run npm run panel and read what it says");
}

function runTests() {
  console.log("\nTests (one file at a time — several minutes)");
  const line = readFileSync(join(ROOT, "CLAUDE.md"), "utf8").match(/node --test ([^`]+)`/)?.[1];
  if (!line) return say(false, "tests", "the test command was not found in CLAUDE.md");
  try { const out = execFileSync("/bin/bash", ["-c", `node --test --test-concurrency=1 ${line}`], { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] }); const m = out.match(/ℹ pass (\d+)[\s\S]*ℹ fail (\d+)/); say(m && m[2] === "0", "test suite", m ? `${m[1]} passed, ${m[2]} failed` : "finished"); }
  catch (e) { const m = String(e.stdout || "").match(/ℹ pass (\d+)[\s\S]*ℹ fail (\d+)/); say(false, "test suite", m ? `${m[1]} passed, ${m[2]} failed` : "did not finish"); }
}

const { values: a } = parseArgs({ options: { "write-manifest": { type: "boolean" }, out: { type: "string" }, manifest: { type: "string" }, tests: { type: "boolean" }, offline: { type: "boolean" }, "no-panel": { type: "boolean" } } });
if (a["write-manifest"]) {
  await writeManifest(a.out || join(ROOT, "plans", `move-manifest-${new Date().toISOString().slice(0, 10)}.json`));
} else {
  console.log(`Checking ${ROOT} on ${hostname()}`);
  checkTools(); checkKeys(); await checkData(a.manifest);
  if (!a.offline) await checkOnline();
  if (!a["no-panel"]) await checkPanel();
  if (a.tests) runTests();
  const bad = results.filter((x) => x === false).length;
  console.log(bad ? `\n${bad} check${bad === 1 ? "" : "s"} failed: see the lines marked ✗.` : "\nEverything checked is in place.");
  process.exit(bad ? 1 : 0);
}
