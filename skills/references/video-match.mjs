/**
 * video-match.mjs — is this the same footage? (2026-12-18, the owner: "have we used any of these videos before in previous
 * ad sets/ads for this gym?"). Free, on this Mac: no model, no image call.
 *
 * A video's fingerprint is one small picture-hash every half second (`fingerprint`): the middle of the frame (the top and
 * the foot are where a title, an area tag or captions get added), shrunk to 9 × 8 grey and hashed by which neighbour is
 * brighter (a "difference hash", 64 bits). A frame with almost no detail (black, a plain wall) gets no hash: it would match
 * anything. Two videos are the same footage when a run of consecutive frames of one matches consecutive frames of the
 * other (`sameFootage`): a cut, a re-encode, another size, an end card or a tag added still match; two clips of the same
 * room filmed apart do not, since a run must follow the same movement frame after frame. A still picture (an ad's poster
 * frame from Meta) matches a video when it is close to one of the video's frames (`stillIn`, a stricter distance).
 */

import { execFileSync } from "child_process";
import { existsSync, statSync, readFileSync, writeFileSync, mkdirSync, renameSync } from "fs";
import { dirname } from "path";

export const FP = { fps: 2, near: 10, still: 7, run: 5, gap: 2, drift: 2, flat: 6 };   // frames a second · a frame's match · a still's match · links in a chain (2.5 s) · frames skipped between links · pace · too little detail
const W = 9, H = 8;

/** The hash of one 9 × 8 grey picture (72 bytes), or null when it has too little detail to tell apart. */
export function dhash(px, at = 0) {
  let sum = 0, sq = 0;
  for (let i = 0; i < W * H; i++) { const v = px[at + i]; sum += v; sq += v * v; }
  const mean = sum / (W * H);
  if (Math.sqrt(Math.max(0, sq / (W * H) - mean * mean)) < FP.flat) return null;
  let hi = 0, lo = 0, bit = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W - 1; x++, bit++) {
    if (px[at + y * W + x] > px[at + y * W + x + 1]) { if (bit < 32) hi |= 1 << bit; else lo |= 1 << (bit - 32); }
  }
  return ((hi >>> 0).toString(16).padStart(8, "0")) + ((lo >>> 0).toString(16).padStart(8, "0"));
}
const pop = (n) => { n -= (n >>> 1) & 0x55555555; n = (n & 0x33333333) + ((n >>> 2) & 0x33333333); return (((n + (n >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24; };
/** How many of the 64 bits differ. */
export function distance(a, b) { return pop(parseInt(a.slice(0, 8), 16) ^ parseInt(b.slice(0, 8), 16)) + pop(parseInt(a.slice(8), 16) ^ parseInt(b.slice(8), 16)); }

const MIDDLE = "crop=iw*0.84:ih*0.56:iw*0.08:ih*0.22";
/** One hash every half second of a video (null where a frame has too little detail). */
export function fingerprint(file, { fps = FP.fps } = {}) {
  const raw = execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", file, "-an", "-vf", `fps=${fps},${MIDDLE},scale=${W}:${H}:flags=area,format=gray`, "-f", "rawvideo", "pipe:1"], { maxBuffer: 256 * 1024 * 1024 });
  const out = [];
  for (let at = 0; at + W * H <= raw.length; at += W * H) out.push(dhash(raw, at));
  return out;
}
/** The hash of a still picture, the same way (its middle, 9 × 8 grey). */
export function stillHash(file) {
  const raw = execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", file, "-vf", `${MIDDLE},scale=${W}:${H}:flags=area,format=gray`, "-frames:v", "1", "-f", "rawvideo", "pipe:1"]);
  return raw.length >= W * H ? dhash(raw, 0) : null;
}

/**
 * Do two fingerprints share footage? A chain is matched frames of `a` in order whose frames in `b` are in the same order and
 * keep pace with them (each step in `b` within FP.drift frames of the step in `a`), with at most FP.gap frames of `a` between
 * two links (a fast cut or a blur breaks a frame or two, not the footage). A chain of at least FP.run links is shared footage.
 * { same, seconds (the matched frames' length in a), runs[{ at, from, frames }] }.
 */
export function sameFootage(a, b, { near = FP.near, run = FP.run, fps = FP.fps, gap = FP.gap, drift = FP.drift } = {}) {
  if (!a?.length || !b?.length) return { same: false, seconds: 0, runs: [] };
  const nodes = [];                                       // every frame pair that matches: { i, j, len, prev }
  const byI = a.map(() => []);
  for (let i = 0; i < a.length; i++) {
    if (!a[i]) continue;
    for (let j = 0; j < b.length; j++) if (b[j] && distance(a[i], b[j]) <= near) {
      let best = null;
      for (let k = Math.max(0, i - gap - 1); k < i; k++) for (const n of byI[k]) { const di = i - k, dj = j - n.j; if (dj > 0 && Math.abs(dj - di) <= drift && (!best || n.len > best.len)) best = n; }
      const node = { i, j, len: best ? best.len + 1 : 1, start: best ? best.start : i, from: best ? best.from : j };
      byI[i].push(node); nodes.push(node);
    }
  }
  // The longest chains first; a chain that overlaps a kept one (in a) is the same stretch counted twice.
  const ends = nodes.filter((n) => n.len >= run).sort((x, y) => y.len - x.len), kept = [];
  for (const n of ends) if (!kept.some((k) => n.start <= k.i && k.start <= n.i)) kept.push(n);
  const runs = kept.map((n) => ({ at: n.start / fps, from: n.from / fps, frames: n.len })).sort((x, y) => x.at - y.at);
  const seconds = Math.round((runs.reduce((t, r) => t + r.frames, 0) / fps) * 10) / 10;
  return { same: runs.length > 0, seconds, runs };
}

/** Is a still picture one of the video's frames? { same, at (seconds), distance }. */
export function stillIn(still, frames, { near = FP.still, fps = FP.fps } = {}) {
  if (!still || !frames?.length) return { same: false, at: null, distance: null };
  let best = null;
  frames.forEach((h, j) => { if (!h) return; const d = distance(still, h); if (!best || d < best.distance) best = { at: j / fps, distance: d }; });
  return best && best.distance <= near ? { same: true, ...best } : { same: false, at: best?.at ?? null, distance: best?.distance ?? null };
}

/**
 * Fingerprints kept in a cache file, by the file's path, size and date: a video is fingerprinted once.
 * `cached(cacheFile)` → { get(file, still = false), save() }.
 */
export function cached(cacheFile) {
  let data = {};
  try { data = JSON.parse(readFileSync(cacheFile, "utf8")); } catch {}
  let dirty = false;
  return {
    get(file, still = false) {
      if (!existsSync(file)) return null;
      const st = statSync(file), key = `${still ? "still:" : ""}${file}|${st.size}|${Math.round(st.mtimeMs)}`;
      if (!(key in data)) { try { data[key] = still ? stillHash(file) : fingerprint(file); } catch { data[key] = null; } dirty = true; }
      return data[key];
    },
    save() { if (!dirty) return; mkdirSync(dirname(cacheFile), { recursive: true }); const t = `${cacheFile}.tmp-${process.pid}`; writeFileSync(t, JSON.stringify(data)); renameSync(t, cacheFile); dirty = false; },
  };
}
