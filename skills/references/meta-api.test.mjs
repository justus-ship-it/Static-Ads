/**
 * Tests for the Meta link (meta-api.mjs): a fake Graph API on this machine answers every call, so
 * the tests prove what the client sends, how it pages, how it explains Meta's errors, and how a
 * gym's chosen assets are resolved — with no token ever leaving the process.
 *
 *   node --test skills/references/meta-api.test.mjs
 */

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHmac } from "node:crypto";
import { metaConfig, metaKeyNames, metaKeySuffix, graphClient, checkLink, appsecretProof, scrubTokens, explainError, MetaError, META_API_VERSION, actId } from "./meta-api.mjs";

const TOKEN = "EAA" + "t".repeat(60), SECRET = "s3cr3t-app-secret", APP = "1234567890";
let server, url, calls = [];
/** What the fake Graph answers, by path (after the version). Tests may override entries. */
const answers = {
  "me": () => ({ id: "9001", name: "strategym-panel" }),
  "me/adaccounts": (q) => (q.get("after") === "c1"
    ? { data: [{ id: "act_222", account_id: "222", name: "IronHaus Ads", currency: "SGD", account_status: 2 }], paging: { cursors: { before: "c1", after: "c2" } } }
    : { data: [{ id: "act_111", account_id: "111", name: "Sculpt Society Ads", currency: "SGD", account_status: 1, timezone_name: "Asia/Singapore", business: { id: "555", name: "Sculpt Society" } }], paging: { cursors: { before: "c0", after: "c1" }, next: "https://graph.facebook.com/next" } }),
  "me/accounts": () => ({ data: [{ id: "77", name: "Sculpt Society", category: "Gym/Physical Fitness Center", instagram_business_account: { id: "88", username: "sculptsociety" } }, { id: "78", name: "IronHaus", category: "Gym" }] }),
  "me/businesses": () => ({ data: [{ id: "555", name: "Sculpt Society" }, { id: "999", name: "Strategym" }] }),
  "77": (q) => (q.get("fields") === "access_token" ? { access_token: "PAGE-TOKEN-77" } : { id: "77", name: "Sculpt Society", instagram_business_account: { id: "88", username: "sculptsociety" } }),
  "77/leadgen_forms": () => ({ data: [{ id: "4001", name: "12 Week Reset", status: "ACTIVE", leads_count: 12 }, { id: "4002", name: "Old form", status: "ARCHIVED" }] }),
  "act_111/adspixels": () => ({ data: [{ id: "6001", name: "Sculpt pixel", last_fired_time: "2026-09-12T10:00:00+0000" }] }),
  "act_111/instagram_accounts": () => ({ data: [{ id: "88", username: "sculptsociety" }, { id: "86", username: "sculpt_old" }] }),
  "act_111/adsets": () => ({ data: [
    { id: "s1", name: "0715 Thomson | Fit Fathers", targeting: { geo_locations: { places: [{ key: "107327800879305", name: "6 Sin Ming Road, Tower 2", latitude: "1.353055", longitude: "103.836321", radius: 5, distance_unit: "kilometer" }], location_types: ["home", "recent"] } } },
    { id: "s2", name: "0331 Thomson | Abs", targeting: { geo_locations: { places: [{ key: "107327800879305", name: "6 Sin Ming Road, Tower 2", latitude: "1.353055", longitude: "103.836321", radius: 5 }], location_types: ["home", "recent"] } } },
    { id: "s3", name: "Bishan test", targeting: { geo_locations: { custom_locations: [{ latitude: 1.3524823, longitude: 103.835747, radius: 3, distance_unit: "kilometer" }], location_types: ["home"] } } },
    { id: "s4", name: "no geo" },
  ] }),
  "search": (q) => (q.get("type") === "adgeolocationmeta" ? { data: { places: Object.fromEntries(JSON.parse(q.get("places")).filter((k) => k === "107327800879305").map((k) => [k, { key: k, type: "place", name: "6 Sin Ming Road, Tower 2", address_string: "Singapore, Singapore", latitude: "1.353055", longitude: "103.836321", country_code: "SG" }])) } } : { data: [] }),
  "act_111": () => ({ id: "act_111", account_id: "111", name: "Sculpt Society Ads", currency: "SGD", account_status: 1 }),
  "act_333": () => ({ id: "act_333", account_id: "333", name: "Foreign account", currency: "USD", account_status: 1 }),
};
const errorFor = (path) => null;
let errorHook = errorFor;

before(async () => {
  server = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://x");
    const path = u.pathname.replace(`/${META_API_VERSION}/`, "");
    if (req.method === "POST") {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks), type = req.headers["content-type"] || "", boundary = type.match(/^multipart\/form-data;\s*boundary=(.+)$/)?.[1];
      if (boundary) {
        // An upload (a video): each field as it is, the file as its size, name and type.
        for (const part of raw.toString("latin1").split("--" + boundary).slice(1, -1)) {
          const cut = part.indexOf("\r\n\r\n"), head = part.slice(0, cut), data = part.slice(cut + 4, -2), name = head.match(/name="([^"]+)"/)?.[1], file = head.match(/filename="([^"]*)"/);
          if (file) { u.searchParams.set(name + "_bytes", String(data.length)); u.searchParams.set(name + "_name", file[1]); u.searchParams.set(name + "_type", head.match(/content-type:\s*(\S+)/i)?.[1] || ""); }
          else u.searchParams.set(name, Buffer.from(data, "latin1").toString("utf8"));
        }
      } else for (const [k, v] of new URLSearchParams(raw.toString())) u.searchParams.set(k, v);
    }
    calls.push({ path, q: u.searchParams, version: u.pathname.split("/")[1], method: req.method });
    const err = errorHook(path, u.searchParams);
    if (err) { res.writeHead(err.status || 400, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: err.error })); }
    if (!path.startsWith("img-") && u.searchParams.get("access_token") !== TOKEN && !(path.endsWith("/leadgen_forms") && u.searchParams.get("access_token") === "PAGE-TOKEN-77")) { res.writeHead(400, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: { message: "Invalid OAuth access token", code: 190, type: "OAuthException" } })); }
    const a = answers[path];
    if (!a) { res.writeHead(404, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: { message: `Unsupported get request. Object with ID '${path}' does not exist`, code: 803, type: "GraphMethodException" } })); }
    const body = a(u.searchParams);
    if (Buffer.isBuffer(body)) { res.writeHead(200, { "content-type": "image/png" }); return res.end(body); }
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(body));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());
const config = () => ({ token: TOKEN, appId: APP, appSecret: SECRET, graphUrl: url });
const client = () => graphClient({ config: config() });

test("M1 every call carries the token and appsecret_proof on the pinned version and asks for exactly the fields it needs; paging is followed; a Page's lead forms use that Page's own token; no token is ever in a message", async () => {
  calls = [];
  const c = client();
  const me = await c.me();
  assert.deepEqual(me, { id: "9001", name: "strategym-panel" });
  assert.equal(calls[0].version, META_API_VERSION);
  assert.equal(calls[0].q.get("access_token"), TOKEN);
  assert.equal(calls[0].q.get("appsecret_proof"), createHmac("sha256", SECRET).update(TOKEN).digest("hex"));
  assert.equal(appsecretProof(TOKEN, SECRET), calls[0].q.get("appsecret_proof"));
  assert.equal(calls[0].q.get("fields"), "id,name");
  const accounts = await c.adAccounts();
  assert.deepEqual(accounts.map((a) => a.id), ["act_111", "act_222"], "both pages of the edge");
  const pageCalls = calls.filter((x) => x.path === "me/adaccounts");
  assert.equal(pageCalls.length, 2); assert.equal(pageCalls[1].q.get("after"), "c1"); assert.equal(pageCalls[0].q.get("limit"), "100");
  assert.match(pageCalls[0].q.get("fields"), /account_status/);
  const forms = await c.leadForms("77");
  assert.deepEqual(forms.map((f) => f.id), ["4001", "4002"]);
  const fc = calls.find((x) => x.path === "77/leadgen_forms");
  assert.equal(fc.q.get("access_token"), "PAGE-TOKEN-77", "the Page's own token, fetched for the call");
  assert.equal(fc.q.get("appsecret_proof"), appsecretProof("PAGE-TOKEN-77", SECRET), "proof for that token");
  // Without an app secret the proof is left out (and the CLI warns); with one it is always there.
  calls = [];
  await graphClient({ config: { ...config(), appSecret: "" } }).me();
  assert.equal(calls[0].q.has("appsecret_proof"), false);
  // Errors in words, never carrying the token.
  for (const [code, re] of [[190, /token is invalid or has expired/], [10, /not allowed to do this/], [200, /not allowed/], [4, /rate-limiting/], [100, /did not accept the request/], [803, /knows no object/]]) {
    errorHook = () => ({ status: 400, error: { message: `boom ${TOKEN} access_token=${TOKEN}`, code, type: "OAuthException", fbtrace_id: "A1" } });
    try {
      await assert.rejects(c.me(), (e) => { assert.ok(e instanceof MetaError); assert.match(e.message, re); assert.equal(e.code, code); assert.equal(e.trace, "A1"); assert.ok(!e.message.includes(TOKEN), "no token in the message"); return true; });
    } finally { errorHook = errorFor; }
  }
  assert.ok(!scrubTokens(`x ${TOKEN} y access_token=${TOKEN}&z`).includes(TOKEN));
  assert.match(explainError({ message: "m", code: 190 }), /generate a new system-user token/);
  assert.throws(() => graphClient({ config: { ...config(), token: "" } }), /no META_ACCESS_TOKEN/);
  await assert.rejects(graphClient({ config: { ...config(), graphUrl: "http://127.0.0.1:1" } }).me(), /could not reach Meta/);
  assert.equal(actId("111"), "act_111"); assert.equal(actId("act_111"), "act_111");
});

test("M2 the link for a gym: who the token is, what it can act on, and the chosen assets resolved — currency, status, the Page's Instagram, its forms, the account's pixels — with problems in words", async () => {
  const profile = { locale: { currency: "SGD" }, meta_assets: { ad_account_id: "act_111", page_id: "77", instagram_user_id: "88", pixel_id: "6001", lead_form_id: "4001", business_id: "555" } };
  const r = await checkLink(profile, { client: client() });
  assert.deepEqual(r.chosen.instagram_accounts, [{ id: "88", username: "sculptsociety" }, { id: "86", username: "sculpt_old" }], "the Instagram accounts connected to the ad account");
  assert.deepEqual(r.chosen.history_pins.map((p) => [p.kind, p.key, p.name, p.radius_km, p.adsets, p.example]), [["place", "107327800879305", "6 Sin Ming Road, Tower 2", 5, 2, "0715 Thomson | Fit Fathers"], ["point", null, null, 3, 1, "Bishan test"]], "the pins the account already targets, most used first");
  assert.deepEqual(await client().places(["107327800879305", "55555"]), [{ key: "107327800879305", name: "6 Sin Ming Road, Tower 2", address: "Singapore, Singapore", lat: 1.353055, lng: 103.836321, country: "SG" }], "a key Meta does not know is simply absent");
  // The legacy actor id still resolves; with none chosen, the account's only Instagram account, else the Page's.
  assert.equal((await checkLink({ meta_assets: { ad_account_id: "act_111", page_id: "77", instagram_actor_id: "86" } }, { client: client() })).chosen.instagram.username, "sculpt_old");
  answers["act_111/instagram_accounts"] = () => ({ data: [{ id: "86", username: "sculpt_old" }] });
  assert.equal((await checkLink({ meta_assets: { ad_account_id: "act_111", page_id: "77" } }, { client: client() })).chosen.instagram.id, "86", "the account's only one");
  answers["act_111/instagram_accounts"] = () => ({ data: [] });
  assert.equal((await checkLink({ meta_assets: { ad_account_id: "act_111", page_id: "77" } }, { client: client() })).chosen.instagram.id, "88", "else the Page's");
  answers["act_111/instagram_accounts"] = () => ({ data: [{ id: "88", username: "sculptsociety" }, { id: "86", username: "sculpt_old" }] });
  assert.equal(r.version, META_API_VERSION);
  assert.equal(r.me.name, "strategym-panel");
  assert.deepEqual(r.accounts.map((a) => [a.id, a.status]), [["act_111", "active"], ["act_222", "disabled"]]);
  assert.deepEqual(r.pages.map((p) => [p.id, p.instagram?.username || null]), [["77", "sculptsociety"], ["78", null]]);
  assert.deepEqual(r.businesses.map((b) => b.id), ["555", "999"]);
  assert.equal(r.chosen.account.name, "Sculpt Society Ads"); assert.equal(r.chosen.account.timezone, "Asia/Singapore");
  assert.equal(r.chosen.page.name, "Sculpt Society"); assert.deepEqual(r.chosen.instagram, { id: "88", username: "sculptsociety" });
  assert.deepEqual(r.chosen.forms.map((f) => f.id), ["4001", "4002"]);
  assert.deepEqual(r.chosen.pixels.map((p) => p.id), ["6001"]);
  assert.deepEqual(r.problems, []); assert.deepEqual(r.warnings, []);
  // The digits-only account id is the same account.
  const r2 = await checkLink({ ...profile, meta_assets: { ...profile.meta_assets, ad_account_id: "111" } }, { client: client() });
  assert.equal(r2.chosen.account.id, "act_111"); assert.deepEqual(r2.problems, []);
  // Wrong choices are said in words: a pixel not on the account, an archived form, an Instagram account not the Page's,
  // a foreign currency, a disabled account, an account or Page the system user cannot act on.
  const bad = await checkLink({ locale: { currency: "SGD" }, meta_assets: { ad_account_id: "act_333", page_id: "77", instagram_user_id: "89", pixel_id: "6009", lead_form_id: "4002", business_id: "123" } }, { client: client() });
  assert.ok(bad.problems.some((p) => /bills in USD; the profile's budgets are in SGD/.test(p)), bad.problems.join("\n"));
  assert.ok(bad.problems.some((p) => /pixel 6009 is not one of the ad account's pixels/.test(p)));
  assert.ok(bad.problems.some((p) => /lead form "Old form" is archived/.test(p)));
  assert.ok(bad.problems.some((p) => /Instagram account 89 is not one connected to this ad account or Page \(88 @sculptsociety\)/.test(p)), bad.problems.join("\n"));
  assert.ok(bad.warnings.some((w) => /act_333 is not among the accounts assigned/.test(w)));
  assert.ok(bad.warnings.some((w) => /business portfolio 123 is not one the token can see/.test(w)));
  const disabled = await checkLink({ meta_assets: { ad_account_id: "act_222" } }, { client: client() });
  assert.ok(disabled.problems.some((p) => /ad account is disabled/.test(p)));
  const unknown = await checkLink({ meta_assets: { ad_account_id: "act_444", page_id: "79" } }, { client: client() });
  assert.ok(unknown.problems.some((p) => /^ad account: .*knows no object/.test(p)), unknown.problems.join("\n"));
  assert.ok(unknown.problems.some((p) => /^Page: .*knows no object/.test(p)));
  assert.equal(unknown.chosen.account, null); assert.deepEqual(unknown.chosen.forms, []);
  // Nothing chosen yet: the lists alone, no lookups.
  calls = [];
  const none = await checkLink({}, { client: client() });
  assert.deepEqual(none.chosen, { account: null, page: null, instagram: null, instagram_accounts: [], forms: [], pixels: [], history_pins: [] });
  assert.ok(!calls.some((c) => /leadgen_forms|adspixels/.test(c.path)));
  assert.ok(!JSON.stringify([r, bad, unknown, none]).includes(TOKEN) && !JSON.stringify([r, bad]).includes("PAGE-TOKEN"), "no token in what the panel is given");
});

test("M3 the keys come from .env per gym — the gym's own suffixed keys first, shared keys after; the environment wins for a name (empty there means none); placeholders count as missing; the endpoint can be pointed elsewhere", () => {
  const d = mkdtempSync(join(tmpdir(), "meta-env-"));
  try {
    const envFile = join(d, ".env");
    writeFileSync(envFile, `GEMINI_KEY=x\nMETA_ACCESS_TOKEN="${TOKEN}"\nMETA_APP_ID=${APP}\nMETA_APP_SECRET=${SECRET}\n`);
    let c = metaConfig({ env: {}, envFile });
    assert.deepEqual([c.token, c.appId, c.appSecret, c.graphUrl], [TOKEN, APP, SECRET, "https://graph.facebook.com"]);
    assert.deepEqual(c.used, { META_ACCESS_TOKEN: "META_ACCESS_TOKEN", META_APP_ID: "META_APP_ID", META_APP_SECRET: "META_APP_SECRET" });
    c = metaConfig({ env: { META_ACCESS_TOKEN: "", META_GRAPH_URL: url }, envFile });
    assert.equal(c.token, ""); assert.equal(c.graphUrl, url); assert.equal(c.appSecret, SECRET, "the other keys still come from the file");
    writeFileSync(envFile, "META_ACCESS_TOKEN=your-meta-system-user-token-here\nMETA_APP_ID=your-meta-app-id-here\nMETA_APP_SECRET=paste-here\n");
    c = metaConfig({ env: {}, envFile });
    assert.deepEqual([c.token, c.appId, c.appSecret], ["", "", ""], "the example's placeholders are not keys");
    assert.equal(metaConfig({ env: {}, envFile: join(d, "none") }).token, "");
    // Per gym: one app per business portfolio, so each gym has its own keys; the shared ones fill any gap.
    assert.deepEqual(metaKeyNames("sculpt-society"), { META_ACCESS_TOKEN: "META_ACCESS_TOKEN_SCULPT_SOCIETY", META_APP_ID: "META_APP_ID_SCULPT_SOCIETY", META_APP_SECRET: "META_APP_SECRET_SCULPT_SOCIETY" });
    assert.equal(metaKeySuffix("iron-haus-2"), "_IRON_HAUS_2");
    writeFileSync(envFile, `META_ACCESS_TOKEN=${TOKEN}\nMETA_APP_ID=${APP}\nMETA_APP_SECRET=${SECRET}\nMETA_ACCESS_TOKEN_SCULPT_SOCIETY=${TOKEN}sculpt\nMETA_APP_ID_SCULPT_SOCIETY=9999999999\n`);
    c = metaConfig({ env: {}, envFile, gym: "sculpt-society" });
    assert.deepEqual([c.token, c.appId, c.appSecret], [TOKEN + "sculpt", "9999999999", SECRET], "its own token and app id; the shared secret fills the gap");
    assert.deepEqual(c.used, { META_ACCESS_TOKEN: "META_ACCESS_TOKEN_SCULPT_SOCIETY", META_APP_ID: "META_APP_ID_SCULPT_SOCIETY", META_APP_SECRET: "META_APP_SECRET" });
    c = metaConfig({ env: {}, envFile, gym: "iron-haus" });
    assert.deepEqual([c.token, c.used.META_ACCESS_TOKEN], [TOKEN, "META_ACCESS_TOKEN"], "another gym never sees Sculpt Society's keys");
    writeFileSync(envFile, `META_ACCESS_TOKEN_SCULPT_SOCIETY=${TOKEN}sculpt\n`);
    c = metaConfig({ env: {}, envFile, gym: "iron-haus" });
    assert.deepEqual([c.token, c.used.META_ACCESS_TOKEN], ["", null], "and gets nothing when there is no shared key");
    c = metaConfig({ env: { META_ACCESS_TOKEN_SCULPT_SOCIETY: "" }, envFile, gym: "sculpt-society" });
    assert.equal(c.token, "", "the environment's empty value wins over the file for that name");
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("M4 one of everything (meta-publish): the payloads are built from the profile and the ad — cents budget, the pin, the callout's gender, PAUSED everywhere, the lead form on the button, placeholders that say so, Singapore's category, identity and 1-day click window; a missing id stops it before any call; the identity is read from the account's existing ad sets", async () => {
  const { buildTestOne, placeholderWords, genderFor, AD_STATUS, adsManagerUrl, NEVER_ADVANTAGE, geoFor } = await import("./meta-publish.mjs");
  const profile = { display_name: "Sculpt Society", gym_abbr: "SCS", website: "https://sculptsociety.com.sg", locale: { country: "SG", currency: "SGD" },
    meta_assets: { ad_account_id: "act_111", page_id: "77", lead_form_id: "4001", pixel_id: "6001", singapore_beneficiary_id: "4260400000000001", singapore_payer_id: "4260400000000001" },
    campaign_defaults: { objective: "OUTCOME_LEADS", budget: { amount: 40, currency: "SGD", bid_strategy: "LOWEST_COST_WITHOUT_CAP" }, attribution: { click_window_days: 7, view_window_days: 1 } },
    targeting_defaults: { geo: { radius_pins: [{ label: "Sin Ming", lat: 1.3524823, lng: 103.835747, radius_km: 5, location_types: ["home", "recent"] }] }, demographics: { age_min: 25, age_max: 45 } } };
  const batch = { batch_id: "b1" };
  const ad = { folder: "101-c01-bishan-t3-green-white", file: "101-c01-bishan-t3-green-white/1x1/c01-bishan_1x1_v1.png", words: { location: "BISHAN", audience: "MEN WANTED", offer: "12 Week Total Body Reset", free: false } };
  const p = buildTestOne({ profile, batch, ad, storyFile: "x/9x16/c01_9x16_v1.png", tag: "2026-09-13" });
  assert.equal(p.account, "act_111");
  assert.deepEqual(p.campaign, { name: "SCS | TEST | Leads | 12 Week Total Body Reset | 2026-09-13", objective: "OUTCOME_LEADS", status: "PAUSED", special_ad_categories: [], buying_type: "AUCTION" }, "ad-set budgets by default: the campaign carries none");
  assert.deepEqual([p.adset.daily_budget, p.adset.bid_strategy, p.adset.bid_amount, p.budget], [4000, "LOWEST_COST_WITHOUT_CAP", undefined, { level: "adset", daily: 40, currency: "SGD", bid_strategy: "LOWEST_COST_WITHOUT_CAP", bid_cap: null }]);
  assert.equal(p.adset.name, "SCS_BISHAN_TEST_2026-09-13"); assert.equal(p.adset.status, "PAUSED");
  // Campaign budget instead; a capped strategy carries its bid; an unknown strategy or a missing cap stops the plan.
  const cbo = buildTestOne({ profile: { ...profile, campaign_defaults: { budget: { level: "campaign", amount: 60, currency: "SGD", bid_strategy: "COST_CAP", bid_cap: 15 } } }, batch, ad });
  assert.deepEqual([cbo.campaign.daily_budget, cbo.campaign.bid_strategy, cbo.adset.daily_budget, cbo.adset.bid_strategy, cbo.adset.bid_amount, cbo.budget.level], [6000, "COST_CAP", undefined, undefined, 1500, "campaign"]);
  assert.throws(() => buildTestOne({ profile: { ...profile, campaign_defaults: { budget: { amount: 40, bid_strategy: "COST_CAP" } } }, batch, ad }), /Cost per result goal needs an amount/);
  assert.throws(() => buildTestOne({ profile: { ...profile, campaign_defaults: { budget: { amount: 40, bid_strategy: "MAGIC" } } }, batch, ad }), /bid strategy "MAGIC"/);
  assert.equal(buildTestOne({ profile: { ...profile, campaign_defaults: { budget: {} } }, batch, ad }).adset.daily_budget, 5000, "SGD 50/day when nothing is set");
  // Pins: the one naming the callout (a Meta place by key), else the first (said so); the gender map over the words; never Advantage+.
  const pinned = { ...profile, targeting_defaults: { ...profile.targeting_defaults, geo: { radius_pins: [{ label: "Sin Ming", place_key: "107327800879305", place_name: "6 Sin Ming Road, Tower 2", radius_km: 5 }, { label: "Bishan", lat: 1.35, lng: 103.85, radius_km: 3, location_types: ["home"], callouts: ["BISHAN"] }] }, demographics: { age_min: 25, age_max: 60, callout_genders: { "MEN WANTED": "all" } } } };
  const b1 = buildTestOne({ profile: pinned, batch, ad });
  assert.deepEqual(b1.adset.targeting.geo_locations, { custom_locations: [{ latitude: 1.35, longitude: 103.85, radius: 3, distance_unit: "kilometer" }], location_types: ["home"] });
  assert.deepEqual([b1.pin.label, b1.pin.fallback, b1.adset.targeting.genders, b1.adset.targeting.age_max], ["Bishan", false, undefined, 60], "the owner's map says MEN WANTED is for everyone here");
  const b2 = buildTestOne({ profile: pinned, batch, ad: { ...ad, words: { ...ad.words, location: "ANG MO KIO" } } });
  assert.deepEqual(b2.adset.targeting.geo_locations, { places: [{ key: "107327800879305", radius: 5, distance_unit: "kilometer" }], location_types: ["home", "recent"] }, "a named Meta place, as their own ad sets do");
  assert.deepEqual([b2.pin.label, b2.pin.fallback], ["Sin Ming", true]); assert.match(b2.pin.words, /6 Sin Ming Road, Tower 2 \(Meta place 107327800879305\) · 5 km · the gym's first pin/);
  assert.deepEqual(b1.adset.targeting.targeting_automation, { advantage_audience: 0 }); assert.deepEqual(NEVER_ADVANTAGE, { advantage_audience: 0 });
  assert.equal(JSON.stringify(buildTestOne({ profile: pinned, batch, ad })).includes('"advantage_audience":1'), false);
  assert.throws(() => buildTestOne({ profile: { ...profile, targeting_defaults: { geo: { radius_pins: [{ label: "Only a code", postal_code: "575583" }] } } }, batch, ad }), /no usable radius pin for BISHAN/);
  // The Instagram identity on the creative when the profile has one; none, and Meta picks a Page-backed one (said in the plan).
  assert.equal(p.creative.object_story_spec.instagram_user_id, undefined); assert.equal(p.instagram_user_id, null);
  const ig = buildTestOne({ profile: { ...profile, meta_assets: { ...profile.meta_assets, instagram_user_id: "17841406469590226" } }, batch, ad });
  assert.equal(ig.creative.object_story_spec.instagram_user_id, "17841406469590226"); assert.equal(ig.instagram_user_id, "17841406469590226");
  assert.deepEqual(geoFor({ lat: 1.3, lng: 103.8 }), { custom_locations: [{ latitude: 1.3, longitude: 103.8, radius: 5, distance_unit: "kilometer" }], location_types: ["home", "recent"] });
  assert.deepEqual([p.adset.optimization_goal, p.adset.billing_event, p.adset.destination_type, p.adset.promoted_object], ["LEAD_GENERATION", "IMPRESSIONS", "ON_AD", { page_id: "77" }]);
  assert.deepEqual(p.adset.targeting.geo_locations.custom_locations, [{ latitude: 1.3524823, longitude: 103.835747, radius: 5, distance_unit: "kilometer" }]);
  assert.deepEqual([p.adset.targeting.age_min, p.adset.targeting.age_max, p.adset.targeting.genders, p.adset.targeting.targeting_automation], [25, 45, [1], { advantage_audience: 0 }]);
  assert.deepEqual(p.adset.attribution_spec, [{ event_type: "CLICK_THROUGH", window_days: 1 }], "lead generation only takes a 1-day click window, whatever the profile says for conversions");
  assert.deepEqual(p.adset.regional_regulated_categories, ["SINGAPORE_UNIVERSAL"]);
  assert.deepEqual(p.adset.regional_regulation_identities, { singapore_universal_beneficiary: "4260400000000001", singapore_universal_payer: "4260400000000001" });
  const ld = p.creative.object_story_spec.link_data;
  assert.equal(p.creative.object_story_spec.page_id, "77");
  assert.deepEqual(ld.call_to_action, { type: "SIGN_UP", value: { lead_gen_form_id: "4001" } });
  assert.match(ld.message, /^\[PLACEHOLDER primary text\] 12 Week Total Body Reset at Sculpt Society, Bishan\./); assert.match(ld.name, /^\[PLACEHOLDER headline\]/); assert.match(ld.description, /^\[PLACEHOLDER/);
  assert.equal(ld.link, "https://sculptsociety.com.sg", "a lead ad links to the gym's website (Meta refuses the Page's own address)");
  const features = p.creative.degrees_of_freedom_spec.creative_features_spec;
  assert.equal(features.standard_enhancements, undefined, "the blanket switch is deprecated");
  assert.ok(Object.keys(features).length >= 12 && ["image_touchups", "text_optimizations", "add_text_overlay", "image_templates", "enhance_cta"].every((k) => features[k]?.enroll_status === "OPT_OUT"), "every enhancement that can rewrite the ad is opted out by name");
  assert.throws(() => buildTestOne({ profile: { ...profile, website: "" }, batch, ad }), /must link to an external website/);
  assert.equal(p.ad.status, "PAUSED"); assert.equal(AD_STATUS, "PAUSED");
  assert.equal(p.image.name, "b1__c01-bishan_1x1_v1.png"); assert.equal(p.story.file, "x/9x16/c01_9x16_v1.png");
  assert.equal(adsManagerUrl("act_111", "9"), "https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=111&selected_campaign_ids=9");
  // The owner's own words replace the placeholders; the callout decides the gender; no callout, everyone.
  const own = buildTestOne({ profile, batch, ad: { ...ad, words: { ...ad.words, audience: "LADIES WANTED" } }, words: { message: "m", headline: "h", description: "d" } });
  assert.deepEqual([own.creative.object_story_spec.link_data.message, own.creative.object_story_spec.link_data.name, own.adset.targeting.genders], ["m", "h", [2]]);
  assert.equal(buildTestOne({ profile, batch, ad: { ...ad, words: { ...ad.words, audience: null } } }).adset.targeting.genders, undefined);
  assert.deepEqual([genderFor("MEN WANTED"), genderFor("Fit Fathers"), genderFor("LADIES OF BISHAN"), genderFor("Strong Mothers"), genderFor("EVERYONE")], [[1], [1], [2], [2], null]);
  assert.deepEqual(genderFor("EVERYONE", { targeting_defaults: { demographics: { callout_genders: { EVERYONE: "women" } } } }), [2]);
  // Outside Singapore the regulated fields are left out; a missing id stops the plan.
  const abroad = buildTestOne({ profile: { ...profile, locale: { country: "MY", currency: "MYR" }, campaign_defaults: { ...profile.campaign_defaults, budget: { amount: 40, currency: "MYR" } } }, batch, ad });
  assert.equal(abroad.adset.regional_regulated_categories, undefined); assert.equal(abroad.adset.regional_regulation_identities, undefined);
  assert.throws(() => buildTestOne({ profile: { ...profile, meta_assets: { ...profile.meta_assets, lead_form_id: "" } }, batch, ad }), /missing lead_form_id/);
  assert.throws(() => buildTestOne({ profile: { ...profile, meta_assets: { ...profile.meta_assets, singapore_payer_id: "" } }, batch, ad }), /missing singapore_payer_id .*verified advertiser/);
  assert.throws(() => buildTestOne({ profile: { ...profile, targeting_defaults: { geo: { radius_pins: [] } } }, batch, ad }), /no usable radius pin/);
  assert.throws(() => buildTestOne({ profile: { ...profile, campaign_defaults: { budget: { amount: 40, currency: "USD" } } }, batch, ad }), /budget is in USD/);
  assert.match(placeholderWords({ display_name: "X" }, { words: {} }).message, /PLACEHOLDER/);
  // The verified identity, read from the ad sets the account already runs (the fake carries two categories).
  answers["act_111/adsets"] = () => ({ data: [
    { id: "1", name: "0715 Thomson | Fit Fathers", regional_regulated_categories: ["SINGAPORE_UNIVERSAL"], regional_regulation_identities: { singapore_universal_beneficiary: "4260400000000001", singapore_universal_payer: "4260400000000001" } },
    { id: "2", name: "0331 Thomson | Abs", regional_regulated_categories: ["SINGAPORE_UNIVERSAL"], regional_regulation_identities: { singapore_universal_beneficiary: "4260400000000001", singapore_universal_payer: "4260400000000001" } },
    { id: "3", name: "old", regional_regulated_categories: ["TAIWAN_UNIVERSAL"], regional_regulation_identities: { taiwan_universal_beneficiary: "5", taiwan_universal_payer: "6" } },
    { id: "4", name: "none" },
  ] });
  const ids = await client().regulationIdentities("111");
  assert.deepEqual(ids, [{ category: "SINGAPORE_UNIVERSAL", beneficiary: "4260400000000001", payer: "4260400000000001", adsets: 2, example: "0715 Thomson | Fit Fathers" }, { category: "TAIWAN_UNIVERSAL", beneficiary: "5", payer: "6", adsets: 1, example: "old" }]);
  // The Publish Ads screen's own lookup: one identity is taken into the profile; several are the owner's to choose
  // from; none is said with what to do; a profile that has one is left alone; a gym outside Singapore needs none.
  const { findSingaporeIdentity } = await import("./meta-publish.mjs");
  const fresh = () => ({ locale: { country: "SG" }, meta_assets: { ad_account_id: "act_111" } });
  let p1 = fresh(), f = await findSingaporeIdentity(p1, client());
  assert.deepEqual([f.set.beneficiary, f.choices.length, p1.meta_assets.singapore_beneficiary_id, p1.meta_assets.singapore_payer_id], ["4260400000000001", 1, "4260400000000001", "4260400000000001"], "the Taiwan identity is no Singapore choice");
  assert.equal(p1.meta_assets.labels.singapore_identity, 'from 2 existing ad set(s), e.g. "0715 Thomson | Fit Fathers"');
  const sg = (ben, name) => ({ id: name, name, regional_regulated_categories: ["SINGAPORE_UNIVERSAL"], regional_regulation_identities: { singapore_universal_beneficiary: ben, singapore_universal_payer: ben } });
  answers["act_111/adsets"] = () => ({ data: [sg("111", "a"), sg("222", "b"), sg("222", "c")] });
  p1 = fresh(); f = await findSingaporeIdentity(p1, client());
  assert.deepEqual([f.set, f.choices.map((c) => c.beneficiary), p1.meta_assets.singapore_beneficiary_id], [undefined, ["222", "111"], undefined], "several: nothing is taken, the most used first");
  assert.match(f.reason, /2 different Singapore identities/);
  answers["act_111/adsets"] = () => ({ data: [{ id: "4", name: "none" }] });
  f = await findSingaporeIdentity(fresh(), client());
  assert.deepEqual(f.choices, []); assert.match(f.reason, /publish one ad by hand in Ads Manager/);
  let calls = 0; answers["act_111/adsets"] = () => { calls++; return { data: [] }; };
  assert.deepEqual(await findSingaporeIdentity({ locale: { country: "SG" }, meta_assets: { ad_account_id: "act_111", singapore_beneficiary_id: "9", singapore_payer_id: "9" } }, client()), { needed: false, have: true, choices: [], country: "Singapore" });
  assert.equal((await findSingaporeIdentity({ locale: { country: "MY" }, meta_assets: { ad_account_id: "act_111" } }, client())).needed, false);
  assert.match((await findSingaporeIdentity({ locale: { country: "SG" }, meta_assets: {} }, client())).reason, /pick the gym's ad account/);
  assert.equal(calls, 0, "none of those asked Meta anything");
  delete answers["act_111/adsets"];
});

test("M5 createTestOne: the five objects are made in order and recorded as they land; a re-run makes nothing; a creative whose link or opt-out no longer matches the plan is remade — and its ad with it — with the old ids kept as superseded; a feature Meta refuses by name is dropped and retried; a refused opt-out as a whole makes the creative without it and says so", async () => {
  const { buildTestOne, createTestOne, ENHANCEMENTS } = await import("./meta-publish.mjs");
  const d = mkdtempSync(join(tmpdir(), "meta-publish-"));
  try {
    mkdirSync(join(d, "outputs", "b1", "101-c01-bishan-t3-green-white", "1x1"), { recursive: true });
    writeFileSync(join(d, "outputs", "b1", "101-c01-bishan-t3-green-white", "1x1", "c01-bishan_1x1_v1.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
    const profile = { display_name: "Sculpt Society", gym_abbr: "SCS", website: "https://sculptsociety.com.sg", locale: { country: "SG", currency: "SGD" },
      meta_assets: { ad_account_id: "act_111", page_id: "77", lead_form_id: "4001", singapore_beneficiary_id: "4260400000000001", singapore_payer_id: "4260400000000001" },
      campaign_defaults: { budget: { amount: 40, currency: "SGD" } }, targeting_defaults: { geo: { radius_pins: [{ lat: 1.35, lng: 103.83, radius_km: 5 }] } } };
    const ad = { folder: "101-c01-bishan-t3-green-white", file: "101-c01-bishan-t3-green-white/1x1/c01-bishan_1x1_v1.png", words: { location: "BISHAN", audience: "MEN WANTED", offer: "12 Week Total Body Reset" } };
    const plan = buildTestOne({ profile, batch: { batch_id: "b1" }, ad, tag: "2026-09-17" });
    let n = 0, refuse = null;
    const bodies = [];
    Object.assign(answers, {
      "act_111/adimages": (q) => { bodies.push(["adimages", q]); return { images: { [q.get("name")]: { hash: "h4sh", url: "https://cdn/x.png" } } }; },
      "act_111/campaigns": (q) => { bodies.push(["campaigns", q]); return { id: "c" + ++n }; },
      "act_111/adsets": (q) => { bodies.push(["adsets", q]); return { id: "s" + ++n }; },
      "act_111/adcreatives": (q) => { bodies.push(["adcreatives", q]); return { id: "cr" + ++n }; },
      "act_111/ads": (q) => { bodies.push(["ads", q]); return { id: "ad" + ++n }; },
    });
    errorHook = (path, q) => (path === "act_111/adcreatives" && refuse ? refuse(q) : null);
    const path = join(d, "outputs", "b1", "publish-test.json");
    const fresh = () => ({ path, test: true, batch_id: "b1", ad: ad.folder, account: "act_111", created: {}, error: null });
    const log = [];
    // 1. Everything made, in order, each POST carrying the token, with the plan's payloads.
    const record = fresh();
    const r = await createTestOne(plan, { client: client(), brandDir: d, record, log: (m) => log.push(m) });
    assert.deepEqual(bodies.map((b) => b[0]), ["adimages", "campaigns", "adsets", "adcreatives", "ads"]);
    assert.ok(bodies.every((b) => b[1].get("access_token") === TOKEN && b[1].get("appsecret_proof")), "every POST is signed");
    assert.equal(bodies[0][1].get("bytes"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString("base64"));
    assert.equal(JSON.parse(bodies[2][1].get("targeting")).genders[0], 1); assert.equal(bodies[2][1].get("campaign_id"), "c1"); assert.equal(bodies[2][1].get("status"), "PAUSED");
    const spec = JSON.parse(bodies[3][1].get("degrees_of_freedom_spec")).creative_features_spec;
    assert.deepEqual(Object.keys(spec).sort(), [...ENHANCEMENTS].sort()); assert.ok(Object.values(spec).every((v) => v.enroll_status === "OPT_OUT"));
    assert.equal(JSON.parse(bodies[3][1].get("object_story_spec")).link_data.image_hash, "h4sh");
    assert.equal(JSON.parse(bodies[3][1].get("object_story_spec")).link_data.link, "https://sculptsociety.com.sg");
    assert.deepEqual([bodies[4][1].get("adset_id"), bodies[4][1].get("creative"), bodies[4][1].get("status")], ["s2", JSON.stringify({ creative_id: "cr3" }), "PAUSED"]);
    assert.deepEqual([r.campaign.id, r.adset.id, r.creative.id, r.ad.id, r.creative.enhancements, r.ad.creative_id], ["c1", "s2", "cr3", "ad4", "opted out", "cr3"]);
    const onDisk = JSON.parse(readFileSync(path, "utf-8"));
    assert.deepEqual([onDisk.created.image.hash, onDisk.created.campaign.id, onDisk.created.ad.id, onDisk.done > "", onDisk.path], ["h4sh", "c1", "ad4", true, undefined]);
    // 2. A re-run makes nothing.
    bodies.length = 0;
    const again = await createTestOne(plan, { client: client(), brandDir: d, record: { ...JSON.parse(readFileSync(path, "utf-8")), path }, log: (m) => log.push(m) });
    assert.equal(bodies.length, 0, "no call at all"); assert.deepEqual([again.creative.id, again.ad.id], ["cr3", "ad4"]);
    // 3. The plan's link changed (the website was filled in later): the creative and its ad are remade, the old ones kept.
    const stale = { ...JSON.parse(readFileSync(path, "utf-8")), path };
    stale.created.creative.link = "https://www.facebook.com/77/";
    const r3 = await createTestOne(plan, { client: client(), brandDir: d, record: stale, log: (m) => log.push(m) });
    assert.deepEqual(bodies.map((b) => b[0]), ["adcreatives", "ads"], "only the creative and the ad");
    assert.deepEqual([r3.campaign.id, r3.adset.id, r3.creative.id, r3.ad.id], ["c1", "s2", "cr5", "ad6"]);
    assert.deepEqual(JSON.parse(readFileSync(path, "utf-8")).superseded.map((x) => [x.step, x.id]), [["creative", "cr3"], ["ad", "ad4"]]);
    assert.match(log.find((m) => /creative: cr3 no longer/.test(m)), /its link was https:\/\/www.facebook.com\/77\//);
    // 4. Meta refuses one feature by name: dropped and retried; the record says which.
    let mark = calls.length;
    const creativeCalls = () => calls.slice(mark).filter((c) => c.path === "act_111/adcreatives").map((c) => c.q);
    refuse = (q) => (JSON.parse(q.get("degrees_of_freedom_spec") || "{}").creative_features_spec?.image_uncrop ? { error: { message: "Invalid parameter", code: 100, error_user_msg: "image_uncrop is not available for this ad" } } : null);
    const r4 = await createTestOne(plan, { client: client(), brandDir: d, record: fresh(), log: (m) => log.push(m) });
    const specs = creativeCalls().map((q) => Object.keys(JSON.parse(q.get("degrees_of_freedom_spec")).creative_features_spec));
    assert.equal(specs.length, 2); assert.ok(specs[0].includes("image_uncrop") && !specs[1].includes("image_uncrop") && specs[1].length === ENHANCEMENTS.length - 1);
    assert.deepEqual([r4.creative.enhancements, r4.creative.opt_out_refused], ["opted out", ["image_uncrop"]]);
    // 5. The opt-out as a whole is refused: made without it, and the record says so.
    mark = calls.length;
    refuse = (q) => (q.get("degrees_of_freedom_spec") ? { error: { message: "Invalid parameter", code: 100, error_user_msg: "degrees_of_freedom_spec is not supported for this creative" } } : null);
    const r5 = await createTestOne(plan, { client: client(), brandDir: d, record: fresh(), log: (m) => log.push(m) });
    assert.equal(creativeCalls().length, 2); assert.equal(creativeCalls()[1].get("degrees_of_freedom_spec"), null);
    assert.match(r5.creative.enhancements, /not opted out/); assert.equal(r5.creative.opt_out_refused.length, ENHANCEMENTS.length);
    // 6. Any other refusal stops the run where it is, recorded with its step.
    refuse = () => ({ error: { message: "Invalid parameter", code: 100, error_user_msg: "Lead Generation ads should always link to external content" } });
    const rec6 = fresh();
    await assert.rejects(createTestOne(plan, { client: client(), brandDir: d, record: rec6, log: () => {} }), /external content/);
    assert.equal(rec6.error.step, "creative"); assert.ok(rec6.created.adset?.id && !rec6.created.creative);
  } finally {
    errorHook = errorFor;
    for (const k of ["act_111/adimages", "act_111/campaigns", "act_111/adsets", "act_111/adcreatives", "act_111/ads"]) delete answers[k];
    rmSync(d, { recursive: true, force: true });
  }
});

test("M6 the publish plan for a batch: the kept ads only (excluded ads and photos out; a Stories version only while its file exists); one campaign; one ad set per location callout with its pin (the owner's pick, the one naming the callout, else the first — said so), ages, gender, preset (the owner's pick, the profile's, else the suggestion) and budget; one ad per kept ad with two images by placement when it has a 9:16, the 1:1 alone when not; placeholders that say so; the owner's settings over the defaults; problems stop it, warnings are said; nothing calls Meta", async () => {
  const { buildPlan, keptAds, creativeFor, campaignWords, PLACEMENT_RULES, ADS_PER_ADSET_CAP, CTA_TYPES } = await import("./meta-publish.mjs");
  const d = mkdtempSync(join(tmpdir(), "meta-plan-"));
  try {
    const ad = (n, loc, photo) => ({ folder: `${n}-c0${n.slice(-1)}-${loc.toLowerCase().replace(/ /g, "-")}-t3-green-white`, file: `${n}-x/1x1/a.png`, location: loc, photos: [photo], words: { location: loc, audience: "MEN WANTED", offer: "12 Week Total Body Reset", free: false } });
    const ads = [ad("101", "BISHAN", "g01"), ad("102", "BISHAN", "g02"), ad("103", "ANG MO KIO", "g01"), ad("104", "ANG MO KIO", "g02"), ad("105", "BISHAN", "g03")];
    writeFileSync(join(d, "batch.json"), JSON.stringify({ batch_id: "2026-09-13-men", ads }));
    writeFileSync(join(d, "review.json"), JSON.stringify({ ads: { [ads[1].folder]: "exclude" }, photos: { g03: "exclude" } }));
    mkdirSync(join(d, "101-x", "9x16"), { recursive: true }); writeFileSync(join(d, "101-x", "9x16", "s.png"), "x");
    writeFileSync(join(d, "stories.json"), JSON.stringify({ ads: [{ folder: ads[0].folder, file: "101-x/9x16/s.png" }, { folder: ads[2].folder, file: "103-x/9x16/missing.png" }] }));
    const kept = keptAds(d);
    assert.deepEqual(kept.map((a) => [a.folder.slice(0, 3), a.location, a.story]), [["101", "BISHAN", "101-x/9x16/s.png"], ["103", "ANG MO KIO", null], ["104", "ANG MO KIO", null]], "the excluded ad and the excluded photo's ad are out; a Stories version counts only while its file exists");
    const profile = { display_name: "Sculpt Society", gym_abbr: "SCS", website: "https://sculptsociety.com.sg", locale: { country: "SG", currency: "SGD" },
      meta_assets: { ad_account_id: "act_111", page_id: "77", instagram_user_id: "88", lead_form_id: "4001", singapore_beneficiary_id: "4260400000000001", singapore_payer_id: "4260400000000001" },
      campaign_defaults: { budget: { level: "adset", amount: 50, currency: "SGD", bid_strategy: "LOWEST_COST_WITHOUT_CAP" } },
      targeting_defaults: { geo: { radius_pins: [{ label: "Sin Ming", place_key: "107327800879305", place_name: "6 Sin Ming Road, Tower 2", radius_km: 5 }, { label: "Bishan", lat: 1.35, lng: 103.85, radius_km: 3, callouts: ["BISHAN"] }] }, demographics: { age_min: 25, age_max: 60 }, detailed_targeting: { callout_presets: {} } } };
    const presets = { presets: [{ id: "broad", name: "Broad", spec: {}, summary: ["Broad — no detailed targeting"], stats: { adsets: 14, leads: 1021, cost_per_lead: 5.43, genders: { men: 14, women: 0, all: 0 } } }, { id: "a97f701a193c", name: "Fitness+Fatherhood", spec: { flexible_spec: [{ interests: [{ id: "6003101323797", name: "Fatherhood" }] }] }, summary: ["Fatherhood (interests)"], stats: { adsets: 1, leads: 45, cost_per_lead: 56.24, genders: { men: 1, women: 0, all: 0 } } }] };
    const batch = { batch_id: "2026-09-13-men" };
    const p = buildPlan({ profile, batch, kept, presets });
    assert.deepEqual([p.ready, p.problems, p.counts], [true, [], { adsets: 2, ads: 3, with_story: 1, videos: 0 }]);
    assert.deepEqual([p.account, p.page_id, p.instagram_user_id, p.lead_form_id, p.website], ["act_111", "77", "88", "4001", "https://sculptsociety.com.sg"]);
    assert.deepEqual(p.campaign, { name: "0913 12 Week Total Body Reset | SCS | Men Wanted", objective: "OUTCOME_LEADS", status: "PAUSED", special_ad_categories: [], buying_type: "AUCTION", is_adset_budget_sharing_enabled: false }, "an ad-set budget: none on the campaign, and no sharing between ad sets (Meta requires the answer)");
  assert.equal(buildPlan({ profile, batch, kept, presets, settings: { campaign: { level: "campaign" } } }).campaign.is_adset_budget_sharing_enabled, undefined, "not sent with a campaign budget");
    assert.deepEqual(p.budget, { level: "adset", daily: 50, bid_strategy: "LOWEST_COST_WITHOUT_CAP", bid_cap: null, per_day_total: 100 });
    const [bishan, amk] = p.adsets;
    assert.deepEqual([bishan.callout, bishan.ads, bishan.pin.label, bishan.pin.fallback, bishan.pin.radius_km, bishan.age_min, bishan.age_max, bishan.gender, bishan.preset.id, bishan.preset.how.startsWith("suggested: ran for men 14 times")], ["BISHAN", [ads[0].folder], "Bishan", false, 3, 25, 60, "men", "broad", true]);
    assert.deepEqual([amk.callout, amk.ads.length, amk.pin.label, amk.pin.fallback], ["ANG MO KIO", 2, "Sin Ming", true]);
    assert.ok(p.warnings.some((w) => /ANG MO KIO: no pin names this callout, so the first pin \(Sin Ming\) is used/.test(w)), p.warnings.join("\n"));
    assert.ok(p.warnings.some((w) => /2 of 3 ads have no Stories version/.test(w)));
    assert.ok(p.warnings.some((w) => /placeholder words for the primary text, headline, description/.test(w)));
    assert.equal(bishan.name, "0913 Bishan | 12 Week Total Body Reset | Audience: Bishan + 3KM, Male, Broad, 25-60", "the house naming: the audience in the name, for the reports");
    assert.deepEqual(bishan.payload.targeting, { geo_locations: { custom_locations: [{ latitude: 1.35, longitude: 103.85, radius: 3, distance_unit: "kilometer" }], location_types: ["home", "recent"] }, age_min: 25, age_max: 60, genders: [1], targeting_automation: { advantage_audience: 0 } });
    assert.deepEqual(amk.payload.targeting.geo_locations, { places: [{ key: "107327800879305", radius: 5, distance_unit: "kilometer" }], location_types: ["home", "recent"] });
    assert.deepEqual([bishan.payload.daily_budget, bishan.payload.bid_strategy, bishan.payload.optimization_goal, bishan.payload.status, bishan.payload.regional_regulated_categories, bishan.payload.attribution_spec], [5000, "LOWEST_COST_WITHOUT_CAP", "LEAD_GENERATION", "PAUSED", ["SINGAPORE_UNIVERSAL"], [{ event_type: "CLICK_THROUGH", window_days: 1 }]]);
    // The ads: two images by placement with a Stories version, the 1:1 alone without; the form on the button; the identity; every enhancement opted out.
    const withStory = p.ads[0], without = p.ads[1];
    assert.deepEqual([withStory.adset, withStory.story.file, withStory.name], ["BISHAN", "101-x/9x16/s.png", `0913 Bishan | 12 Week Total Body Reset | Image: ${ads[0].folder}`]);
    const afs = withStory.creative.asset_feed_spec;
    assert.deepEqual(afs.images, [{ hash: "(1:1 hash)", adlabels: [{ name: "square" }] }, { hash: "(9:16 hash)", adlabels: [{ name: "story" }] }]);
    assert.deepEqual(afs.asset_customization_rules, PLACEMENT_RULES("square", "story"));
    assert.deepEqual([afs.asset_customization_rules[0].customization_spec.facebook_positions, afs.asset_customization_rules[0].customization_spec.instagram_positions, afs.asset_customization_rules[0].image_label.name, afs.asset_customization_rules[1].image_label.name, afs.asset_customization_rules[1].customization_spec], [["story", "facebook_reels"], ["story", "reels"], "story", "square", { age_min: 13, age_max: 65 }], "the 9:16 on Stories and Reels, the 1:1 everywhere else");
    assert.deepEqual([afs.call_to_action_types, afs.call_to_actions, afs.link_urls, afs.ad_formats, afs.optimization_type], [["SIGN_UP"], [{ type: "SIGN_UP", value: { lead_gen_form_id: "4001" } }], [{ website_url: "https://sculptsociety.com.sg" }], ["SINGLE_IMAGE"], "PLACEMENT"]);
    assert.deepEqual(withStory.creative.object_story_spec, { page_id: "77", instagram_user_id: "88" });
    assert.deepEqual([withStory.creative.contextual_multi_ads, without.creative.contextual_multi_ads], [{ enroll_status: "OPT_OUT" }, { enroll_status: "OPT_OUT" }], "multi-advertiser ads never, on both creative shapes");
    assert.ok(Object.keys(withStory.creative.degrees_of_freedom_spec.creative_features_spec).length >= 12);
    assert.equal(without.creative.asset_feed_spec, undefined); assert.deepEqual([without.creative.object_story_spec.link_data.image_hash, without.creative.object_story_spec.link_data.call_to_action], ["(1:1 hash)", { type: "SIGN_UP", value: { lead_gen_form_id: "4001" } }]);
    assert.match(afs.bodies[0].text, /^\[PLACEHOLDER primary text\]/); assert.deepEqual(p.words.placeholders, ["primary text", "headline", "description"]);
    // The owner's settings for this campaign win: a campaign budget with a cost cap, a name, a pin and preset per ad set, real words, another form and no Instagram.
    const s = buildPlan({ profile, batch, kept, presets, settings: {
      campaign: { name: "Men Sept", level: "campaign", daily: 80, bid_strategy: "COST_CAP", bid_cap: 15 },
      adsets: { "ANG MO KIO": { pin: 1, radius_km: 7, age_min: 30, age_max: 50, gender: "all", preset: "a97f701a193c", daily: 999 } },
      words: { message: "Join the reset.", headline: "12 weeks", description: "Bishan and AMK", cta: "APPLY_NOW" },
      destination: { lead_form_id: "4002", instagram_user_id: "" } } });
    assert.deepEqual([s.campaign.name, s.campaign.daily_budget, s.campaign.bid_strategy, s.budget.per_day_total, s.adsets[0].budget, s.adsets[0].payload.daily_budget, s.adsets[0].payload.bid_amount], ["Men Sept", 8000, "COST_CAP", 80, null, undefined, 1500], "a campaign budget: on the campaign, the cap as bid_amount on the ad sets");
    const a2 = s.adsets[1];
    assert.deepEqual([a2.pin.label, a2.pin.radius_km, a2.age_min, a2.age_max, a2.gender, a2.preset.id, a2.preset.how, a2.payload.targeting.genders, a2.payload.targeting.flexible_spec], ["Bishan", 7, 30, 50, "all", "a97f701a193c", "chosen for this ad set", undefined, [{ interests: [{ id: "6003101323797", name: "Fatherhood" }] }]]);
    assert.deepEqual([s.words.message, s.words.cta, s.words.placeholders, s.lead_form_id, s.instagram_user_id], ["Join the reset.", "APPLY_NOW", [], "4002", null]);
    assert.deepEqual(s.ads[0].creative.asset_feed_spec.call_to_actions, [{ type: "APPLY_NOW", value: { lead_gen_form_id: "4002" } }]); assert.deepEqual(s.ads[0].creative.object_story_spec, { page_id: "77" });
    assert.ok(s.warnings.some((w) => /no Instagram account chosen/.test(w)) && !s.warnings.some((w) => /placeholder/.test(w)));
    // Problems stop it: no kept ads, no form, no website, a cap without an amount, too many ads in one ad set, an unusable pin.
    const bad = buildPlan({ profile: { ...profile, website: "", meta_assets: { ...profile.meta_assets, lead_form_id: "" }, targeting_defaults: { geo: { radius_pins: [{ label: "code only", postal_code: "575583" }] } } }, batch, kept: [], presets, settings: { campaign: { bid_strategy: "COST_CAP" } } });
    assert.equal(bad.ready, false);
    for (const re of [/no lead form chosen/, /external website/, /Cost per result goal needs an amount/, /no ads kept/]) assert.ok(bad.problems.some((x) => re.test(x)), `${re} in ${bad.problems.join(" | ")}`);
    const many = buildPlan({ profile, batch, kept: Array.from({ length: ADS_PER_ADSET_CAP + 1 }, (_, i) => ({ folder: `f${i}`, file: `f${i}/1x1/a.png`, location: "BISHAN", words: ads[0].words, story: null })), presets });
    assert.ok(many.problems.some((x) => /51 ads in one ad set; Meta allows 50/.test(x)));
    const pinless = buildPlan({ profile: { ...profile, targeting_defaults: { geo: { radius_pins: [{ label: "code only", postal_code: "575583" }] } } }, batch, kept, presets });
    assert.ok(pinless.problems.some((x) => /BISHAN: the pin "code only" has a postal code but no point on the map — open Targeting & budget and save/.test(x)), pinless.problems.join(" | "));
    const bare = buildPlan({ profile: { ...profile, targeting_defaults: { geo: { radius_pins: [{ label: "nothing" }] } } }, batch, kept, presets });
    assert.ok(bare.problems.some((x) => /BISHAN: no usable pin/.test(x)));
    // The same pin, with the gym's own location at that postal code: placed from it, no problem (BFIT, 2026-10-04).
    const placed = buildPlan({ profile: { ...profile, locations: [{ label: "Sin Ming", postal_code: "575583", lat: 1.3524, lng: 103.8357 }], targeting_defaults: { geo: { radius_pins: [{ label: "code only", postal_code: "575583", radius_km: 3 }] } } }, batch, kept, presets });
    assert.ok(!placed.problems.some((x) => /pin/.test(x)), placed.problems.join(" | "));
    assert.deepEqual(placed.adsets[0].payload.targeting.geo_locations.custom_locations.map((c) => [c.latitude, c.longitude, c.radius]), [[1.3524, 103.8357, 3]]);
    assert.ok(Object.keys(CTA_TYPES).includes("SIGN_UP") && campaignWords(profile, { offer: "X" }, { cta: "NOPE" }).cta === "SIGN_UP");
    assert.equal(creativeFor({ name: "n", page_id: "77", website: "https://x.sg", form_id: "1", words: { message: "m", headline: "h", description: "d", cta: "SIGN_UP" }, story: false }).object_story_spec.instagram_user_id, undefined);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("M6b the ad set's name (2026-10-10): the house style by default, the owner's for this campaign when set, the house style again when cleared", async () => {
  const { buildPlan } = await import("./meta-publish.mjs");
  const profile = { display_name: "Aether", gym_abbr: "AET", website: "https://aether.sg", locale: { country: "SG", currency: "SGD" }, meta_assets: { ad_account_id: "act_111", page_id: "77", lead_form_id: "4001", singapore_beneficiary_id: "4260400000000001", singapore_payer_id: "4260400000000001" },
    campaign_defaults: { budget: { level: "adset", amount: 50, currency: "SGD" } }, targeting_defaults: { geo: { radius_pins: [{ label: "CBD", place_key: "107327800879305", radius_km: 2, callouts: ["CBD"] }] }, demographics: { age_min: 25, age_max: 60 } } };
  const kept = [{ folder: "101-c01-cbd", file: "101-c01-cbd/1x1/a.png", location: "CBD", words: { location: "CBD", audience: "LADIES WANTED", offer: "6 Week Full Body Transformation" }, story: null }];
  const batch = { batch_id: "2026-10-10-x" };
  const plain = buildPlan({ profile, batch, kept, presets: { presets: [] } });
  assert.deepEqual([plain.adsets[0].name, plain.adsets[0].own_name, plain.adsets[0].payload.name], ["1010 CBD | 6 Week Full Body Transformation | Audience: CBD + 2KM, Female, Broad, 25-60", false, "1010 CBD | 6 Week Full Body Transformation | Audience: CBD + 2KM, Female, Broad, 25-60"]);
  const own = buildPlan({ profile, batch, kept, presets: { presets: [] }, settings: { adsets: { CBD: { name: "  Ladies CBD · October  " } } } });
  assert.deepEqual([own.adsets[0].name, own.adsets[0].own_name, own.adsets[0].house_name, own.adsets[0].payload.name], ["Ladies CBD · October", true, plain.adsets[0].name, "Ladies CBD · October"]);
  assert.equal(buildPlan({ profile, batch, kept, presets: { presets: [] }, settings: { adsets: { CBD: { name: "" } } } }).adsets[0].name, plain.adsets[0].name, "cleared: the house style again");
});

test("M17 before you create (2026-10-11): the form must name the offer (whole, without its duration, or by its words; unknown is said), each ad set's pin must be for its callout, copy and headlines kept, every ad with a Stories version — each in words with where to fix it; none of it blocks", async () => {
  const { buildPlan, publishReadiness, namesOffer } = await import("./meta-publish.mjs");
  assert.deepEqual(["0714 6 Weeks Toned Tummy Challenge", "0421 - V2 Sculpt Society 12 Week Total Body Reset", "v9 - 10月 2026 六週全身體態改造計畫", "Lead form 全身體態改造計畫 (new)", "12wk Total-Body Reset", ""].map((f, i) => namesOffer(f, ["6 Week Full Body Transformation", "12 Week Total Body Reset", "六週全身體態改造計畫", "六週全身體態改造計畫", "12 Week Total Body Reset", "x"][i])), [false, true, true, true, true, false]);
  const profile = { display_name: "Aether", gym_abbr: "AET", website: "https://aether.sg", locale: { country: "SG", currency: "SGD" }, meta_assets: { ad_account_id: "act_111", page_id: "77", lead_form_id: "4001", singapore_beneficiary_id: "4260400000000001", singapore_payer_id: "4260400000000001" },
    campaign_defaults: { budget: { level: "adset", amount: 50, currency: "SGD" } }, targeting_defaults: { geo: { radius_pins: [{ label: "Aether Athletics", place_key: "107327800879305", radius_km: 1, callouts: ["SINGAPORE"] }] }, demographics: { age_min: 25, age_max: 60 } } };
  const kept = [{ folder: "101-c01-cbd", file: "101-c01-cbd/1x1/a.png", location: "CBD", words: { location: "CBD", audience: "LADIES WANTED", offer: "6 Week Full Body Transformation" }, story: null }, { folder: "102-c02-cbd", file: "102-c02-cbd/1x1/a.png", location: "CBD", words: { location: "CBD", audience: "LADIES WANTED", offer: "6 Week Full Body Transformation" }, story: "102-c02-cbd/9x16/s.png" }];
  const plan = buildPlan({ profile, batch: { batch_id: "2026-10-10-x" }, kept, presets: { presets: [] } });
  assert.equal(plan.offer, "6 Week Full Body Transformation");
  const r = publishReadiness(plan, { formName: "0714 6 Weeks Toned Tummy Challenge" });
  assert.deepEqual([r.ready, r.blocking, r.to_check, r.checks.map((c) => [c.ok, c.where])], [true, [], 5, [[false, "destination"], [false, "targeting"], [false, "copy"], [false, "copy"], [false, "ads"]]]);
  assert.match(r.checks[0].text, /does not name the offer "6 Week Full Body Transformation": pick the form for this offer, or make one from the template/);
  assert.match(r.checks[1].text, /CBD's ad set pins on Aether Athletics \(1 km\), a pin for SINGAPORE — fine if that is where CBD is; otherwise add a pin for CBD/);
  assert.match(r.checks[2].text, /no copy kept/); assert.match(r.checks[3].text, /no headline kept/); assert.match(r.checks[4].text, /1 of 2 ads has no Stories version/);
  assert.equal(publishReadiness(plan, {}).checks[0].ok, null, "an unknown form name is said, not judged");
  // Everything right: the form names the offer, a pin for the callout, copy and headlines kept, Stories on every ad.
  const ok = buildPlan({ profile: { ...profile, targeting_defaults: { ...profile.targeting_defaults, geo: { radius_pins: [{ label: "CBD", place_key: "107327800879305", radius_km: 2, callouts: ["CBD"] }] } } }, batch: { batch_id: "2026-10-10-x" }, kept: kept.map((a) => ({ ...a, story: "s.png" })), presets: { presets: [] },
    copies: [{ id: "c1", message: "Ladies in {AREA}: the 6 Week Full Body Transformation. Tap {BUTTON}.", headline: "", description: "" }], headlines: [{ id: "h1", headline: "Six weeks", description: "" }] });
  const r2 = publishReadiness(ok, { formName: "v2 - Oct 2026 6 Week Full Body Transformation" });
  assert.deepEqual([r2.to_check, r2.checks.map((c) => c.ok)], [0, [true, true, true, true, true]]);
  assert.match(r2.checks.map((c) => c.text).join(" · "), /names the offer.*CBD pins on CBD \(2 km\).*1 copy kept, 1 per ad.*1 headline kept.*every ad has a Stories version/);
});

test("M7 createPlan: images once per file by content, the campaign, the ad sets a run needs, then each ad's creative and ad — every id recorded as it lands; a re-run reuses everything and makes nothing; changed words make a new creative and ad with the old ones kept as superseded; a changed ad set is updated in place; `first` limits a run and the next continues; a refusal stops with its step recorded; a plan with problems is refused before any call", async () => {
  const { buildPlan, createPlan, freshRecord } = await import("./meta-publish.mjs");
  const d = mkdtempSync(join(tmpdir(), "meta-create-"));
  try {
    const png = (n) => Buffer.from([0x89, 0x50, 0x4e, 0x47, n]);
    const ads = [];
    for (const [n, loc] of [["101", "BISHAN"], ["102", "BISHAN"], ["103", "ANG MO KIO"]]) {
      mkdirSync(join(d, `${n}-x`, "1x1"), { recursive: true }); mkdirSync(join(d, `${n}-x`, "9x16"), { recursive: true });
      writeFileSync(join(d, `${n}-x`, "1x1", "a.png"), png(+n)); if (n !== "103") writeFileSync(join(d, `${n}-x`, "9x16", "s.png"), png(+n + 50));
      ads.push({ folder: `${n}-c-${loc.toLowerCase().replace(/ /g, "-")}`, file: `${n}-x/1x1/a.png`, location: loc, words: { location: loc, audience: "MEN WANTED", offer: "12 Week Total Body Reset" }, story: n !== "103" ? `${n}-x/9x16/s.png` : null });
    }
    // The same 1:1 twice (two ads sharing a photo): uploaded once.
    writeFileSync(join(d, "102-x", "1x1", "a.png"), png(101));
    const profile = { display_name: "Sculpt Society", gym_abbr: "SCS", website: "https://sculptsociety.com.sg", locale: { country: "SG", currency: "SGD" },
      meta_assets: { ad_account_id: "act_111", page_id: "77", instagram_user_id: "88", lead_form_id: "4001", singapore_beneficiary_id: "4260400000000001", singapore_payer_id: "4260400000000001" },
      campaign_defaults: { budget: { level: "adset", amount: 50, currency: "SGD" } }, targeting_defaults: { geo: { radius_pins: [{ label: "Sin Ming", place_key: "107327800879305", radius_km: 5 }] }, demographics: { age_min: 25, age_max: 60 } } };
    const batch = { batch_id: "2026-09-13-men" };
    let n = 0; const calls = [];
    const refuse = { creative: null }, archived = { s2: false };
    Object.assign(answers, {
      "act_111/adimages": (q) => { calls.push(["adimages", q.get("name")]); return { images: { [q.get("name")]: { hash: "h" + q.get("name").slice(-9, -4) } } }; },
      "act_111/campaigns": (q) => { calls.push(["campaigns", q.get("name")]); return { id: "c" + ++n }; },
      "act_111/adsets": (q) => { calls.push(["adsets", q.get("name")]); return { id: "s" + ++n }; },
      "act_111/adcreatives": (q) => { calls.push(["adcreatives", JSON.parse(q.get("asset_feed_spec") || "null")?.images?.map((i) => i.hash) || JSON.parse(q.get("object_story_spec")).link_data.image_hash]); return { id: "cr" + ++n }; },
      "act_111/ads": (q) => { calls.push(["ads", q.get("adset_id"), JSON.parse(q.get("creative")).creative_id]); return { id: "ad" + ++n }; },
      "c1": (q) => { if (q.get("fields")) return { id: "c1", status: "PAUSED", effective_status: "PAUSED" }; calls.push(["update c1", [...q.keys()].filter((k) => !/access_token|appsecret_proof/.test(k)).join(",")]); return { success: true }; },
      "s2": (q) => { if (q.get("fields")) return { id: "s2", status: archived.s2 ? "ARCHIVED" : "PAUSED", effective_status: archived.s2 ? "ARCHIVED" : "PAUSED" }; calls.push(["update s2", [...q.keys()].filter((k) => !/access_token|appsecret_proof/.test(k)).join(",")]); return { success: true }; },
    });
    errorHook = (path) => (path === "act_111/adcreatives" && refuse.creative ? { error: { message: refuse.creative, code: 100 } } : null);
    const path = join(d, "publish.json");
    const log = [];
    const plan = buildPlan({ profile, batch, kept: ads, presets: { presets: [] } });
    // 1. The first two ads only: their images (three files, one shared), the campaign, BISHAN's ad set alone, two creatives and ads.
    const rec = freshRecord(path, { batch_id: batch.batch_id, account: "act_111" });
    const r1 = await createPlan(plan, { client: client(), batchDir: d, record: rec, first: 2, log: (m) => log.push(m) });
    assert.deepEqual(calls.map((c) => c[0]), ["campaigns", "adsets", "adimages", "adimages", "adcreatives", "ads", "adimages", "adcreatives", "ads"], "images on demand, once per content; only the ad set the run needs");
    assert.deepEqual([r1.run.made, r1.run.reused, r1.ads, r1.of, r1.url], [{ images: 3, videos: 0, campaign: 1, adsets: 1, creatives: 2, ads: 2 }, { images: 1, videos: 0, campaign: 0, adsets: 0, ads: 0 }, 2, 3, "https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=111&selected_campaign_ids=c1"]);
    const onDisk = JSON.parse(readFileSync(path, "utf-8"));
    assert.deepEqual([onDisk.campaign.id, Object.keys(onDisk.adsets), Object.keys(onDisk.ads), onDisk.done, onDisk.error, onDisk.runs.length, Object.keys(onDisk.images).length], ["c1", ["BISHAN"], [ads[0].folder, ads[1].folder], null, null, 1, 3]);
    assert.equal(calls.filter((c) => c[0] === "adcreatives")[0][1].length, 2, "the first creative carries the 1:1 and the 9:16");
    assert.equal(calls.filter((c) => c[0] === "ads")[0][1], "s2", "the ad sits in BISHAN's ad set");
    // 2. Continue: the third ad only (its 1:1 alone), ANG MO KIO's ad set made now; everything else reused; the record complete.
    calls.length = 0;
    const r2 = await createPlan(plan, { client: client(), batchDir: d, record: { ...JSON.parse(readFileSync(path, "utf-8")), path }, log: (m) => log.push(m) });
    assert.deepEqual(calls.map((c) => c[0]), ["adsets", "adimages", "adcreatives", "ads"]);
    assert.equal(typeof calls[2][1], "string", "the third ad's creative is the 1:1 alone");
    assert.deepEqual([r2.run.made, r2.run.reused.ads, r2.run.reused.images, r2.ads, JSON.parse(readFileSync(path, "utf-8")).done != null], [{ images: 1, videos: 0, campaign: 0, adsets: 1, creatives: 1, ads: 1 }, 2, 4, 3, true], "the two done ads' four images are looked up and found, the third's uploaded");
    // 3. A re-run makes nothing at all.
    calls.length = 0;
    const r3 = await createPlan(plan, { client: client(), batchDir: d, record: { ...JSON.parse(readFileSync(path, "utf-8")), path }, log: () => {} });
    assert.deepEqual([calls, r3.run.made.ads, r3.run.reused.ads, r3.run.reused.campaign, r3.run.reused.adsets], [[], 0, 3, 1, 2]);
    // 4. New words: every ad gets a new creative and ad, the old kept as superseded; a changed ad set is updated in place; the campaign's new name too.
    calls.length = 0;
    const plan2 = buildPlan({ profile, batch, kept: ads, presets: { presets: [] }, settings: { campaign: { name: "Men Sept" }, adsets: { BISHAN: { age_max: 55 } }, words: { message: "Real words now.", headline: "Twelve weeks", description: "Sin Ming" } } });
    const r4 = await createPlan(plan2, { client: client(), batchDir: d, record: { ...JSON.parse(readFileSync(path, "utf-8")), path }, log: () => {} });
    assert.deepEqual(calls.map((c) => c[0]), ["update c1", "update s2", "adcreatives", "ads", "adcreatives", "ads", "adcreatives", "ads"], "no image uploaded again; the campaign and the changed ad set updated; three new creatives and ads");
    assert.deepEqual([calls[0][1], calls[1][1].split(",").sort()], ["name", ["daily_budget", "bid_strategy", "name", "targeting"].sort()]);
    const after = JSON.parse(readFileSync(path, "utf-8"));
    assert.deepEqual([r4.run.superseded, after.superseded.length, after.superseded.map((x) => x.folder).sort(), Object.keys(after.ads).length, after.campaign.name, after.adsets.BISHAN.updated != null, after.adsets["ANG MO KIO"].updated], [3, 3, ads.map((a) => a.folder).sort(), 3, "Men Sept", true, undefined]);
    assert.ok(after.superseded.every((x) => x.id && x.why));
    // 5. A refusal at the creative: the run stops there, the step and the ad recorded, everything before it kept.
    calls.length = 0; refuse.creative = "Invalid parameter — the form is not one of this Page's";
    const plan3 = buildPlan({ profile, batch, kept: ads, presets: { presets: [] }, settings: { words: { message: "Third words." } } });
    const rec5 = { ...JSON.parse(readFileSync(path, "utf-8")), path };
    await assert.rejects(createPlan(plan3, { client: client(), batchDir: d, record: rec5, log: () => {} }), /form is not one of this Page's/);
    const stopped = JSON.parse(readFileSync(path, "utf-8"));
    assert.deepEqual([stopped.error.step, stopped.error.what, Object.keys(stopped.ads).length, stopped.superseded.length, stopped.done], ["creative", ads[0].folder, 2, 4, null], "the first ad was superseded and its new creative refused; the other two untouched");
    refuse.creative = null;
    // 6. A plan with problems is refused before any call; a record for another account is refused by the CLI (tested by shape here).
    calls.length = 0;
    await assert.rejects(createPlan({ ...plan, ready: false, problems: ["no ads kept"] }, { client: client(), batchDir: d, record: freshRecord(join(d, "x.json"), { batch_id: "b", account: "act_111" }) }), /the plan has problems: no ads kept/);
    assert.deepEqual(calls, []);
    // 7. An ad set archived in Ads Manager (Aether Athletics, 2026-10-10: "Archived ad sets may only contain archived or deleted ads"): a re-run reads its status,
    //    sets it and its ads aside as superseded, makes a new ad set and the ads again; the other ad set (whose status cannot be read here) is reused as before.
    calls.length = 0; archived.s2 = true;
    const plan4 = buildPlan({ profile, batch, kept: ads, presets: { presets: [] }, settings: { campaign: { name: "Men Sept" }, adsets: { BISHAN: { age_max: 55, name: "Bishan men, October" } }, words: { message: "Third words." } } });
    const r7 = await createPlan(plan4, { client: client(), batchDir: d, record: { ...JSON.parse(readFileSync(path, "utf-8")), path }, log: (m) => log.push(m) });
    assert.deepEqual(calls.map((c) => c[0]), ["update c1", "adsets", "adcreatives", "ads", "adcreatives", "ads", "adcreatives", "ads"], "the campaign's name back to Men Sept (step 5 had renamed it before its refusal); a new BISHAN ad set (no update of the archived one); then every ad again; no image uploaded again");
    assert.equal(calls[1][1], "Bishan men, October", "the new ad set carries the owner's name");
    const after7 = JSON.parse(readFileSync(path, "utf-8"));
    assert.notEqual(after7.adsets.BISHAN.id, "s2");
    assert.ok(after7.superseded.some((x) => x.step === "adset" && x.id === "s2" && /archived on Meta/.test(x.why)), "the archived ad set is recorded as superseded with the reason");
    assert.ok(after7.superseded.some((x) => x.folder === ads[1].folder && /its ad set was archived on Meta/.test(x.why)), "and the ad that lived in it");
    assert.deepEqual([Object.keys(after7.ads).length, after7.done != null, r7.run.made.adsets, r7.run.reused.adsets, r7.run.updated.campaign], [3, true, 1, 1, 1]);
    assert.ok(log.some((l) => /archived on Meta — making a new one/.test(l)));
    archived.s2 = false;
    assert.ok(!readFileSync(path, "utf-8").includes(TOKEN));
    // Meta's temporary errors are tried again (2026-11-22: Xinyi's create stopped at its 17th ad on "Please try again
    // later" and was started again by hand): a temporary error on a write is waited out and asked again, the run goes
    // on and says how often; an error that is not temporary stops at once, and so does a temporary one after three tries.
    {
      const { isTransient, TRANSIENT_WAITS } = await import("./meta-publish.mjs");
      const temp = () => new MetaError("Something went wrong. Please try again later. (code 2)", { code: 2, status: 500 });
      assert.deepEqual([isTransient(temp()), isTransient(new MetaError("x", { transient: true })), isTransient(new MetaError("unknown", { code: 1, status: 500 })), isTransient(new MetaError("unknown", { code: 1, status: 400 })), isTransient(new MetaError("Invalid parameter", { code: 100, status: 400 })), isTransient(new Error("Please try again later"))], [true, true, true, false, false, false]);
      const flaky = (fails, make = temp) => { const c = client(); let left = fails; return { ...c, post: async (path2, ...rest) => { if (/\/ads$/.test(path2) && left-- > 0) throw make(); return c.post(path2, ...rest); } }; };
      const fresh = (name) => freshRecord(join(d, name), { batch_id: batch.batch_id, account: "act_111" });
      const waited = [], lines = [];
      const ok = await createPlan(plan, { client: flaky(2), batchDir: d, record: fresh("retry.json"), first: 1, log: (m) => lines.push(m), wait: async (ms) => { waited.push(ms); } });
      assert.deepEqual([ok.ads, waited, ok.run.retried, lines.filter((l) => /temporary error/.test(l)).length], [1, TRANSIENT_WAITS.slice(0, 2), 2, 2]);
      await assert.rejects(createPlan(plan, { client: flaky(9), batchDir: d, record: fresh("retry2.json"), first: 1, log: () => {}, wait: async () => {} }), /try again later/);
      assert.equal(JSON.parse(readFileSync(join(d, "retry2.json"), "utf-8")).error.step, "ad", "after three tries the run stops in words, with its step on record");
      const once = []; await assert.rejects(createPlan(plan, { client: flaky(1, () => new MetaError("Invalid parameter", { code: 100, status: 400 })), batchDir: d, record: fresh("retry3.json"), first: 1, log: () => {}, wait: async (ms) => { once.push(ms); } }), /Invalid parameter/);
      assert.deepEqual(once, [], "an error that is not temporary is never retried");
    }
  } finally {
    errorHook = errorFor;
    for (const k of ["act_111/adimages", "act_111/campaigns", "act_111/adsets", "act_111/adcreatives", "act_111/ads", "c1", "s2"]) delete answers[k];
    rmSync(d, { recursive: true, force: true });
  }
});

test("M8 results: a pull reads the campaign's statuses and Meta's numbers per ad set and ad (all time and the last 7 days, plus the campaign's days) into results.json; the rows tie every published ad to what it was — photo, scene and tags, layout, style, palette, words, callout, pin, ages, gender, preset, budget, form, copy — and what it did; superseded ads are rows too; the gym's CSV carries every column; a batch not on Meta has no rows", async () => {
  const { pullResults, batchRows, gymRows, resultsCsv, CSV_COLUMNS, metrics, statusWords } = await import("./meta-results.mjs");
  const d = mkdtempSync(join(tmpdir(), "meta-results-"));
  try {
    const out = join(d, "outputs", "2026-09-13-men"); mkdirSync(out, { recursive: true }); mkdirSync(join(d, "outputs", "2026-09-14-women"), { recursive: true });
    writeFileSync(join(out, "batch.json"), JSON.stringify({ photos: [{ id: "g01", kind: "generated", scene_id: "m-lunge" }, { id: "r01", kind: "real" }], ads: [
      { folder: "101-c01-bishan-t3-green-white", photos: ["g01"], treatment: "t3-right-column", style: "s1-heavy-sans", palette: "green-white", words: { location: "BISHAN", audience: "MEN WANTED", offer: "12 Week Total Body Reset" } },
      { folder: "102-c02-bishan-t8-blue-white", photos: ["g01", "r01"], treatment: "t8-panels-band", style: "s2", palette: "blue-white", words: { location: "BISHAN", audience: "MEN WANTED", offer: "12 Week Total Body Reset" } }] }));
    writeFileSync(join(out, "visuals.json"), JSON.stringify({ visuals: [{ id: "g01", scene_id: "m-lunge", tags: { exercise: "lunge", age: "older", setting: "solo", equipment: "bodyweight" } }] }));
    writeFileSync(join(out, "publish.json"), JSON.stringify({ batch_id: "2026-09-13-men", account: "act_111", campaign: { id: "c1", name: "0913 …" },
      adsets: { BISHAN: { id: "s2", name: "0913 Bishan | …", facts: { pin: "Bishan", radius_km: 3, age_min: 25, age_max: 60, gender: "men", preset: "Broad", preset_id: "broad", level: "adset", daily: 50 } } },
      ads: { "101-c01-bishan-t3-green-white": { id: "ad4", creative_id: "cr3", adset: "BISHAN", hashes: { square: "h1", story: "h2" }, facts: { has_story: true, form_id: "4001", cta: "SIGN_UP", headline: "[PLACEHOLDER headline] x", message: "m", placeholders: true }, at: "2026-09-17T08:00:00Z" },
              "102-c02-bishan-t8-blue-white": { id: "ad6", creative_id: "cr5", adset: "BISHAN", hashes: { square: "h3", story: null }, facts: { has_story: false, form_id: "4001", cta: "SIGN_UP", headline: "Twelve weeks", message: "Real words.", placeholders: false }, at: "2026-09-17T08:01:00Z" } },
      superseded: [{ folder: "101-c01-bishan-t3-green-white", id: "ad2", creative_id: "cr1", adset: "BISHAN", hashes: { square: "h1", story: "h2" }, why: "the creative changed" }], done: "2026-09-17T08:02:00Z" }));
    writeFileSync(join(d, "outputs", "2026-09-14-women", "batch.json"), JSON.stringify({ photos: [], ads: [] }));
    assert.deepEqual(batchRows(d, "2026-09-14-women"), [], "not on Meta: no rows");
    assert.deepEqual(batchRows(d, "2026-09-13-men").map((r) => [r.folder, r.status, r.superseded]), [["101-c01-bishan-t3-green-white", "not pulled yet", false], ["102-c02-bishan-t8-blue-white", "not pulled yet", false], ["101-c01-bishan-t3-green-white", "superseded", true]], "rows before any pull, the superseded ad last");
    // The pull: statuses and insights from the fake Graph.
    const seenRanges = [];
    const ins = (ad_id, spend, leads, imp, clicks) => ({ ad_id, adset_id: "s2", spend: String(spend), impressions: String(imp), clicks: String(clicks + 5), inline_link_clicks: String(clicks), reach: String(imp - 100), actions: [{ action_type: "link_click", value: String(clicks) }, ...(leads ? [{ action_type: "lead", value: String(leads) }] : [])], date_start: "2026-09-17", date_stop: "2026-09-18" });
    Object.assign(answers, {
      "c1": () => ({ id: "c1", name: "0913 …", status: "PAUSED", effective_status: "ACTIVE", updated_time: "x" }),
      "c1/adsets": () => ({ data: [{ id: "s2", name: "0913 Bishan | …", status: "ACTIVE", effective_status: "ACTIVE", daily_budget: "5000" }] }),
      "c1/ads": () => ({ data: [{ id: "ad4", name: "a", status: "ACTIVE", effective_status: "ACTIVE", adset_id: "s2" }, { id: "ad6", name: "b", status: "ACTIVE", effective_status: "IN_PROCESS", adset_id: "s2" }, { id: "ad2", name: "old", status: "PAUSED", effective_status: "PAUSED", adset_id: "s2" }] }),
      "c1/insights": (q) => (q.get("breakdowns") ? null : seenRanges.push([q.get("level"), q.get("date_preset"), q.get("time_range")]), q.get("breakdowns") === "body_asset" ? { data: [
          { ad_id: "ad4", body_asset: { id: "b1", text: "Ladies in Bishan, text 0: the 12 Week Total Body Reset.\n\nTap Sign up." }, spend: "40", impressions: "1500", inline_link_clicks: "30", actions: [{ action_type: "lead", value: "3" }] },
          { ad_id: "ad6", body_asset: { id: "b1", text: "Ladies in Bishan, text 0: the 12 Week Total Body Reset.\n\nTap Sign up." }, spend: "20", impressions: "500", inline_link_clicks: "10", actions: [{ action_type: "lead", value: "1" }] },
          { ad_id: "ad4", body_asset: { id: "b2", text: "Hand-written words" }, spend: "30", impressions: "1000", inline_link_clicks: "10", actions: [] }] }
        : q.get("breakdowns") === "title_asset" ? { data: [{ ad_id: "ad4", title_asset: { id: "t1", text: "Bishan ladies: headline 0" }, spend: "90", impressions: "3000", inline_link_clicks: "50", actions: [{ action_type: "lead", value: "5" }] }] }
        : q.get("level") === "campaign" ? { data: [{ date_start: "2026-09-17", spend: "40", actions: [{ action_type: "lead", value: "2" }] }, { date_start: "2026-09-18", spend: "50", actions: [{ action_type: "lead", value: "3" }] }] }
        : q.get("date_preset") === "maximum" ? { data: [ins("ad4", 60, 4, 2000, 40), ins("ad6", 30, 1, 1000, 10)] } : { data: [ins("ad4", 20, 1, 700, 12)] }),
    });
    const r = await pullResults({ client: client(), record: JSON.parse(readFileSync(join(out, "publish.json"), "utf-8")), batchDir: out, now: "2026-09-18T09:00:00.000Z" });
    assert.deepEqual([r.pulled, r.campaign.words, r.campaign.all_time, r.campaign.last_7d.leads, r.adsets.s2.ads, r.adsets.s2.all_time.cost_per_lead, r.ads.ad4.words, r.ads.ad6.words, r.ads.ad2.words, r.ads.ad4.all_time.ctr, r.ads.ad6.last_7d.leads, r.daily],
      ["2026-09-18T09:00:00.000Z", "live", { spend: 90, impressions: 3000, reach: 2800, clicks: 50, leads: 5, cost_per_lead: 18, ctr: 1.67 }, 1, 3, 18, "live", "in Meta's review", "paused", 2, 0, [{ date: "2026-09-17", spend: 40, leads: 2 }, { date: "2026-09-18", spend: 50, leads: 3 }]]);
    assert.ok(existsSync(join(out, "results.json")));
    // Budgets by the account's currency (no profile here: Singapore, hundredths), and the windows run to today — Meta's own last_7d / last_30d presets end yesterday (2026-10-08: a campaign switched on today showed 0 for the week).
    assert.deepEqual([r.currency, r.timezone, r.adsets.s2.daily_budget, r.windows], ["SGD", "Asia/Singapore", 50, { last_7d: { since: "2026-09-12", until: "2026-09-18" }, daily: { since: "2026-08-20", until: "2026-09-18" } }]);
    // Which copy wins (2026-10-11): the per-text rows summed per distinct text, the best lead-getter first; and nothing differs from the record.
    assert.deepEqual(r.texts.bodies.map((t) => [t.text.slice(0, 16), t.asset_id, t.ads, t.spend, t.impressions, t.clicks, t.leads, t.cost_per_lead, t.ctr]), [["Ladies in Bishan", "b1", 2, 60, 2000, 40, 4, 15, 2], ["Hand-written wor", "b2", 1, 30, 1000, 10, 0, null, 1]]);
    assert.deepEqual([r.texts.titles.length, r.texts.titles[0].leads, r.drift], [1, 5, []]);
    assert.deepEqual(seenRanges.sort(), [["ad", null, '{"since":"2026-09-12","until":"2026-09-18"}'], ["ad", "maximum", null], ["campaign", null, '{"since":"2026-08-20","until":"2026-09-18"}']], "the week and the days asked for as a time range to today, all time as Meta's preset");
    assert.deepEqual(metrics({ spend: "10.5", impressions: "1000", inline_link_clicks: "25", actions: [{ action_type: "lead", value: "3" }] }), { spend: 10.5, impressions: 1000, reach: 0, clicks: 25, leads: 3, cost_per_lead: 3.5, ctr: 2.5, cpm: 10.5, frequency: null, from: null, to: null });
    assert.deepEqual([metrics({ impressions: "3000", reach: "1000", quality_ranking: "BELOW_AVERAGE_35", engagement_rate_ranking: "UNKNOWN" }).frequency, metrics({ impressions: "3000", reach: "1000" }).quality_ranking, metrics({ impressions: "10", reach: "4", quality_ranking: "AVERAGE" }).quality_ranking, metrics({ impressions: "10", reach: "4", quality_ranking: "AVERAGE" }).engagement_ranking], [3, undefined, "average", null], "frequency from reach; Meta's rankings only when the pull asked for them (2026-11-09)");
    assert.deepEqual([statusWords("CAMPAIGN_PAUSED"), statusWords("SOMETHING_NEW"), statusWords(null)], ["paused with its campaign", "something new", "unknown"]);
    // The rows after the pull: what each ad was, and what it did.
    const rows = batchRows(d, "2026-09-13-men");
    const first = rows[0];
    assert.deepEqual([first.ad_id, first.adset_id, first.campaign_id, first.status, first.adset_status, first.offer, first.location, first.audience, first.callout, first.photos, first.scenes, first.exercise, first.age_tag, first.layout, first.style, first.palette, first.has_story, first.pin, first.radius_km, first.age_min, first.age_max, first.gender, first.preset, first.daily_budget, first.form_id, first.cta, first.headline, first.placeholder_words, first.spend, first.leads, first.cost_per_lead, first.ctr, first.leads_7d, first.spend_7d, first.pulled],
      ["ad4", "s2", "c1", "live", "live", "12 Week Total Body Reset", "BISHAN", "MEN WANTED", "BISHAN", "g01", "m-lunge", "lunge", "older", "t3-right-column", "s1-heavy-sans", "green-white", true, "Bishan", 3, 25, 60, "men", "Broad", 50, "4001", "SIGN_UP", "[PLACEHOLDER headline] x", true, 60, 4, 15, 2, 1, 20, "2026-09-18T09:00:00.000Z"]);
    assert.deepEqual([rows[1].photos, rows[1].scenes, rows[1].has_story, rows[1].status, rows[1].leads, rows[1].leads_7d], ["g01+r01", "m-lunge+real photo", false, "in Meta's review", 1, 0]);
    assert.deepEqual([rows[2].ad_id, rows[2].superseded, rows[2].status, rows[2].leads], ["ad2", true, "paused", 0]);
    // The gym's table: the cheapest lead first; the CSV with every column, quoting what needs it.
    const all = gymRows(d);
    assert.deepEqual(all.map((r) => r.ad_id), ["ad4", "ad6", "ad2"]);
    const csv = resultsCsv(all);
    assert.equal(csv.split("\n")[0], CSV_COLUMNS.join(","));
    assert.equal(csv.split("\n").length, 5, "a header, three rows, a final newline");
    assert.ok(csv.includes('"[PLACEHOLDER headline] x"') === false && csv.includes("[PLACEHOLDER headline] x"), "no comma, no quotes needed");
    assert.ok(resultsCsv([{ ...all[0], headline: 'Say "hi", now' }]).includes('"Say ""hi"", now"'));
    assert.ok(!JSON.stringify(r).includes(TOKEN));
    // A Taiwan gym (pulled last: it rewrites results.json): NT$2,000 is "2000" on Meta (whole units), and today is the account's day — 17:30 UTC is already the 19th in Taipei.
    writeFileSync(join(d, "gym-profile.json"), JSON.stringify({ locale: { country: "TW", currency: "TWD", timezone: "Asia/Taipei" } }));
    answers["c1/adsets"] = () => ({ data: [{ id: "s2", name: "0913 Bishan | …", status: "ACTIVE", effective_status: "ACTIVE", daily_budget: "2000" }] });
    // Read back (2026-10-11): the campaign renamed in Ads Manager, the budget raised there, an ad added by hand — each said, in words.
    answers["c1"] = () => ({ id: "c1", name: "renamed by hand", status: "PAUSED", effective_status: "ACTIVE", updated_time: "x" });
    answers["c1/ads"] = () => ({ data: [{ id: "ad4", name: "a", status: "ACTIVE", effective_status: "ACTIVE", adset_id: "s2" }, { id: "ad6", name: "b", status: "ACTIVE", effective_status: "IN_PROCESS", adset_id: "s2" }, { id: "ad2", name: "old", status: "PAUSED", effective_status: "PAUSED", adset_id: "s2" }, { id: "ad9", name: "by hand", status: "PAUSED", effective_status: "PAUSED", adset_id: "s2" }] });
    const tw = await pullResults({ client: client(), record: JSON.parse(readFileSync(join(out, "publish.json"), "utf-8")), batchDir: out, now: "2026-09-18T17:30:00.000Z" });
    assert.deepEqual([tw.currency, tw.adsets.s2.daily_budget, tw.windows.last_7d], ["TWD", 2000, { since: "2026-09-13", until: "2026-09-19" }], "whole units for TWD; the window in the account's time zone");
    assert.deepEqual(tw.drift.map((d) => d.text), [
      'the campaign is named "renamed by hand" on Meta; the app sent "0913 …" — the next create renames it back unless the campaign name here is changed to match',
      "ad set BISHAN's budget on Meta is TWD 2000 a day; the app's setting is TWD 50. A create leaves Ads Manager's budget as it is until you choose",
      "1 ad in the campaign was not made by this app",
    ]);
    assert.deepEqual(tw.drift.map((d) => [d.kind, d.callout || null, d.meta ?? null, d.app ?? null, d.fixable]), [["campaign_name", null, "renamed by hand", "0913 …", true], ["adset_budget", "BISHAN", 2000, 50, true], ["ads_extra", null, null, null, false]]);
    // Take Meta's figure (2026-10-11): the setting and the record follow Ads Manager; the line goes; a line that is only news cannot be taken.
    const { takeMetaValue } = await import("./meta-results.mjs");
    const took = takeMetaValue(out, tw.drift[1], { currency: "TWD" });
    const sAfter = JSON.parse(readFileSync(join(out, "publish-settings.json"), "utf-8")), rAfter = JSON.parse(readFileSync(join(out, "publish.json"), "utf-8")), xAfter = JSON.parse(readFileSync(join(out, "results.json"), "utf-8"));
    assert.deepEqual([sAfter.adsets.BISHAN.daily, rAfter.adsets.BISHAN.facts.daily, took.drift.map((d) => d.kind), xAfter.drift.map((d) => d.kind)], [2000, 2000, ["campaign_name", "ads_extra"], ["campaign_name", "ads_extra"]]);
    takeMetaValue(out, tw.drift[0], { currency: "TWD" });
    assert.deepEqual([JSON.parse(readFileSync(join(out, "publish-settings.json"), "utf-8")).campaign.name, JSON.parse(readFileSync(join(out, "publish.json"), "utf-8")).campaign.name], ["renamed by hand", "renamed by hand"]);
    assert.throws(() => takeMetaValue(out, tw.drift[2], { currency: "TWD" }), /nothing to take/);
    // The texts tied back to the drafts: by their words with the area and button filled, spacing aside; the best first; an unknown text listed unmatched.
    const { textRows, gymTextRows, driftFrom } = await import("./meta-results.mjs");
    writeFileSync(join(out, "copy.json"), JSON.stringify({ drafts: [
      { id: "c1", kind: "copy", message: "Ladies in {AREA}, text 0: the 12 Week Total Body Reset.\n\nTap {BUTTON}.", from: "lib-1", angle: "call-out", status: "keep" },
      { id: "c2", kind: "copy", message: "Something else entirely.", from: "lib-9", angle: "pain", status: "exclude" },
      { id: "h1", kind: "headline", headline: "{AREA} ladies: headline 0", from: "lib-2", angle: "identity", status: "keep" }] }));
    const texts = textRows(d, "2026-09-13-men");
    assert.deepEqual(texts.map((t) => [t.kind, t.draft_id, t.from, t.angle, t.matched, t.leads, t.currency, t.campaign_id]), [["headline", "h1", "lib-2", "identity", true, 5, "TWD", "c1"], ["copy", "c1", "lib-1", "call-out", true, 4, "TWD", "c1"], ["copy", null, null, null, false, 0, "TWD", "c1"]]);
    assert.equal(gymTextRows(d).length, 3);
    assert.deepEqual(driftFrom({ record: { campaign: { id: "c1", name: "n" }, adsets: { X: { id: "s9", name: "n", facts: { daily: 50 } } }, ads: { f: { id: "a1" } } }, campaign: { id: "c1", name: "n", status: "ARCHIVED" }, adsets: [], ads: [], currency: "SGD" })
      .map((d) => d.text), ["the campaign is archived on Meta: the next create makes a new one, with its ad sets and ads", "ad set X (s9) is no longer on Meta", "1 ad recorded here is no longer on Meta"]);
  } finally { for (const k of ["c1", "c1/adsets", "c1/ads", "c1/insights"]) delete answers[k]; rmSync(d, { recursive: true, force: true }); }
});

test("M15 budgets and days by the account: budgetFrom reads Meta's \"2000\" as SGD 20 and NT$2,000; dateWindow ends today in the account's time zone and spans N days, across a month's end; timeRange is Meta's parameter", async () => {
  const { budgetFrom, budgetUnits, dateWindow, timeRange, todayIn } = await import("./meta-api.mjs");
  assert.deepEqual([budgetFrom("2000", "SGD"), budgetFrom("2000", "TWD"), budgetFrom("2000", "twd"), budgetFrom(null, "SGD"), budgetFrom("", "TWD"), budgetUnits("JPY"), budgetUnits(undefined)], [20, 2000, 2000, null, null, 1, 100]);
  assert.deepEqual([todayIn("Asia/Taipei", "2026-09-18T17:30:00.000Z"), todayIn("Asia/Singapore", "2026-09-18T17:30:00.000Z"), todayIn("America/Los_Angeles", "2026-09-18T03:00:00.000Z")], ["2026-09-19", "2026-09-19", "2026-09-17"]);
  assert.deepEqual(dateWindow(7, { timezone: "Asia/Taipei", now: "2026-10-08T08:00:00.000Z" }), { since: "2026-10-02", until: "2026-10-08" });
  assert.deepEqual(dateWindow(30, { timezone: "Asia/Singapore", now: "2026-03-02T01:00:00.000Z" }), { since: "2026-02-01", until: "2026-03-02" }, "February's 28 days counted");
  assert.deepEqual(dateWindow(1, { timezone: "Asia/Taipei", now: "2026-10-08T08:00:00.000Z" }), { since: "2026-10-08", until: "2026-10-08" });
  assert.equal(timeRange(7, { timezone: "Asia/Taipei", now: "2026-10-08T08:00:00.000Z" }), '{"since":"2026-10-02","until":"2026-10-08"}');
  assert.match(dateWindow(7, { timezone: "Not/AZone", now: "2026-10-08T08:00:00.000Z" }).until, /^2026-10-08$/, "an unknown zone falls back to UTC rather than failing the pull");
});

test("M9 the account's history: every campaign, ad set and ad the account ran, with its creative's image, words and form, the ad set's gender, ages, place and targeting, and Meta's all-time numbers; rows leave out the ads this app made; the chosen ads' images land in references/ with their record beside them and their words become copy references with their results — nothing fetched twice, videos said so; the CSV carries both sources", async () => {
  const { pullAccountHistory, historyRows, allRows, importFromAccount, readCopyRefs, readHistory, resultsCsv } = await import("./meta-results.mjs");
  const d = mkdtempSync(join(tmpdir(), "meta-history-"));
  try {
    // One ad made by this app (a publish record names it), two of theirs (an image and a video), on two ad sets.
    mkdirSync(join(d, "outputs", "b1"), { recursive: true });
    writeFileSync(join(d, "outputs", "b1", "publish.json"), JSON.stringify({ campaign: { id: "c9" }, adsets: {}, ads: { f: { id: "ours1" } }, superseded: [] }));
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    Object.assign(answers, {
      "act_111/campaigns": () => ({ data: [{ id: "c1", name: "0331 12 Week Challenge", status: "ACTIVE", effective_status: "ACTIVE", objective: "OUTCOME_LEADS", created_time: "2026-03-31T10:00:00+0800" }, { id: "c9", name: "ours", status: "PAUSED", effective_status: "PAUSED" }] }),
      "act_111/adsets": () => ({ data: [{ id: "s1", campaign_id: "c1", name: "0331 Thomson | Abs | Audience: Thomson + 4KM, Female, Fitness, 25-55", status: "ACTIVE", effective_status: "ACTIVE", daily_budget: "8000", created_time: "2026-03-31T10:00:00+0800", targeting: { genders: [2], age_min: 25, age_max: 55, geo_locations: { places: [{ key: "107327800879305", name: "6 Sin Ming Road, Tower 2", radius: 4 }] }, flexible_spec: [{ interests: [{ id: "6003277229371", name: "Physical fitness (fitness)" }] }] } }] }),
      "act_111/ads": () => ({ data: [
        { id: "a1", name: "0331 Thomson | Abs | Image: Gold", adset_id: "s1", campaign_id: "c1", status: "ACTIVE", effective_status: "ACTIVE", created_time: "2026-03-31T11:00:00+0800", creative: { id: "cr1", thumbnail_url: "https://x/t.jpg", asset_feed_spec: { images: [{ hash: "h1" }, { hash: "h1" }], bodies: [{ text: "If you've ever walked into a gym…" }], titles: [{ text: "Thomson Ladies — your reset" }], call_to_actions: [{ type: "APPLY_NOW", value: { lead_gen_form_id: "4001" } }] } } },
        { id: "a2", name: "0331 Thomson | Abs | Video: V1", adset_id: "s1", campaign_id: "c1", status: "PAUSED", effective_status: "PAUSED", created_time: "2026-04-01T11:00:00+0800", creative: { id: "cr2", object_type: "VIDEO", thumbnail_url: "https://x/v.jpg", object_story_spec: { page_id: "77", video_data: { video_id: "v1", message: "Video words", title: "Video title", image_hash: "h2" } } } },
        { id: "ours1", name: "made here", adset_id: "s9", campaign_id: "c9", status: "PAUSED", effective_status: "PAUSED", creative: { id: "cr9", image_hash: "h9" } },
        { id: "a3", name: "a post", adset_id: "s1", campaign_id: "c1", status: "PAUSED", effective_status: "PAUSED", creative: { id: "cr3", object_type: "SHARE", body: "Post words" } },
      ] }),
      "act_111/insights": (q) => ({ data: q.get("date_preset") === "maximum" ? [{ ad_id: "a1", spend: "837.21", impressions: "26526", reach: "11781", clicks: "611", inline_link_clicks: "234", actions: [{ action_type: "lead", value: "30" }] }, { ad_id: "a2", spend: "100", impressions: "5000", inline_link_clicks: "40", actions: [] }] : [{ ad_id: "a1", spend: "100", impressions: "3000", inline_link_clicks: "30", actions: [{ action_type: "lead", value: "4" }] }] }),
      "act_111/adimages": (q) => ({ data: JSON.parse(q.get("hashes")).map((h) => ({ hash: h, url: `${url}/${META_API_VERSION}/img-${h}` })) }),
      "img-h1": () => png, "img-h2": () => Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]),
    });
    const h = await pullAccountHistory({ client: client(), accountId: "111", gymDir: d, now: "2026-09-18T10:00:00.000Z" });
    assert.deepEqual([h.account, h.campaigns.length, h.adsets.length, h.ads.length, readHistory(d).pulled], ["act_111", 2, 1, 4, "2026-09-18T10:00:00.000Z"]);
    assert.deepEqual([h.ads.find((a) => a.id === "a3").media, h.ads.find((a) => a.id === "a3").importable], ["other", false]);
    const a1 = h.ads.find((a) => a.id === "a1"), a2 = h.ads.find((a) => a.id === "a2"), s1 = h.adsets[0];
    assert.deepEqual([a1.media, a1.hashes, a1.body, a1.title, a1.form_id, a1.campaign, a1.all_time.leads, a1.all_time.cost_per_lead, a1.last_30d.leads, a2.media, a2.hashes, a2.body], ["image", ["h1"], "If you've ever walked into a gym…", "Thomson Ladies — your reset", "4001", "0331 12 Week Challenge", 30, 27.91, 4, "video", [], "Video words"]);
    assert.deepEqual([a2.poster, a2.importable, a2.title], ["h2", true, "Video title"], "a video ad's poster frame is its picture");
    assert.deepEqual([s1.gender, s1.age_min, s1.age_max, s1.geo, s1.audience, s1.targeting, s1.daily_budget], ["women", 25, 55, "6 Sin Ming Road, Tower 2 +4km", "Fitness", "Physical fitness (fitness) (interests)", 80]);
    // The rows: theirs only, the cheapest lead first, the parameters Meta knows.
    const rows = historyRows(d);
    assert.deepEqual(rows.map((r) => [r.ad_id, r.source, r.status, r.leads, r.cost_per_lead, r.gender, r.audience, r.preset, r.pin, r.headline, r.in_library, r.layout]), [["a1", "account", "live", 30, 27.91, "women", "Fitness", "Physical fitness (fitness) (interests)", "6 Sin Ming Road, Tower 2 +4km", "Thomson Ladies — your reset", false, null], ["a2", "account", "paused", 0, null, "women", "Fitness", "Physical fitness (fitness) (interests)", "6 Sin Ming Road, Tower 2 +4km", "Video title", false, null], ["a3", "account", "paused", 0, null, "women", "Fitness", "Physical fitness (fitness) (interests)", "6 Sin Ming Road, Tower 2 +4km", null, false, null]], "the ad made here is not a history row");
    assert.deepEqual(allRows(d).map((r) => r.ad_id), ["a1", "a2", "a3"], "no batch rows in this gym; the history alone");
    const csv = resultsCsv(rows); assert.ok(csv.startsWith("source,gym,batch,") && csv.includes("account,")); 
    // Into the library: the image ad's picture and words; the video ad's words only, its image skipped and said so.
    const fetched = [];
    const fetchImpl = async (u) => { fetched.push(u); const res = await fetch(u); return res; };
    const done = await importFromAccount({ client: client(), accountId: "111", gymDir: d, adIds: ["a1", "a2", "nope"], fetchImpl });
    assert.deepEqual([done.images, done.images_kept, done.copy, done.copy_kept, done.skipped], [2, 0, 2, 0, []]);
    assert.ok(existsSync(join(d, "references", "meta-a1.png")) && existsSync(join(d, "references", "meta-a2.jpg")), "the image (a PNG by its bytes) and the video's poster (a JPEG)");
    assert.equal(JSON.parse(readFileSync(join(d, "references", "meta-a2.jpg.meta.json"), "utf-8")).kind, "the video's poster frame");
    const meta = JSON.parse(readFileSync(join(d, "references", "meta-a1.png.meta.json"), "utf-8"));
    assert.deepEqual([meta.ad_id, meta.leads, meta.cost_per_lead, meta.title], ["a1", 30, 27.91, "Thomson Ladies — your reset"]);
    const refs = readCopyRefs(d).refs;
    assert.deepEqual(refs.map((r) => [r.id, r.source, r.headline, r.results.leads, r.results.cost_per_lead]), [["meta-a1", "account", "Thomson Ladies — your reset", 30, 27.91], ["meta-a2", "account", "Video title", 0, null]]);
    assert.ok(historyRows(d).find((r) => r.ad_id === "a1").in_library && historyRows(d).find((r) => r.ad_id === "a2").in_library, "both are in the library now (the words count)");
    // Again: nothing fetched twice, the copy references updated in place, a note the owner wrote kept.
    const c = readCopyRefs(d); c.refs[0].note = "our best"; writeFileSync(join(d, "copy-references.json"), JSON.stringify(c));
    fetched.length = 0;
    const again = await importFromAccount({ client: client(), accountId: "111", gymDir: d, adIds: ["a1"], fetchImpl });
    assert.deepEqual([again.images, again.images_kept, again.copy, again.copy_kept, fetched], [0, 1, 0, 1, []]);
    const none = await importFromAccount({ client: client(), accountId: "111", gymDir: d, adIds: ["a3"], fetchImpl });
    assert.deepEqual([none.images, none.skipped], [0, ["a3: other ad with no picture to bring"]]);
    assert.equal(readCopyRefs(d).refs[0].note, "our best");
    await assert.rejects(importFromAccount({ client: client(), accountId: "111", gymDir: d, adIds: ["nope"], fetchImpl }), /none of those ads/);
    assert.ok(!JSON.stringify(h).includes(TOKEN) && !readFileSync(join(d, "copy-references.json"), "utf-8").includes(TOKEN));
  } finally { for (const k of ["act_111/campaigns", "act_111/adsets", "act_111/ads", "act_111/insights", "act_111/adimages", "img-h1"]) delete answers[k]; rmSync(d, { recursive: true, force: true }); }
});

test("M10 the ad-set level: rows from both sources grouped by ad set with the sum of their ads' numbers, the ad set's facts, remade ads counted apart, the cheapest lead first; rows without an ad set are left out", async () => {
  const { adsetRows, campaignRows } = await import("./meta-results.mjs");
  const rows = [
    { source: "app", batch: "b1", callout: "BISHAN", adset_id: "s1", campaign_id: "c1", adset_status: "paused", gender: "men", age_min: 25, age_max: 60, pin: "Bishan", preset: "Broad", daily_budget: 50, spend: 20, impressions: 1000, reach: 900, clicks: 30, leads: 2, superseded: false, pulled: "p" },
    { source: "app", batch: "b1", callout: "BISHAN", adset_id: "s1", campaign_id: "c1", adset_status: "paused", gender: "men", age_min: 25, age_max: 60, pin: "Bishan", preset: "Broad", daily_budget: 50, spend: 10, impressions: 500, reach: 400, clicks: 10, leads: 3, superseded: false },
    { source: "app", batch: "b1", callout: "BISHAN", adset_id: "s1", campaign_id: "c1", spend: 5, impressions: 100, reach: 90, clicks: 1, leads: 0, superseded: true },
    { source: "account", adset_id: "s9", adset_name: "0331 Katong | Abs", campaign: "0331 Challenge", campaign_id: "c9", adset_status: "live", gender: "women", age_min: 25, age_max: 55, pin: "Katong +4km", countries: "SG", abroad: false, preset: "Fitness", daily_budget: 80, audience: "Fitness", spend: 300, impressions: 9000, reach: 5000, clicks: 90, leads: 30, superseded: false, pulled: "p" },
    { source: "account", adset_id: "s9", adset_name: "0331 Katong | Abs", campaign: "0331 Challenge", campaign_id: "c9", spend: 100, impressions: 1000, reach: 800, clicks: 10, leads: 0, superseded: false },
    { source: "account", adset_id: "sBD", adset_name: "BD set", countries: "BD+SG", abroad: true, spend: 100, impressions: 1000, reach: 800, clicks: 100, leads: 50, superseded: false },
    { source: "account", adset_id: null, spend: 999, leads: 999 },
  ];
  const sets = adsetRows(rows);
  assert.deepEqual(sets.map((s) => [s.adset_id, s.source, s.name, s.ads, s.superseded, s.spend, s.impressions, s.clicks, s.leads, s.cost_per_lead, s.ctr, s.gender, s.age_min, s.pin, s.targeting, s.abroad]),
    [["sBD", "account", "BD set", 1, 0, 100, 1000, 100, 50, 2, 10, null, null, null, null, true], ["s1", "app", "BISHAN · b1", 2, 1, 35, 1600, 41, 5, 7, 2.56, "men", 25, "Bishan", "Broad", false], ["s9", "account", "0331 Katong | Abs", 2, 0, 400, 10000, 100, 30, 13.33, 1, "women", 25, "Katong +4km", "Fitness", false]],
    "grouped, summed (the remade ad's spend counts, the ad itself apart), cheapest lead first — the abroad one is flagged, not hidden");
  assert.deepEqual(adsetRows([]), []);
  // The campaign level: ad sets and ads counted, numbers summed, the abroad flag carried up.
  const camps = campaignRows(rows.map((r, i) => ({ ...r, campaign: r.campaign || (r.campaign_id === "c1" ? null : r.campaign), batch: r.batch, campaign_status: r.campaign_id === "c9" ? "live" : "paused" })));
  assert.deepEqual(camps.map((c) => [c.campaign_id, c.source, c.name, c.status, c.adsets, c.ads, c.superseded, c.spend, c.leads, c.cost_per_lead, c.abroad]), [["c1", "app", "b1", "paused", 1, 2, 1, 35, 5, 7, false], ["c9", "account", "0331 Challenge", "live", 1, 2, 0, 400, 30, 13.33, false]], "the campaign level; the BD row has no campaign id and stays out");
  assert.deepEqual(campaignRows([]), []);
});

test("M11 copy on the plan: the kept copies ride as Meta text options — up to five bodies, titles and descriptions per creative, all labelled for every placement rule; more kept than the number per ad rotates across the ads; one kept copy with no Stories version keeps the plain link_data creative; several texts without a Stories version put both placement labels on the one image; the record's facts name the copies; a setting of 1 to 5 holds", async () => {
  const { buildPlan } = await import("./meta-publish.mjs");
  const profile = { display_name: "Sculpt Society", gym_abbr: "SCS", website: "https://sculptsociety.com.sg", locale: { country: "SG", currency: "SGD" },
    meta_assets: { ad_account_id: "act_111", page_id: "77", instagram_user_id: "88", lead_form_id: "4001", singapore_beneficiary_id: "4260400000000001", singapore_payer_id: "4260400000000001" },
    campaign_defaults: { budget: { amount: 50, currency: "SGD" } }, targeting_defaults: { geo: { radius_pins: [{ label: "Sin Ming", place_key: "107327800879305", radius_km: 5 }] } } };
  const words = { location: "BISHAN", audience: "MEN WANTED", offer: "12 Week Total Body Reset" };
  const kept = Array.from({ length: 3 }, (_, i) => ({ folder: `10${i + 1}-c0${i + 1}-bishan-t3-green-white`, file: `10${i + 1}-x/1x1/a.png`, location: "BISHAN", words, story: i === 0 ? "101-x/9x16/s.png" : null }));
  const copies = Array.from({ length: 7 }, (_, i) => ({ id: `c${i}`, message: `Text ${i} about the 12 Week Total Body Reset. Tap {BUTTON}.`, headline: `Headline ${i}`, description: i % 2 ? `Desc ${i}` : "" }));
  const batch = { batch_id: "2026-09-13-men" };
  // Five per ad (the default), seven kept: the options rotate; every text is labelled for the placement rules.
  const p = buildPlan({ profile, batch, kept, presets: { presets: [] }, copies });
  assert.deepEqual([p.copy, p.words.placeholders, p.words.headline], [{ kept: 7, max_options: 5, per_ad: 5, rotating: true, descriptions: 3, headlines: { kept: 0, max_options: 5, per_ad: 0, rotating: false } }, [], "Headline 0"]);
  assert.ok(p.warnings.some((w) => /7 copies kept, 5 per ad: they rotate/.test(w)) && !p.warnings.some((w) => /placeholder/.test(w)));
  assert.ok(p.warnings.some((w) => /3 kept copies have a description; Meta takes one description per placement rule/.test(w)), "one description per rule (Meta refused several, 2026-09-18)"); assert.equal(p.copy.descriptions, 3);
  assert.deepEqual(p.ads.map((a) => a.copies.join("")), ["c0c1c2c3c4", "c5c6c0c1c2", "c3c4c5c6c0"]);
  const afs = p.ads[0].creative.asset_feed_spec;
  assert.deepEqual([afs.bodies.length, afs.titles.length, afs.descriptions, afs.bodies[0], afs.titles[4], afs.images.length], [5, 5, [{ text: "Desc 1", adlabels: [{ name: "copy" }] }], { text: "Text 0 about the 12 Week Total Body Reset. Tap Sign up.", adlabels: [{ name: "copy" }] }, { text: "Headline 4", adlabels: [{ name: "copy" }] }, 2]);
  assert.deepEqual(afs.asset_customization_rules.map((r) => [r.image_label.name, r.body_label.name, r.title_label.name, r.description_label.name]), [["story", "copy", "copy", "copy"], ["square", "copy", "copy", "copy"]]);
  // Several texts, no Stories version: one image carrying both placement labels, so Meta's two rules still hold.
  const afs2 = p.ads[1].creative.asset_feed_spec;
  assert.deepEqual([afs2.images, afs2.bodies.length, afs2.asset_customization_rules.length], [[{ hash: "(1:1 hash)", adlabels: [{ name: "square" }, { name: "story" }] }], 5, 2]);
  assert.equal(p.ads[1].creative.object_story_spec.link_data, undefined);
  // One per ad: each ad carries the next copy; a single kept copy and no Stories version keeps the plain creative.
  const one = buildPlan({ profile, batch, kept, presets: { presets: [] }, copies, settings: { copy: { max_options: 1 } } });
  assert.deepEqual([one.copy.per_ad, one.ads.map((a) => a.copies.join(""))], [1, ["c0", "c1", "c2"]]);
  assert.equal(one.ads[1].creative.asset_feed_spec, undefined, "one text, no Stories version: link_data as before");
  assert.equal(one.ads[1].creative.object_story_spec.link_data.message, "Text 1 about the 12 Week Total Body Reset. Tap Sign up.");
  assert.deepEqual([one.ads[0].creative.asset_feed_spec.bodies, one.ads[0].creative.asset_feed_spec.asset_customization_rules[0].body_label], [[{ text: "Text 0 about the 12 Week Total Body Reset. Tap Sign up." }], undefined], "one text with a Stories version: unlabelled, the rules by image only");
  // The setting holds 1 to 5; nothing kept → placeholders and the plain words.
  assert.equal(buildPlan({ profile, batch, kept, presets: { presets: [] }, copies, settings: { copy: { max_options: 9 } } }).copy.max_options, 5);
  const none = buildPlan({ profile, batch, kept, presets: { presets: [] }, copies: [] });
  assert.deepEqual([none.copy, none.words.placeholders.length, none.ads[0].copies], [{ kept: 0, max_options: 5, per_ad: 0, rotating: false, descriptions: 0, headlines: { kept: 0, max_options: 5, per_ad: 0, rotating: false } }, 3, []]);
  assert.ok(none.warnings.some((w) => /draft and keep copy/.test(w)));
  // The button chosen in the settings applies to every kept copy.
  const cta = buildPlan({ profile, batch, kept, presets: { presets: [] }, copies: copies.slice(0, 1), settings: { words: { cta: "APPLY_NOW" } } });
  assert.deepEqual(cta.ads[0].creative.asset_feed_spec.call_to_actions, [{ type: "APPLY_NOW", value: { lead_gen_form_id: "4001" } }]);
  assert.equal(cta.ads[0].creative.asset_feed_spec.bodies[0].text, "Text 0 about the 12 Week Total Body Reset. Tap Apply now.", "the copy's {BUTTON} is the chosen button's name, so the words and the button never disagree");
  // Headlines are their own list: bodies from the kept copies, titles from the kept headlines, each rotated by its own number; {AREA} becomes each ad set's own area.
  const bodiesOnly = Array.from({ length: 3 }, (_, i) => ({ id: `b${i}`, message: `Ladies in {AREA}, text ${i}: the 12 Week Total Body Reset. Tap {BUTTON}.`, headline: "", description: "" }));
  const heads = Array.from({ length: 6 }, (_, i) => ({ id: `h${i}`, headline: `{AREA} ladies: headline ${i}`, description: i === 0 ? "One description" : "" }));
  const keptTwo = [{ ...kept[0] }, { ...kept[1], location: "ANG MO KIO" }];
  const two = buildPlan({ profile, batch, kept: keptTwo, presets: { presets: [] }, copies: bodiesOnly, headlines: heads, settings: { copy: { max_options: 2, max_headlines: 4 } } });
  assert.deepEqual([two.copy.kept, two.copy.headlines, two.copy.descriptions], [3, { kept: 6, max_options: 4, per_ad: 4, rotating: true }, 1]);
  assert.deepEqual([two.ads[0].copies, two.ads[0].headlines, two.ads[1].copies, two.ads[1].headlines], [["b0", "b1"], ["h0", "h1", "h2", "h3"], ["b2", "b0"], ["h4", "h5", "h0", "h1"]], "each list rotates by its own number");
  const a0 = two.ads[0].creative.asset_feed_spec, a1 = two.ads[1].creative.asset_feed_spec;
  assert.deepEqual([a0.bodies[0].text, a0.titles.map((t) => t.text), a0.descriptions], ["Ladies in Bishan, text 0: the 12 Week Total Body Reset. Tap Sign up.", ["Bishan ladies: headline 0", "Bishan ladies: headline 1", "Bishan ladies: headline 2", "Bishan ladies: headline 3"], [{ text: "One description", adlabels: [{ name: "copy" }] }]]);
  assert.deepEqual([a1.bodies.map((t) => t.text), a1.titles[0].text], [["Ladies in Ang Mo Kio, text 2: the 12 Week Total Body Reset. Tap Sign up.", "Ladies in Ang Mo Kio, text 0: the 12 Week Total Body Reset. Tap Sign up."], "Ang Mo Kio ladies: headline 4"], "the second ad set's own area");
  assert.ok(two.warnings.some((w) => /6 headlines kept, 4 per ad: they rotate/.test(w)));
  // An acronym callout stays in capitals in the copy and the names (2026-10-10: Aether Athletics' "CBD" read "Cbd").
  const cbd = buildPlan({ profile, batch, kept: [{ ...kept[0], location: "CBD" }, { ...kept[1], location: "ANG MO KIO" }], presets: { presets: [] }, copies: bodiesOnly.slice(0, 1), headlines: heads.slice(0, 1) });
  assert.deepEqual([cbd.ads[0].creative.asset_feed_spec.bodies[0].text, cbd.ads[0].creative.asset_feed_spec.titles[0].text, cbd.adsets[0].name.split(" | ")[0], cbd.ads[0].name.split(" | ")[0], cbd.adsets[1].name.split(" | ")[0]],
    ["Ladies in CBD, text 0: the 12 Week Total Body Reset. Tap Sign up.", "CBD ladies: headline 0", "0913 CBD", "0913 CBD", "0913 Ang Mo Kio"]);
  // No headline kept and the copies carry none: a placeholder headline, and a warning that says so.
  const noHead = buildPlan({ profile, batch, kept, presets: { presets: [] }, copies: bodiesOnly, headlines: [] });
  assert.deepEqual([noHead.ads[0].creative.asset_feed_spec.titles.map((t) => t.text), noHead.ads[0].headlines], [[noHead.words.headline], []]);
  assert.ok(noHead.warnings.some((w) => /no headline kept: draft and keep headlines/.test(w)));
  assert.equal(buildPlan({ profile, batch, kept, presets: { presets: [] }, copies: bodiesOnly, headlines: heads, settings: { copy: { max_headlines: 9 } } }).copy.headlines.max_options, 5);
});

test("M12 a Taiwan gym's plan (2026-10-07, F45 Xinyi): no Singapore identity asked for and no regulated category on the ad sets; the budget in whole TWD (500 is 500, not 50000); no locale targeting (their house style reaches everyone near the gym); the Chinese callout and offer in the names; {AREA} filled as 信義區 and {BUTTON} as 立即報名 in the kept copy and headline", async () => {
  const { buildPlan } = await import("./meta-publish.mjs");
  const d = mkdtempSync(join(tmpdir(), "meta-plan-tw-"));
  const ad = { folder: "101-c01-信義區-t1-white-on-dark", file: "101-x/1x1/a.png", location: "信義區", photos: ["g01"], words: { location: "信義區", audience: "女生限定", offer: "六週中年體態雕塑計畫" } };
  writeFileSync(join(d, "batch.json"), JSON.stringify({ batch_id: "2026-10-07-xinyi", ads: [ad] }));
  const { keptAds } = await import("./meta-publish.mjs");
  const kept = keptAds(d);
  const profile = { display_name: "F45 Xinyi", gym_abbr: "FXI", website: "https://f45xinyi.com/6weekplan", locale: { country: "TW", currency: "TWD", timezone: "Asia/Taipei", languages: ["zh_TW"] },
    meta_assets: { ad_account_id: "act_5595320690525032", page_id: "105176144862096", instagram_user_id: "17841449500342630", lead_form_id: "9001", taiwan_beneficiary_id: "2104803986589314", taiwan_payer_id: "2104803986589314" },
    campaign_defaults: { budget: { level: "adset", amount: 500, currency: "TWD", bid_strategy: "LOWEST_COST_WITHOUT_CAP" } },
    targeting_defaults: { geo: { radius_pins: [{ label: "F45 Xinyi 信義", place_key: "105176144862096", place_name: "F45 Xinyi 信義", lat: 25.0332, lng: 121.5591, radius_km: 3, callouts: ["信義區"] }] }, demographics: { age_min: 28, age_max: 50, callout_genders: { "女生限定": "women" } } } };
  const presets = { presets: [{ id: "broad", name: "Broad", spec: {}, summary: [], stats: { adsets: 0, leads: 0, genders: { men: 0, women: 0, all: 0 } } }] };
  const copies = [{ id: "c1", message: "{AREA}的妳，六週中年體態雕塑計畫現在開始。\n點擊{BUTTON}。", headline: "", description: "" }];
  const headlines = [{ id: "h1", headline: "{AREA}女生限定：六週中年體態雕塑計畫", description: "" }];
  const p = buildPlan({ profile, batch: { batch_id: "2026-10-07-xinyi" }, kept, presets, copies, headlines, settings: { words: { cta: "SIGN_UP" } } });
  assert.deepEqual([p.ready, p.problems], [true, []], p.problems.join(" | "));
  const set = p.adsets[0];
  // Taiwan is gated like Singapore (2026-10-08): the regulated category and the verified advertiser on every ad set.
  assert.deepEqual([set.payload.regional_regulated_categories, set.payload.regional_regulation_identities], [["TAIWAN_UNIVERSAL"], { taiwan_universal_beneficiary: "2104803986589314", taiwan_universal_payer: "2104803986589314" }]);
  assert.deepEqual([set.callout, set.gender, set.payload.daily_budget, set.payload.targeting.geo_locations.places[0].key, "regional_regulated_categories" in set.payload, "locales" in set.payload.targeting], ["信義區", "women", 500, "105176144862096", true, false]);
  assert.match(set.payload.name, /信義區 \| 六週中年體態雕塑計畫 \| Audience: F45 Xinyi 信義 \+ 3KM, Female/);
  assert.match(p.campaign.name, /六週中年體態雕塑計畫 \| FXI \| 女生限定/i);
  assert.deepEqual([p.budget.daily, p.budget.level], [500, "adset"]);
  const creative = p.ads[0].creative, bodies = creative.asset_feed_spec?.bodies?.map((b) => b.text) || [creative.object_story_spec.link_data.message], titles = creative.asset_feed_spec?.titles?.map((t) => t.text) || [creative.object_story_spec.link_data.name];
  assert.equal(bodies[0], "信義區的妳，六週中年體態雕塑計畫現在開始。\n點擊立即報名。");
  assert.equal(titles[0], "信義區女生限定：六週中年體態雕塑計畫");
});

test("M13 a callout with no pin takes the account's most-used pin (2026-10-07): from the reading when there is one, else from the ad sets; a place with its radius and name, the callout on it; a second callout gets the same; an account that never pinned takes the gym's location point; neither is said; nothing for a callout that has a pin", async () => {
  const { findPin } = await import("./meta-publish.mjs");
  const { pinFor, validateProfile } = await import("./client-config.mjs");
  const fresh = () => ({ locale: { country: "SG" }, meta_assets: { ad_account_id: "act_111" }, locations: [{ label: "Sin Ming", postal_code: "575583", lat: 1.35, lng: 103.83 }], targeting_defaults: { geo: { countries: ["SG"], radius_pins: [] } } });
  // The account's ad sets as the fixture first has them (earlier tests replace this answer): the Sin Ming place (2 ad sets) over the Bishan point (1).
  const place = { key: "107327800879305", name: "6 Sin Ming Road, Tower 2", latitude: "1.353055", longitude: "103.836321", radius: 5, distance_unit: "kilometer" };
  answers["act_111/adsets"] = () => ({ data: [
    { id: "s1", name: "0715 Thomson | Fit Fathers", targeting: { geo_locations: { places: [place], location_types: ["home", "recent"] } } },
    { id: "s2", name: "0331 Thomson | Abs", targeting: { geo_locations: { places: [place], location_types: ["home", "recent"] } } },
    { id: "s3", name: "Bishan test", targeting: { geo_locations: { custom_locations: [{ latitude: 1.3524823, longitude: 103.835747, radius: 3, distance_unit: "kilometer" }], location_types: ["home"] } } },
  ] });
  let p = fresh(), r = await findPin(p, client(), { callouts: ["THOMSON", "BISHAN"] });
  assert.equal(r.filled.length, 2);
  assert.deepEqual([r.filled[0].callout, r.filled[0].pin.place_key, r.filled[0].pin.place_name, r.filled[0].pin.radius_km, r.filled[0].pin.callouts, r.filled[0].pin.source, r.filled[0].adsets, r.filled[0].from], ["THOMSON", "107327800879305", "6 Sin Ming Road, Tower 2", 5, ["THOMSON"], "account-history", 2, "the ad account's ad sets"]);
  assert.equal(r.filled[1].pin.callouts[0], "BISHAN");
  assert.equal(r.filled[0].others[0].adsets, 1, "the other pin the account ran is said");
  assert.deepEqual((validateProfile(p).errors || []).filter((e) => /pin|callout/i.test(e)), [], "the filled pins pass the profile's pin rules");
  assert.equal(pinFor(p, "THOMSON").pin.place_key, "107327800879305");
  // From the reading, no call: the most-used pin there.
  calls = [];
  p = fresh(); r = await findPin(p, client(), { callouts: ["TAIPEI"], reading: { pins: [{ kind: "place", key: "234073976634411", name: "Taipei 101", lat: 25.03, lng: 121.56, radius_km: 2.5, location_types: ["home", "recent"], adsets: 28 }, { kind: "place", key: "107977882563092", name: "Taipei 101 (2)", lat: 25.03, lng: 121.56, radius_km: 4.5, location_types: ["home", "recent"], adsets: 50 }] } });
  assert.deepEqual([r.filled[0].pin.place_key, r.filled[0].pin.radius_km, r.filled[0].from, calls.length], ["107977882563092", 4.5, "the From the ad account reading", 0], "the most used, whatever the order; no call");
  // A callout that already has a pin: nothing.
  r = await findPin(p, client(), { callouts: ["TAIPEI"] });
  assert.deepEqual([r.needed, r.filled], [false, []]);
  // No pin anywhere in the account: the gym's own location point.
  p = fresh(); r = await findPin(p, client(), { callouts: ["THOMSON"], reading: { pins: [] } });
  assert.deepEqual([r.filled[0].pin.lat, r.filled[0].pin.lng, r.filled[0].pin.source, r.filled[0].pin.postal_code], [1.35, 103.83, "gym-location", "575583"]);
  // Neither: said, nothing written.
  p = { ...fresh(), locations: [] }; r = await findPin(p, client(), { callouts: ["THOMSON"], reading: { pins: [] } });
  assert.deepEqual(r.filled, []); assert.match(r.reason, /add a pin on Targeting & budget/);
  assert.equal(p.targeting_defaults.geo.radius_pins.length, 0);
});


test("M14 Taiwan's advertiser identity (2026-10-08, F45 Xinyi's first create): the rule is per country — a Taiwan gym's plan without the identity is refused in words; findIdentity reads TAIWAN_UNIVERSAL from the account's ad sets into taiwan_beneficiary_id / taiwan_payer_id (never the Singapore fields); a Malaysian gym needs none; the payload names the category and both identities; the Singapore names still work", async () => {
  const { findIdentity, findSingaporeIdentity, setIdentity, regulatedFor, hasIdentity, regulatedPayload, buildPlan, keptAds, REGULATED } = await import("./meta-publish.mjs");
  assert.deepEqual([regulatedFor({ locale: { country: "TW" } }).category, regulatedFor({ locale: { country: "SG" } }).category, regulatedFor({}).category, regulatedFor({ locale: { country: "MY" } })], ["TAIWAN_UNIVERSAL", "SINGAPORE_UNIVERSAL", "SINGAPORE_UNIVERSAL", null]);
  assert.equal(findSingaporeIdentity, findIdentity, "the Singapore name is the same rule");
  const tw = (ben, name) => ({ id: name, name, regional_regulated_categories: ["TAIWAN_UNIVERSAL"], regional_regulation_identities: { taiwan_universal_beneficiary: ben, taiwan_universal_payer: ben } });
  answers["act_111/adsets"] = () => ({ data: [tw("2104803986589314", "0713 6 Week 中年體態雕塑"), tw("2104803986589314", "0713 6 Week 女生蜜桃臀"), { id: "s9", name: "old", regional_regulated_categories: ["SINGAPORE_UNIVERSAL"], regional_regulation_identities: { singapore_universal_beneficiary: "233378150402473", singapore_universal_payer: "233378150402473" } }] });
  const p = { locale: { country: "TW" }, meta_assets: { ad_account_id: "act_111" } };
  const f = await findIdentity(p, client());
  assert.deepEqual([f.set.beneficiary, f.country, p.meta_assets.taiwan_beneficiary_id, p.meta_assets.taiwan_payer_id, p.meta_assets.singapore_beneficiary_id, hasIdentity(p)], ["2104803986589314", "Taiwan", "2104803986589314", "2104803986589314", undefined, true], "the Taiwan identity, not the Singapore one, into the Taiwan fields");
  assert.match(p.meta_assets.labels.taiwan_identity, /from 2 existing ad set/);
  assert.deepEqual(regulatedPayload(p), { regional_regulated_categories: ["TAIWAN_UNIVERSAL"], regional_regulation_identities: { taiwan_universal_beneficiary: "2104803986589314", taiwan_universal_payer: "2104803986589314" } });
  assert.deepEqual(regulatedPayload({ locale: { country: "MY" }, meta_assets: {} }), {});
  assert.deepEqual(await findIdentity({ locale: { country: "MY" }, meta_assets: { ad_account_id: "act_111" } }, client()), { needed: false, choices: [] });
  // A plan without the identity is refused in words.
  const d = mkdtempSync(join(tmpdir(), "meta-plan-tw2-"));
  writeFileSync(join(d, "batch.json"), JSON.stringify({ batch_id: "b", ads: [{ folder: "101-c01-信義區-t1-white-on-dark", file: "101-x/1x1/a.png", location: "信義區", photos: ["g01"], words: { location: "信義區", audience: "女性", offer: "六週全身體態改造計畫" } }] }));
  const profile = { display_name: "F45 Xinyi", gym_abbr: "FXI", website: "https://f45xinyi.com", locale: { country: "TW", currency: "TWD" }, meta_assets: { ad_account_id: "act_5595320690525032", page_id: "105176144862096", lead_form_id: "9001" }, campaign_defaults: { budget: { level: "adset", amount: 500, currency: "TWD", bid_strategy: "LOWEST_COST_WITHOUT_CAP" } }, targeting_defaults: { geo: { radius_pins: [{ label: "x", place_key: "105176144862096", lat: 25.03, lng: 121.56, radius_km: 3, callouts: ["信義區"] }] }, demographics: { age_min: 28, age_max: 50 } } };
  const plan = buildPlan({ profile, batch: { batch_id: "b" }, kept: keptAds(d), presets: { presets: [] } });
  assert.ok(plan.problems.some((x) => /no verified Taiwan advertiser identity yet/.test(x)), plan.problems.join(" | "));
  setIdentity(profile, { beneficiary: "2104803986589314", payer: "2104803986589314", adsets: 99, example: "0713 6 Week 中年體態雕塑" });
  const plan2 = buildPlan({ profile, batch: { batch_id: "b" }, kept: keptAds(d), presets: { presets: [] } });
  assert.deepEqual([plan2.problems, plan2.adsets[0].payload.regional_regulated_categories], [[], ["TAIWAN_UNIVERSAL"]]);
  assert.equal(Object.keys(REGULATED).length, 2);
});

test("M18 video ads on Meta (2026-11-12): a kept video is an ad of the plan like any other — its location's ad set, the same copy and form — with the creative the gyms' own video lead ads carry (the video, its poster frame and the lead form in video_data; several texts as text options beside it; a video's own enhancements opted out); creating uploads the video once by content to the ad account, waits until Meta has processed it, then makes the creative and the ad, every id recorded; a re-run uploads nothing and asks nothing; a video Meta is still processing stops the run in words and the next run goes on from its id; an image ad's key is what it was", async () => {
  const { buildPlan, createPlan, freshRecord, publishReadiness, creativeKey, creativeFor, VIDEO_POLL_MS, VIDEO_READY_MS, VIDEO_ENHANCEMENTS } = await import("./meta-publish.mjs");
  const { createHash } = await import("node:crypto");
  const d = mkdtempSync(join(tmpdir(), "meta-video-"));
  try {
    const VF = "102-v01-bishan-presenter-video";
    mkdirSync(join(d, "101-x", "4x5"), { recursive: true }); mkdirSync(join(d, "101-x", "9x16"), { recursive: true }); mkdirSync(join(d, VF, "9x16"), { recursive: true });
    writeFileSync(join(d, "101-x", "4x5", "a.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1])); writeFileSync(join(d, "101-x", "9x16", "s.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 2]));
    const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42"), Buffer.alloc(5000, 7)]);
    writeFileSync(join(d, VF, "9x16", "v01-bishan_9x16_v1.mp4"), MP4); writeFileSync(join(d, VF, "9x16", "v01-bishan_9x16_v1.jpg"), Buffer.from([0xff, 0xd8, 0xff, 9]));
    const W = { location: "BISHAN", audience: "MEN WANTED", offer: "12 Week Total Body Reset" };
    const kept = [
      { folder: "101-c-bishan", file: "101-x/4x5/a.png", location: "BISHAN", words: W, story: "101-x/9x16/s.png" },
      { folder: VF, file: `${VF}/9x16/v01-bishan_9x16_v1.jpg`, location: "BISHAN", words: W, story: `${VF}/9x16/v01-bishan_9x16_v1.mp4`, format: "presenter-video", video: `${VF}/9x16/v01-bishan_9x16_v1.mp4`, seconds: 24.5 },
    ];
    const profile = { display_name: "Sculpt Society", gym_abbr: "SCS", website: "https://sculptsociety.com.sg", locale: { country: "SG", currency: "SGD" },
      meta_assets: { ad_account_id: "act_111", page_id: "77", instagram_user_id: "88", lead_form_id: "4001", singapore_beneficiary_id: "4260400000000001", singapore_payer_id: "4260400000000001" },
      campaign_defaults: { budget: { level: "adset", amount: 50, currency: "SGD" } }, targeting_defaults: { geo: { radius_pins: [{ label: "Sin Ming", place_key: "107327800879305", radius_km: 5, callouts: ["BISHAN"] }] }, demographics: { age_min: 25, age_max: 60 } } };
    const batch = { batch_id: "2026-09-13-men" };

    // ── The plan ──
    const plan = buildPlan({ profile, batch, kept, presets: { presets: [] } });
    assert.deepEqual([plan.ready, plan.counts, plan.adsets[0].ads], [true, { adsets: 1, ads: 2, with_story: 1, videos: 1 }, ["101-c-bishan", VF]]);
    assert.ok(!plan.warnings.some((w) => /Stories version|video/i.test(w)), plan.warnings.join(" | "));
    const va = plan.ads[1], vd = va.creative.object_story_spec.video_data;
    assert.deepEqual([va.name, va.video, va.image, va.story, va.format], ["0913 Bishan | 12 Week Total Body Reset | Video: " + VF, { file: kept[1].video, name: "2026-09-13-men__v01-bishan_9x16_v1.mp4", seconds: 24.5 }, { file: kept[1].file, name: "2026-09-13-men__v01-bishan_9x16_v1.jpg" }, null, "presenter-video"]);
    assert.deepEqual([va.creative.object_story_spec.page_id, va.creative.object_story_spec.instagram_user_id, vd.video_id, vd.image_hash, vd.call_to_action, /^\[PLACEHOLDER primary text\]/.test(vd.message), /^\[PLACEHOLDER headline\]/.test(vd.title), va.creative.asset_feed_spec, va.creative.contextual_multi_ads],
      ["77", "88", "(video id)", "(poster hash)", { type: "SIGN_UP", value: { lead_gen_form_id: "4001", link: "https://sculptsociety.com.sg" } }, true, true, undefined, { enroll_status: "OPT_OUT" }]);
    const feats = va.creative.degrees_of_freedom_spec.creative_features_spec;
    assert.deepEqual([Object.keys(feats).length, ["audio", "video_voiceover", "translate_voiceover", "ig_video_native_subtitle", "video_auto_crop", "text_optimizations"].map((k) => feats[k]?.enroll_status)], [VIDEO_ENHANCEMENTS.length, Array(6).fill("OPT_OUT")]);
    assert.equal(plan.ads[0].creative.degrees_of_freedom_spec.creative_features_spec.audio, undefined, "an image creative's opt-outs are what they were");
    const rd = publishReadiness(plan, { formName: "12 Week Total Body Reset" }).checks.map((c) => `${c.ok}: ${c.text}`).join(" · ");
    assert.match(rd, /true: every image ad has a Stories version · true: 1 video ad: 9:16 already, uploaded to the ad account when you create/);
    // Several kept copies and headlines: Meta's text options beside the video, the area filled, nothing in video_data.
    const many = buildPlan({ profile, batch, kept, presets: { presets: [] }, copies: [{ id: "c1", message: "Men in {AREA}, this is yours. Tap {BUTTON}." }, { id: "c2", message: "Stronger in twelve weeks, {AREA}." }], headlines: [{ id: "h1", headline: "For {AREA} men", description: "Train at Sculpt Society." }, { id: "h2", headline: "12 Week Total Body Reset" }] });
    const mc = many.ads[1].creative;
    assert.deepEqual([mc.asset_feed_spec, mc.object_story_spec.video_data.message, mc.object_story_spec.video_data.title, many.ads[1].copies, many.ads[1].headlines],
      [{ optimization_type: "DEGREES_OF_FREEDOM", bodies: [{ text: "Men in Bishan, this is yours. Tap Sign up." }, { text: "Stronger in twelve weeks, Bishan." }], titles: [{ text: "For Bishan men" }, { text: "12 Week Total Body Reset" }], descriptions: [{ text: "Train at Sculpt Society." }] }, undefined, undefined, ["c1", "c2"], ["h1", "h2"]]);
    // A plan of videos alone is a plan; an image ad's key is what it was before videos (nothing already on Meta is remade).
    assert.deepEqual([buildPlan({ profile, batch, kept: [kept[1]], presets: { presets: [] } }).ready, buildPlan({ profile, batch, kept: [kept[1]], presets: { presets: [] } }).counts], [true, { adsets: 1, ads: 1, with_story: 0, videos: 1 }]);
    { const c = plan.ads[0].creative, h = { square: "a", story: "b" }, afs = c.asset_feed_spec;
      const old = createHash("sha256").update(JSON.stringify({ hashes: h, afs: { b: afs.bodies, t: afs.titles, d: afs.descriptions, l: afs.link_urls, c: afs.call_to_actions, r: afs.asset_customization_rules }, oss: { page_id: "77", instagram_user_id: "88" }, multi: c.contextual_multi_ads })).digest("hex").slice(0, 16);
      assert.equal(creativeKey(c, h), old);
      const plain = creativeFor({ name: "x", page_id: "77", instagram_user_id: null, website: "https://x.sg", form_id: "4001", words: { message: "m", headline: "h", description: "d" }, story: false });
      assert.equal(creativeKey(plain, { square: "a", story: null }), createHash("sha256").update(JSON.stringify({ hashes: { square: "a", story: null }, afs: plain.object_story_spec.link_data, oss: { page_id: "77", instagram_user_id: null }, multi: plain.contextual_multi_ads })).digest("hex").slice(0, 16)); }

    // ── Creating ──
    let n = 0; const seen = []; let states = ["processing", "processing", "ready"];
    Object.assign(answers, {
      "act_111/adimages": (q) => { seen.push(["adimages", q.get("name")]); return { images: { [q.get("name")]: { hash: "h-" + q.get("name").slice(-9, -4) } } }; },
      "act_111/advideos": (q) => { seen.push(["advideos", q.get("name"), Number(q.get("source_bytes")), q.get("source_name"), q.get("source_type"), q.get("appsecret_proof") === createHmac("sha256", SECRET).update(TOKEN).digest("hex")]); return { id: "vid" + ++n }; },
      "vid3": (q) => { const s = states.length > 1 ? states.shift() : states[0]; seen.push(["status", q.get("fields"), s]); return { id: "vid3", status: { video_status: s, processing_phase: { status: s === "ready" ? "complete" : "in_progress" } } }; },
      "act_111/campaigns": () => { seen.push(["campaigns"]); return { id: "c" + ++n }; },
      "act_111/adsets": () => { seen.push(["adsets"]); return { id: "s" + ++n }; },
      "act_111/adcreatives": (q) => { const oss = JSON.parse(q.get("object_story_spec")); seen.push(["adcreatives", oss.video_data ? { video_id: oss.video_data.video_id, image_hash: oss.video_data.image_hash, form: oss.video_data.call_to_action.value.lead_gen_form_id } : "image"]); return { id: "cr" + ++n }; },
      "act_111/ads": (q) => { seen.push(["ads", q.get("status")]); return { id: "ad" + ++n }; },
      "c1": () => ({ id: "c1", status: "PAUSED", effective_status: "PAUSED" }), "s2": () => ({ id: "s2", status: "PAUSED", effective_status: "PAUSED" }),
    });
    const path = join(d, "publish.json"), rec = freshRecord(path, { batch_id: batch.batch_id, account: "act_111" }), waits = [], log = [];
    // The image ad is made first (n: c1, s2, then its creative and ad would take 3 and 4), so the fake names the video by the counter: make the video ad alone first.
    const vplan = buildPlan({ profile, batch, kept: [kept[1], kept[0]], presets: { presets: [] } });
    const r1 = await createPlan(vplan, { client: client(), batchDir: d, record: rec, wait: async (ms) => { waits.push(ms); }, log: (m) => log.push(m) });
    assert.deepEqual(seen.map((c) => c[0]), ["campaigns", "adsets", "advideos", "status", "status", "status", "adimages", "adcreatives", "ads", "adimages", "adimages", "adcreatives", "ads"], "the video is uploaded, waited for, then its poster, creative and ad");
    assert.deepEqual(seen[2], ["advideos", "2026-09-13-men__v01-bishan_9x16_v1.mp4", MP4.length, "2026-09-13-men__v01-bishan_9x16_v1.mp4", "video/mp4", true], "the whole file, as a file, with the token's proof");
    assert.deepEqual([seen[3][1], waits, seen[7][1], seen[8][1]], ["status", [VIDEO_POLL_MS, VIDEO_POLL_MS], { video_id: "vid3", image_hash: "h-16_v1", form: "4001" }, "PAUSED"]);
    const saved = JSON.parse(readFileSync(path, "utf-8")), vkey = Object.keys(saved.videos)[0];
    assert.deepEqual([r1.ads, r1.run.made.videos, r1.run.made.ads, Object.keys(saved.videos).length, saved.videos[vkey].id, saved.videos[vkey].bytes, !!saved.videos[vkey].ready, saved.ads[VF].video_id, saved.ads[VF].hashes.video, saved.ads[VF].facts.video, saved.ads[VF].facts.seconds, saved.ads[VF].facts.format, Object.keys(saved.ads["101-c-bishan"].hashes), !!saved.done],
      [2, 1, 2, 1, "vid3", MP4.length, true, "vid3", vkey, true, 24.5, "presenter-video", ["square", "story"], true]);
    assert.ok(log.some((l) => /video .*: vid3 \(0\.0 MB\) — Meta is processing it/.test(l)) && log.some((l) => /video vid3: ready/.test(l)), log.join("\n"));
    assert.ok(!readFileSync(path, "utf-8").includes(TOKEN));
    // A re-run: nothing uploaded, nothing asked about the video, nothing made.
    seen.length = 0;
    const r2 = await createPlan(vplan, { client: client(), batchDir: d, record: rec, wait: async () => { throw new Error("no wait expected"); }, log: () => {} });
    assert.deepEqual([seen.filter((c) => !["campaigns", "adsets"].includes(c[0])).map((c) => c[0]), r2.run.reused.videos, r2.run.reused.ads, r2.run.made.ads], [[], 1, 2, 0]);

    // ── Meta still processing: the run stops in words, the video's id is kept, and the next run goes on from it ──
    const path2 = join(d, "publish2.json"), rec2 = freshRecord(path2, { batch_id: batch.batch_id, account: "act_111" });
    n = 0; seen.length = 0; states = ["processing"]; let polls = 0;
    await assert.rejects(createPlan(buildPlan({ profile, batch, kept: [kept[1]], presets: { presets: [] } }), { client: client(), batchDir: d, record: rec2, wait: async () => { polls++; }, log: () => {} }), /Meta is still processing the video .*after 6 minutes: nothing is lost — press Continue creating in a few minutes/);
    const s2 = JSON.parse(readFileSync(path2, "utf-8"));
    assert.deepEqual([polls, Math.ceil(VIDEO_READY_MS / VIDEO_POLL_MS), s2.error.step, Object.values(s2.videos)[0].id, Object.values(s2.videos)[0].ready, Object.keys(s2.ads)], [90, 90, "video", "vid3", null, []]);
    seen.length = 0; states = ["ready"];
    const r3 = await createPlan(buildPlan({ profile, batch, kept: [kept[1]], presets: { presets: [] } }), { client: client(), batchDir: d, record: rec2, wait: async () => {}, log: () => {} });
    assert.deepEqual([seen.filter((c) => c[0] === "advideos").length, seen.filter((c) => c[0] === "status").length, r3.ads, JSON.parse(readFileSync(path2, "utf-8")).error], [0, 1, 1, null], "not uploaded a second time");
    // Meta cannot process it: said, with the step.
    const path3 = join(d, "publish3.json"), rec3 = freshRecord(path3, { batch_id: batch.batch_id, account: "act_111" });
    n = 0; states = ["error"];
    await assert.rejects(createPlan(buildPlan({ profile, batch, kept: [kept[1]], presets: { presets: [] } }), { client: client(), batchDir: d, record: rec3, wait: async () => {}, log: () => {} }), /Meta could not process the video/);
    assert.equal(JSON.parse(readFileSync(path3, "utf-8")).error.step, "video");
  } finally {
    for (const k of ["act_111/adimages", "act_111/advideos", "act_111/campaigns", "act_111/adsets", "act_111/adcreatives", "act_111/ads", "c1", "s2", "vid3"]) delete answers[k];
    rmSync(d, { recursive: true, force: true });
  }
});

test("M19 a full ad set (2026-11-18): Meta allows 50 ads in an ad set and counts paused ones, and an ad made again is a new ad beside its old one — so before anything is uploaded the ad set's ads are counted on Meta; over the limit the run stops in words with nothing uploaded; with the owner's tick the old ads being replaced are archived first (paused ones only, noted on the record) and the new ones made; an old ad that is switched on is never archived; an ad set with room, or a count that cannot be read, goes on as before", async () => {
  const { buildPlan, createPlan, freshRecord, remakePreview, ADSET_MAX_ADS } = await import("./meta-publish.mjs");
  const d = mkdtempSync(join(tmpdir(), "meta-room-"));
  try {
    mkdirSync(join(d, "101-x", "4x5"), { recursive: true }); mkdirSync(join(d, "102-y", "4x5"), { recursive: true });
    const A = join(d, "101-x", "4x5", "a.png"), B = join(d, "102-y", "4x5", "b.png");
    writeFileSync(A, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1])); writeFileSync(B, Buffer.from([0x89, 0x50, 0x4e, 0x47, 2]));
    const W = { location: "BISHAN", audience: "MEN WANTED", offer: "12 Week Total Body Reset" };
    const kept = [{ folder: "101-c-bishan", file: "101-x/4x5/a.png", location: "BISHAN", words: W, story: null }, { folder: "102-c-bishan", file: "102-y/4x5/b.png", location: "BISHAN", words: W, story: null }];
    const profile = { display_name: "Sculpt Society", gym_abbr: "SCS", website: "https://sculptsociety.com.sg", locale: { country: "SG", currency: "SGD" },
      meta_assets: { ad_account_id: "act_111", page_id: "77", instagram_user_id: "88", lead_form_id: "4001", singapore_beneficiary_id: "4260400000000001", singapore_payer_id: "4260400000000001" },
      campaign_defaults: { budget: { level: "adset", amount: 50, currency: "SGD" } }, targeting_defaults: { geo: { radius_pins: [{ label: "Sin Ming", place_key: "107327800879305", radius_km: 5, callouts: ["BISHAN"] }] }, demographics: { age_min: 25, age_max: 60 } } };
    const batch = { batch_id: "2026-09-13-men" }, plan = () => buildPlan({ profile, batch, kept, presets: { presets: [] } });
    let n = 0; const seen = []; let held = null;
    const others = (k) => Array.from({ length: k }, (_, i) => ({ id: "x" + i, status: "PAUSED", effective_status: "PAUSED" }));
    Object.assign(answers, {
      "act_111/adimages": (q) => { seen.push(["adimages"]); return { images: { [q.get("name")]: { hash: "h-" + q.get("bytes") } } }; },
      "act_111/campaigns": () => ({ id: "c" + ++n }), "act_111/adsets": () => ({ id: "s" + ++n }),
      "act_111/adcreatives": () => { seen.push(["adcreatives"]); return { id: "cr" + ++n }; },
      "act_111/ads": () => { seen.push(["ads"]); return { id: "ad" + ++n }; },
      "c1": () => ({ id: "c1", status: "PAUSED", effective_status: "PAUSED" }), "s2": () => ({ id: "s2", status: "PAUSED", effective_status: "PAUSED" }),
      "ad4": (q) => { if (q.get("status")) seen.push(["archive", "ad4", q.get("status")]); return { success: true }; },
      "ad6": (q) => { if (q.get("status")) seen.push(["archive", "ad6", q.get("status")]); return { success: true }; },
    });
    const path = join(d, "publish.json"), rec = freshRecord(path, { batch_id: batch.batch_id, account: "act_111" }), from = calls.length, asked = () => calls.slice(from).some((c) => c.path === "s2/ads");
    // The first create: the ad set is made in this run, so nothing is counted.
    const r1 = await createPlan(plan(), { client: client(), batchDir: d, record: rec, log: () => {} });
    assert.deepEqual([r1.ads, rec.ads["101-c-bishan"].id, rec.ads["102-c-bishan"].id, asked()], [2, "ad4", "ad6", false]);
    assert.deepEqual([remakePreview(plan(), rec, d).same, remakePreview(plan(), rec, d).remade, remakePreview(plan(), rec, d).by_adset.BISHAN], [2, [], { have: 2, adds: 0, after: 2, over: false, replaced: 0, short: 0, taken_out: 0, removed: 0, short_after: 0 }]);
    // Nothing to add: a re-run asks Meta nothing about the room.
    await createPlan(plan(), { client: client(), batchDir: d, record: rec, log: () => {} });
    assert.equal(asked(), false);

    // One image changes: that ad is made again, a new ad beside the old. From the files alone the ad set has room…
    writeFileSync(A, Buffer.from([0x89, 0x50, 0x4e, 0x47, 9]));
    const p1 = remakePreview(plan(), rec, d);
    assert.deepEqual([p1.same, p1.remade, p1.by_adset.BISHAN, p1.archive], [1, [{ folder: "101-c-bishan", adset: "BISHAN", old_id: "ad4", why: "its image changed" }], { have: 2, adds: 1, after: 3, over: false, replaced: 0, short: 0, taken_out: 0, removed: 0, short_after: 0 }, 0]);
    // …but Meta holds 50 there (others made by hand): the run stops before anything is uploaded, and says what to do.
    answers["s2/ads"] = () => ({ data: held });
    held = [{ id: "ad4", status: "PAUSED", effective_status: "PAUSED" }, { id: "ad6", status: "PAUSED", effective_status: "PAUSED" }, ...others(48), { id: "gone", status: "ARCHIVED", effective_status: "ARCHIVED" }];
    seen.length = 0;
    await assert.rejects(createPlan(plan(), { client: client(), batchDir: d, record: rec, log: () => {} }), /the ad set BISHAN holds 50 ads on Meta and this run adds 1 \(1 to replace an older version\): Meta allows 50 in an ad set, paused ones included\. Nothing was uploaded\. Press Continue creating and tick "Archive the old ads these replace" \(1 old ad; an archived ad can never be turned on again\), or archive 1 ad of this ad set in Ads Manager yourself\./);
    let saved = JSON.parse(readFileSync(path, "utf-8"));
    assert.deepEqual([seen, saved.error.step, saved.error.what, saved.adsets.BISHAN.on_meta.ads, saved.ads["101-c-bishan"].id, saved.superseded.length], [[], "room", "BISHAN", 50, "ad4", 0], "an archived ad on Meta is not counted");
    // The record now knows Meta's count, so the screen can offer the tick.
    const p2 = remakePreview(plan(), rec, d);
    assert.deepEqual([p2.by_adset.BISHAN, p2.archive, p2.short], [{ have: 50, adds: 1, after: 51, over: true, replaced: 1, short: 0, taken_out: 0, removed: 0, short_after: 0 }, 1, 0]);
    // An old ad that is switched on is never archived: refused, with the tick or without.
    held[0].status = "ACTIVE";
    await assert.rejects(createPlan(plan(), { client: client(), batchDir: d, record: rec, archiveReplaced: true, log: () => {} }), /None of the new ads replaces an old one that could be archived: archive 1 ad of this ad set in Ads Manager, or exclude some ads on Pick Ads\. Nothing was uploaded\./);
    assert.deepEqual(seen, []);
    // With the owner's tick: the old ad is archived, then the image, the creative and the ad are made.
    held[0].status = "PAUSED"; seen.length = 0; const log = [];
    const r3 = await createPlan(plan(), { client: client(), batchDir: d, record: rec, archiveReplaced: true, log: (m) => log.push(m) });
    saved = JSON.parse(readFileSync(path, "utf-8"));
    assert.deepEqual([seen, r3.ads, r3.run.archived, r3.run.made.ads, saved.error, !!saved.done], [[["archive", "ad4", "ARCHIVED"], ["adimages"], ["adcreatives"], ["ads"]], 2, 1, 1, null, true]);
    const old = saved.superseded.find((s) => s.id === "ad4");
    assert.deepEqual([saved.ads["101-c-bishan"].id !== "ad4", saved.ads["101-c-bishan"].archived, old.archived, /archived to make room: the ad set held 50 of Meta's 50 ads/.test(old.archived_why), saved.ads["102-c-bishan"].id], [true, undefined, new Date().toISOString().slice(0, 10), true, "ad6"]);
    assert.ok(log.some((l) => /ad 101-c-bishan: the old ad ad4 archived to make room \(the ad set held 50 of 50\)/.test(l)), log.join("\n"));
    // An archived old ad no longer counts on the record's side.
    assert.deepEqual(remakePreview(plan(), rec, d).same, 2);

    // An ad set with room: the tick archives nothing (only "if it is still full").
    writeFileSync(B, Buffer.from([0x89, 0x50, 0x4e, 0x47, 8]));
    held = [{ id: saved.ads["101-c-bishan"].id, status: "PAUSED", effective_status: "PAUSED" }, { id: "ad6", status: "PAUSED", effective_status: "PAUSED" }, ...others(40)];
    seen.length = 0;
    const r4 = await createPlan(plan(), { client: client(), batchDir: d, record: rec, archiveReplaced: true, log: () => {} });
    saved = JSON.parse(readFileSync(path, "utf-8"));
    assert.deepEqual([seen.map((c) => c[0]), r4.run.archived, saved.superseded.find((s) => s.id === "ad6").archived, saved.adsets.BISHAN.on_meta.ads], [["adimages", "adcreatives", "ads"], undefined, undefined, 42]);
    // Too many even with the old ones archived: said with the number, nothing uploaded.
    writeFileSync(A, Buffer.from([0x89, 0x50, 0x4e, 0x47, 7]));
    held = [{ id: saved.ads["101-c-bishan"].id, status: "PAUSED", effective_status: "PAUSED" }, ...others(49)];
    const kept3 = [...kept, { folder: "103-c-bishan", file: "102-y/4x5/b.png", location: "BISHAN", words: W, story: null }];
    seen.length = 0;
    await assert.rejects(createPlan(buildPlan({ profile, batch, kept: kept3, presets: { presets: [] } }), { client: client(), batchDir: d, record: rec, archiveReplaced: true, log: () => {} }), /holds 50 ads on Meta and this run adds 2 \(1 new, 1 to replace an older version\).*Archiving the 1 old ad being replaced would still leave it 1 over: archive 1 ad of this ad set in Ads Manager, or exclude some ads on Pick Ads\. Nothing was uploaded\./);
    assert.deepEqual(seen, []);
    // A count that cannot be read: the record's own count stands, and the run goes on.
    delete answers["s2/ads"]; delete rec.adsets.BISHAN.on_meta; seen.length = 0;
    const r5 = await createPlan(plan(), { client: client(), batchDir: d, record: rec, log: () => {} });
    assert.deepEqual([seen.map((c) => c[0]), r5.run.made.ads], [["adimages", "adcreatives", "ads"], 1]);
    assert.equal(ADSET_MAX_ADS, 50);
  } finally {
    for (const k of ["act_111/adimages", "act_111/campaigns", "act_111/adsets", "act_111/adcreatives", "act_111/ads", "c1", "s2", "s2/ads", "ad4", "ad6"]) delete answers[k];
    rmSync(d, { recursive: true, force: true });
  }
});

test("M20 another lead form on ads already on Meta, in place (2026-11-27, Aether: 49 running ads on a form whose WhatsApp button opened the wrong number): the ads that differ from the plan by their form alone are named with the form they have; each gets a new creative — the same words, pictures and identity with the new form — and keeps its id, with no status sent and nothing new made; one ad first, then the rest; the record follows, so a create afterwards remakes nothing; an ad that differs in another way is left alone; a refusal stops with what was done kept", async () => {
  const { buildPlan, createPlan, freshRecord, remakePreview, formSwapPreview, swapForm } = await import("./meta-publish.mjs");
  const d = mkdtempSync(join(tmpdir(), "meta-swap-"));
  try {
    const W = { location: "BOAT QUAY", audience: null, offer: "6 Week Full Body Transformation" }, files = ["a", "b", "c"].map((x, i) => { const f = join(d, `10${i + 1}-${x}`, "4x5"); mkdirSync(f, { recursive: true }); writeFileSync(join(f, `${x}.png`), Buffer.from([0x89, 0x50, 0x4e, 0x47, i])); return `10${i + 1}-${x}/4x5/${x}.png`; });
    const kept = files.map((file, i) => ({ folder: `10${i + 1}-c-boat-quay`, file, location: "BOAT QUAY", words: W, story: null }));
    const profile = { display_name: "Aether Athletics", gym_abbr: "AET", website: "https://example.sg", locale: { country: "SG", currency: "SGD" },
      meta_assets: { ad_account_id: "act_222", page_id: "77", instagram_user_id: "88", lead_form_id: "5001", singapore_beneficiary_id: "4260400000000001", singapore_payer_id: "4260400000000001" },
      campaign_defaults: { budget: { level: "adset", amount: 50, currency: "SGD" } }, targeting_defaults: { geo: { radius_pins: [{ label: "Boat Quay", lat: 1.287, lng: 103.849, radius_km: 3, callouts: ["BOAT QUAY"] }] }, demographics: { age_min: 25, age_max: 60 } } };
    const batch = { batch_id: "2026-11-22-merged" }, // (Two kept copies and no Stories version: each ad's creative lists one image under both placements — the shape whose create stopped on a missing second image until the same day.)
      copies = [{ id: "c1", message: "Six weeks, {AREA}. Tap {BUTTON}." }, { id: "c2", message: "Stronger in six weeks, {AREA}." }],
      plan = (form, kept2 = copies) => buildPlan({ profile, batch, kept, presets: { presets: [] }, copies: kept2, settings: { destination: { lead_form_id: form } } });
    let n = 0; const posted = [], edits = [];
    Object.assign(answers, {
      "act_222/adimages": (q) => ({ images: { [q.get("name")]: { hash: "h-" + q.get("bytes") } } }),
      "act_222/campaigns": () => ({ id: "c" + ++n }), "act_222/adsets": () => ({ id: "s" + ++n }),
      "act_222/adcreatives": (q) => { posted.push(String(q.get("object_story_spec") || "") + String(q.get("asset_feed_spec") || "")); return { id: "cr" + ++n }; },
      "act_222/ads": () => ({ id: "ad" + ++n }),
      "c1": () => ({ id: "c1", status: "ACTIVE", effective_status: "ACTIVE" }), "s2": () => ({ id: "s2", status: "ACTIVE", effective_status: "ACTIVE" }),
    });
    const path = join(d, "publish.json"), rec = freshRecord(path, { batch_id: batch.batch_id, account: "act_222" });
    await createPlan(plan("5001"), { client: client(), batchDir: d, record: rec, log: () => {} });
    assert.equal(plan("5001").ads[0].creative.asset_feed_spec.images.length, 1, "one image under both placements");
    const ids = Object.fromEntries(Object.entries(rec.ads).map(([f, a]) => [f, a.id])), before = structuredClone(rec.ads);
    for (const id of Object.values(ids)) answers[id] = (q) => { edits.push([id, q.get("creative"), q.get("status")]); return { success: true }; };
    // Nothing to do while the campaign's form is the ads' own.
    assert.deepEqual([formSwapPreview(plan("5001"), rec).swap.length, formSwapPreview(plan("5001"), rec).same.length], [0, 3]);
    await assert.rejects(swapForm(plan("5001"), { client: client(), batchDir: d, record: rec, log: () => {} }), /every ad on Facebook already uses this campaign's form/);
    // The campaign's form is changed: every ad differs by its form alone. The one to try first has no lead and the least spend.
    const pre = formSwapPreview(plan("9002"), rec, { stats: { [ids["101-c-boat-quay"]]: { leads: 3, spend: 40 }, [ids["102-c-boat-quay"]]: { leads: 0, spend: 9 }, [ids["103-c-boat-quay"]]: { leads: 0, spend: 2 } } });
    assert.deepEqual([pre.to, pre.from, pre.swap.map((x) => [x.folder, x.ad_id, x.from, x.leads]), pre.same, pre.other, pre.first], ["9002", ["5001"], [["101-c-boat-quay", ids["101-c-boat-quay"], "5001", 3], ["102-c-boat-quay", ids["102-c-boat-quay"], "5001", 0], ["103-c-boat-quay", ids["103-c-boat-quay"], "5001", 0]], [], [], "103-c-boat-quay"]);
    assert.equal(formSwapPreview(plan("9002"), rec).first, "103-c-boat-quay", "with no numbers on file: the last of them");
    assert.equal(remakePreview(plan("9002"), rec, d).remade.length, 3, "(a create would have made all three again as new ads)");
    // One ad first.
    const made = posted.length, r1 = await swapForm(plan("9002"), { client: client(), batchDir: d, record: rec, only: ["103-c-boat-quay"], log: () => {} });
    assert.deepEqual([r1.swapped, r1.left, posted.length - made, edits.length], [1, 2, 1, 1]);
    assert.ok(posted.at(-1).includes('"lead_gen_form_id":"9002"') && !posted.at(-1).includes("5001"), "the new creative names the new form");
    const a3 = rec.ads["103-c-boat-quay"], was3 = before["103-c-boat-quay"];
    assert.deepEqual([a3.id, a3.creative_id !== was3.creative_id, edits[0][0], JSON.parse(edits[0][1]).creative_id, edits[0][2]], [was3.id, true, was3.id, a3.creative_id, null], "the ad keeps its id and is given the new creative; no status is sent");
    assert.deepEqual([a3.facts.form_id, a3.swaps.length, a3.swaps[0].from_form, a3.swaps[0].to_form, a3.swaps[0].from_creative, a3.hashes], ["9002", 1, "5001", "9002", was3.creative_id, was3.hashes]);
    assert.deepEqual([rec.ads["101-c-boat-quay"].creative_id, Object.keys(rec.ads).length, rec.superseded.length], [before["101-c-boat-quay"].creative_id, 3, 0], "the others are as they were; nothing set aside");
    assert.deepEqual(JSON.parse(readFileSync(path, "utf-8")).form_swaps.map((x) => [x.to, x.from, x.of, x.swapped, !!x.finished]), [["9002", ["5001"], 1, 1, true]]);
    await assert.rejects(swapForm(plan("9002"), { client: client(), batchDir: d, record: rec, only: ["103-c-boat-quay"], log: () => {} }), /not an ad whose form alone differs/);
    // An ad whose words changed as well is not this run's: it is named, and left alone.
    const mixed = formSwapPreview(plan("9002", [{ id: "c9", message: "Other words beside the ad, {AREA}." }, copies[1]]), rec);
    assert.deepEqual([mixed.swap.length, mixed.other.length, mixed.same.length], [0, 3, 0]);
    // A refusal from Meta on the second ad: the first of this run is kept, the record says where it stopped.
    const hookWas = errorHook; errorHook = (p) => (p === ids["102-c-boat-quay"] ? { status: 400, error: { message: "The ad cannot be edited right now", code: 100, type: "OAuthException" } } : null);
    const stopped = await swapForm(plan("9002"), { client: client(), batchDir: d, record: rec, log: () => {} }).then(() => null, (e) => e);
    errorHook = hookWas;
    assert.ok(stopped, "the run stops"); assert.deepEqual([rec.ads["101-c-boat-quay"].facts.form_id, rec.ads["102-c-boat-quay"].facts.form_id, rec.form_swaps.at(-1).swapped, rec.form_swaps.at(-1).error.step, rec.form_swaps.at(-1).error.what, (rec.orphan_creatives || []).length], ["9002", "5001", 1, "ad", "102-c-boat-quay", 1]);
    // The rest, and afterwards a create finds every ad as the plan has it.
    const r3 = await swapForm(plan("9002"), { client: client(), batchDir: d, record: rec, log: () => {} });
    assert.deepEqual([r3.swapped, r3.left, formSwapPreview(plan("9002"), rec).same.length, remakePreview(plan("9002"), rec, d).same, remakePreview(plan("9002"), rec, d).remade.length], [1, 0, 3, 3, 0]);
    const ads = posted.length, r4 = await createPlan(plan("9002"), { client: client(), batchDir: d, record: rec, log: () => {} });
    assert.deepEqual([r4.run.made.ads, r4.run.made.creatives, r4.run.superseded, r4.run.reused.ads, posted.length - ads, Object.values(rec.ads).map((a) => a.id)], [0, 0, 0, 3, 0, Object.values(ids)]);
    assert.ok(edits.every((e) => e[2] === null), "no status was ever sent to an ad");
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("M21 the ads the owner took out of a full ad set (2026-11-28, more ads for a merged batch whose ad set held 49 of 50): an ad made earlier and since excluded on Pick Ads still sits in the ad set and counts; the room says how many were taken out; without the owner's second tick the run stops in words with nothing uploaded; with it the taken-out ads that are PAUSED are archived first, each noted on the record, and the new ads made — one still switched on is never archived, and when too few are paused the run stops and says so; an ad set with room archives nothing", async () => {
  const { buildPlan, createPlan, freshRecord, remakePreview } = await import("./meta-publish.mjs");
  const d = mkdtempSync(join(tmpdir(), "meta-out-"));
  try {
    const W = { location: "BISHAN", audience: "MEN WANTED", offer: "12 Week Total Body Reset" };
    const ad = (no, byte) => { mkdirSync(join(d, `${no}-x`, "4x5"), { recursive: true }); writeFileSync(join(d, `${no}-x`, "4x5", "a.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, byte])); return { folder: `${no}-c-bishan`, file: `${no}-x/4x5/a.png`, location: "BISHAN", words: W, story: null }; };
    const K = Object.fromEntries([101, 102, 103, 104, 105, 106].map((no, i) => [no, ad(no, 20 + i)]));
    const profile = { display_name: "Sculpt Society", gym_abbr: "SCS", website: "https://sculptsociety.com.sg", locale: { country: "SG", currency: "SGD" },
      meta_assets: { ad_account_id: "act_111", page_id: "77", instagram_user_id: "88", lead_form_id: "4001", singapore_beneficiary_id: "4260400000000001", singapore_payer_id: "4260400000000001" },
      campaign_defaults: { budget: { level: "adset", amount: 50, currency: "SGD" } }, targeting_defaults: { geo: { radius_pins: [{ label: "Sin Ming", place_key: "107327800879305", radius_km: 5, callouts: ["BISHAN"] }] }, demographics: { age_min: 25, age_max: 60 } } };
    const batch = { batch_id: "2026-11-22-merged" }, plan = (...nos) => buildPlan({ profile, batch, kept: nos.map((n) => K[n]), presets: { presets: [] } });
    let n = 0; const seen = []; let held = null;
    const others = (k) => Array.from({ length: k }, (_, i) => ({ id: "x" + i, status: "ACTIVE", effective_status: "ACTIVE" }));
    const archive = (id) => (q) => { if (q.get("status")) seen.push(["archive", id, q.get("status")]); return { success: true }; };
    Object.assign(answers, {
      "act_111/adimages": (q) => { seen.push(["adimages"]); return { images: { [q.get("name")]: { hash: "h-" + q.get("bytes") } } }; },
      "act_111/campaigns": () => ({ id: "c" + ++n }), "act_111/adsets": () => ({ id: "s" + ++n }),
      "act_111/adcreatives": () => { seen.push(["adcreatives"]); return { id: "cr" + ++n }; },
      "act_111/ads": () => { seen.push(["ads"]); return { id: "ad" + ++n }; },
      "c1": () => ({ id: "c1", status: "ACTIVE", effective_status: "ACTIVE" }), "s2": () => ({ id: "s2", status: "ACTIVE", effective_status: "ACTIVE" }),
      "ad4": archive("ad4"), "ad6": archive("ad6"), "ad8": archive("ad8"),
      "s2/ads": () => ({ data: held }),
    });
    const path = join(d, "publish.json"), rec = freshRecord(path, { batch_id: batch.batch_id, account: "act_111" });
    // Three ads are made; the owner switches them on in Ads Manager.
    await createPlan(plan(101, 102, 103), { client: client(), batchDir: d, record: rec, log: () => {} });
    assert.deepEqual([rec.ads["101-c-bishan"].id, rec.ads["102-c-bishan"].id, rec.ads["103-c-bishan"].id], ["ad4", "ad6", "ad8"]);
    // Two are taken out on Pick Ads and two new ones added. They are named, and from the files alone there is room…
    const next = () => plan(103, 104, 105), p1 = remakePreview(next(), rec, d);
    assert.deepEqual([p1.removed, p1.fresh.length, p1.same, p1.by_adset.BISHAN, p1.archive_removed], [[{ folder: "101-c-bishan", adset: "BISHAN", ad_id: "ad4" }, { folder: "102-c-bishan", adset: "BISHAN", ad_id: "ad6" }], 2, 1, { have: 3, adds: 2, after: 5, over: false, replaced: 0, short: 0, taken_out: 2, removed: 0, short_after: 0 }, 0]);
    // …but Meta holds 50 there. Both taken-out ads are paused; without the tick nothing is uploaded and the run says which tick.
    const on = (id, status) => ({ id, status, effective_status: status });
    held = [on("ad4", "PAUSED"), on("ad6", "PAUSED"), on("ad8", "ACTIVE"), ...others(47)]; seen.length = 0;
    await assert.rejects(createPlan(next(), { client: client(), batchDir: d, record: rec, log: () => {} }), /the ad set BISHAN holds 50 ads on Meta and this run adds 2 \(2 new\): Meta allows 50 in an ad set, paused ones included\. Nothing was uploaded\. Press Continue creating and tick "Archive the ads you took out" \(2 paused ads\); an archived ad can never be turned on again\./);
    let saved = JSON.parse(readFileSync(path, "utf-8"));
    assert.deepEqual([seen, saved.error.step, saved.adsets.BISHAN.on_meta.ads], [[], "room", 50]);
    const p2 = remakePreview(next(), rec, d);
    assert.deepEqual([p2.by_adset.BISHAN, p2.archive, p2.archive_removed, p2.short, p2.short_after], [{ have: 50, adds: 2, after: 52, over: true, replaced: 0, short: 2, taken_out: 2, removed: 2, short_after: 0 }, 0, 2, 2, 0]);
    // The other tick (the old ads these replace) is not this one.
    await assert.rejects(createPlan(next(), { client: client(), batchDir: d, record: rec, archiveReplaced: true, log: () => {} }), /tick "Archive the ads you took out" \(2 paused ads\)/);
    // One of them is still switched on: it is never archived, so even with the tick the run stops and says so.
    held[1] = on("ad6", "ACTIVE"); seen.length = 0;
    await assert.rejects(createPlan(next(), { client: client(), batchDir: d, record: rec, archiveRemoved: true, log: () => {} }), /2 ads you took out on Pick Ads are still in it, 1 of them switched on: archiving the 1 ad that is paused would still leave it 1 over\. Pause the ones still on \(Review Data → Pause on Meta, or Ads Manager\), or exclude some of the new ads on Pick Ads\. Nothing was uploaded\./);
    assert.deepEqual([seen, JSON.parse(readFileSync(path, "utf-8")).ads["101-c-bishan"].archived], [[], undefined]);
    // Both paused, and the tick: the two are archived, then the new ads are made. The ad that stays is not touched.
    held[1] = on("ad6", "PAUSED"); seen.length = 0; const log = [];
    const r = await createPlan(next(), { client: client(), batchDir: d, record: rec, archiveRemoved: true, log: (m) => log.push(m) });
    saved = JSON.parse(readFileSync(path, "utf-8"));
    assert.deepEqual([seen, r.run.archived, r.run.archived_removed, r.run.made.ads, saved.error, !!saved.done], [[["archive", "ad4", "ARCHIVED"], ["archive", "ad6", "ARCHIVED"], ["adimages"], ["adcreatives"], ["ads"], ["adimages"], ["adcreatives"], ["ads"]], 2, 2, 2, null, true]);
    assert.deepEqual([saved.ads["101-c-bishan"].archived, saved.ads["102-c-bishan"].archived, /you took this ad out on Pick Ads, it was paused, and the ad set held 50 of Meta's 50 ads/.test(saved.ads["101-c-bishan"].archived_why), saved.ads["103-c-bishan"].id, saved.ads["103-c-bishan"].archived], [new Date().toISOString().slice(0, 10), new Date().toISOString().slice(0, 10), true, "ad8", undefined]);
    assert.ok(log.some((l) => /ad 101-c-bishan: ad4 archived to make room \(you took it out, and it was paused\)/.test(l)), log.join("\n"));
    // An archived ad is no longer one taken out, and no longer counts.
    const p3 = remakePreview(next(), rec, d);
    assert.deepEqual([p3.removed, p3.same, p3.fresh.length], [[], 3, 0]);
    // Kept again later, an archived ad is made again as a new ad (it can never be turned on).
    assert.deepEqual(remakePreview(plan(101, 103, 104, 105), rec, d).remade.map((x) => x.folder), ["101-c-bishan"]);
    // An ad set with room: the tick archives nothing.
    held = [on("ad8", "PAUSED"), on(saved.ads["104-c-bishan"].id, "PAUSED"), on(saved.ads["105-c-bishan"].id, "PAUSED"), ...others(10)]; seen.length = 0;
    const r2 = await createPlan(plan(104, 105, 106), { client: client(), batchDir: d, record: rec, archiveRemoved: true, log: () => {} });
    saved = JSON.parse(readFileSync(path, "utf-8"));
    assert.deepEqual([seen.map((c) => c[0]), r2.run.archived, saved.ads["103-c-bishan"].archived, saved.ads["103-c-bishan"].id], [["adimages", "adcreatives", "ads"], undefined, undefined, "ad8"]);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("M22 one ad first, the owner's two checks, and what he fixed by hand (2026-12-01): a campaign of several ads with nothing on Meta starts with one; the first ad made is the one to check and his tick is for that ad; the WhatsApp tick is kept with the ads' signature, so an ad made or given another creative asks again; a creative and a form he put on the first ad in Ads Manager are taken onto the record so the next create leaves that ad alone; the form check says what a form made through the API opens", async () => {
  const { uploadChecks, firstAdOf, adsSignature, adoptHandFix, creativeKey, publishReadiness } = await import("./meta-publish.mjs");
  const plan = { counts: { ads: 3 }, ads: [{ folder: "101-a" }, { folder: "102-b" }, { folder: "103-c" }] };
  assert.deepEqual([uploadChecks(plan, null, {}).one_first, uploadChecks({ counts: { ads: 1 }, ads: [{ folder: "101-a" }] }, null, {}).one_first, firstAdOf(null), firstAdOf({ ads: {} })], [true, false, null, null]);
  const rec = { ads: { "102-b": { id: "22", creative_id: "c22", adset: "X", at: "2026-12-01T09:00:00Z", hashes: { square: "h2", story: null }, facts: { form_id: "500" } }, "101-a": { id: "11", creative_id: "c11", adset: "X", at: "2026-12-01T08:00:00Z", hashes: { square: "h1", story: null }, facts: { form_id: "500" } }, "100-old": { id: "9", creative_id: "c9", at: "2026-11-01T08:00:00Z", archived: "2026-11-20" } }, done: null };
  assert.deepEqual(firstAdOf(rec), { folder: "101-a", ad_id: "11", creative_id: "c11", adset: "X" }, "the earliest ad that is not archived");
  let u = uploadChecks(plan, rec, {}, { whatsapp: "+6580001234" });
  assert.deepEqual([u.one_first, u.first.checked, u.made, u.left, u.complete, u.whatsapp.needed, u.whatsapp.done, u.whatsapp.stale, u.whatsapp.ads], [false, false, 2, 1, false, true, false, false, 2]);
  assert.deepEqual([uploadChecks(plan, rec, { checked: { first_ad: "22" } }).first.checked, uploadChecks(plan, rec, { checked: { first_ad: "11" } }).first.checked], [false, true], "the tick is for that ad");
  const sig = adsSignature(rec);
  assert.equal(uploadChecks(plan, rec, { checked: { whatsapp: sig } }, { whatsapp: "+6580001234" }).whatsapp.done, true);
  assert.deepEqual([uploadChecks(plan, rec, { checked: { whatsapp: sig } }, {}).whatsapp.needed, uploadChecks(plan, rec, { checked: { whatsapp: sig } }, { formWhatsapp: true }).whatsapp.done], [false, true], "only where the gym's forms end on WhatsApp");
  rec.ads["103-c"] = { id: "33", creative_id: "c33", at: "2026-12-01T10:00:00Z" };
  u = uploadChecks(plan, rec, { checked: { whatsapp: sig } }, { whatsapp: "+6580001234" });
  assert.deepEqual([u.whatsapp.done, u.whatsapp.stale, u.left], [false, true, 0], "an ad added since the tick");
  const sig2 = adsSignature(rec); rec.ads["103-c"].creative_id = "c34";
  assert.notEqual(adsSignature(rec), sig2, "an ad given another creative");
  // What he fixed by hand on the first ad.
  const planAd = { creative: { object_story_spec: { page_id: "1" }, asset_feed_spec: { bodies: [{ text: "a" }], titles: [{ text: "t" }], descriptions: [], call_to_actions: [{ value: { lead_gen_form_id: "777" } }] } } };
  assert.deepEqual(adoptHandFix(rec, "101-a", { creative_id: "c11", form_id: "500" }, planAd), { changed: false, form: "500" }, "as the app made it");
  let a = adoptHandFix(rec, "101-a", { creative_id: "hand1", form_id: "500" }, planAd);
  assert.deepEqual([a.changed, a.creative, a.form_changed, rec.ads["101-a"].creative_id, rec.ads["101-a"].by_hand.creative_was, rec.ads["101-a"].key], [true, true, false, "hand1", "c11", undefined], "a creative of his own, the same form: the key is left");
  a = adoptHandFix(rec, "101-a", { creative_id: "hand2", form_id: "777" }, planAd);
  assert.deepEqual([a.form_changed, a.form_was, rec.ads["101-a"].creative_id, rec.ads["101-a"].facts.form_id, rec.ads["101-a"].key], [true, "500", "hand2", "777", creativeKey(planAd.creative, { square: "h1", story: null })], "another form: the record reads as the plan made with that form");
  assert.deepEqual(adoptHandFix(rec, "nope", { creative_id: "x" }, planAd), { changed: false });
  // The form check: a form made through the API opens the Page's primary number.
  const lines = (w) => publishReadiness({ ready: true, problems: [], lead_form_id: "9", offer: "Six Week Reset", adsets: [], ads: [], copy: {} }, { formName: "Six Week Reset", formWhatsapp: w }).checks.filter((x) => /WhatsApp/.test(x.text));
  assert.deepEqual(lines({ whatsapp: true, made_here: true, sent: "+6580001234", checked: null }).map((x) => [x.ok, /a form made through the API opens the Page's PRIMARY WhatsApp number whatever number is sent with it \(\+6580001234 was sent\)/.test(x.text), /make the form in Ads Manager/.test(x.text)]), [[false, true, true]]);
  assert.deepEqual([lines({ whatsapp: true, made_here: true, sent: null, checked: { number: "+6580001234" } }).map((x) => x.ok), lines({ whatsapp: true, made_here: false })], [[true], []]);
});
