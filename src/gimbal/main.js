/*
 * Gimbal: Warp Stabilizer + nest, ready for slow motion, in one click.
 *
 * Premiere won't let Warp Stabilizer and a speed change sit on the same clip.
 * The workaround is: stabilise the clip in its own sequence, nest that sequence,
 * and change the speed on the nest. Gimbal does the first two for every selected
 * clip:
 *
 *   1. makes a sequence for the clip (named after it, in a "Gimbal nests" bin),
 *      at the chosen size and at the clip's own frame rate, so slow motion uses
 *      real frames,
 *   2. puts the used part of the clip in it, filling the frame,
 *   3. swaps the clip on the timeline for that nest, keeping its framing,
 *   4. adds Warp Stabilizer to the clip inside the nest with the chosen settings,
 *      one clip at a time (or all at once) so Premiere's analysis isn't swamped.
 *
 * Then you set the nest's speed as usual.
 */

/* global document, localStorage, navigator, setInterval, setTimeout, fetch */

const ppro = require("premierepro");

const VERSION = "1.0.2";
const TPS = 254016000000;               // Premiere ticks per second
const BIN_NAME = "Gimbal nests";
const STORE_KEY = "gimbal.settings.v1";
const BASE_KEY = "gimbal.menuBase.v1";
const WARP_FALLBACK = "AE.ADBE SubspaceStabilizer";
const MOTION = "AE.ADBE Motion";
const OPACITY = "AE.ADBE Opacity";
const INTRINSIC_NAMES = ["Motion", "Opacity", "Time Remapping"];

const SIZES = [
  { id: "uhd", label: "4K UHD", w: 3840, h: 2160 },
  { id: "hd", label: "HD 1080", w: 1920, h: 1080 },
  { id: "clip", label: "Match clip" }
];
const SMOOTH_PRESETS = [1, 5, 10, 30, 50];
// "order" is the item's position in Premiere's own menu, counting from 0.
const METHODS = [
  { id: "subspace", label: "Subspace warp", order: 3 },
  { id: "perspective", label: "Perspective", order: 2 },
  { id: "psr", label: "Pos, scale, rot", order: 1 },
  { id: "position", label: "Position", order: 0 }
];
const FRAMINGS = [
  { id: "autoscale", label: "Crop, auto-scale", order: 2 },
  { id: "crop", label: "Crop", order: 1 },
  { id: "only", label: "Stabilise only", order: 0 },
  { id: "synth", label: "Synth edges", order: 3 }
];
const METHOD_DEFAULT = 3;   // Subspace Warp
const FRAMING_DEFAULT = 2;  // Stabilize, Crop, Auto-scale
const AUDIO = [
  { id: "keep", label: "Keep" },
  { id: "remove", label: "Remove" }
];
const QUEUE = [
  { id: "one", label: "One at a time" },
  { id: "all", label: "All at once" }
];

const DEFAULTS = { size: "uhd", smooth: 10, method: "subspace", framing: "autoscale", audio: "keep", queue: "one" };

/* ------------------------------------------------------------------ state */

const state = {
  settings: loadSettings(),
  busy: false,                 // a Premiere edit sequence is running
  phase: null,                 // { done, total, name } while nesting
  queue: [],                   // nests waiting for / running Warp analysis
  paused: false,
  report: null,
  pending: null,               // nests found in the bin that still need stabilising
  selectedCount: 0,            // selected clips that can be nested
  selectedNests: 0,            // selected nests (for "Update")
  pollSkip: 0,
  projectKey: null,
  log: [],
  tick: 0
};

function loadSettings() {
  const s = Object.assign({}, DEFAULTS);
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) Object.assign(s, JSON.parse(raw));
  } catch (e) { /* first run */ }
  return s;
}
function saveSettings() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(state.settings)); } catch (e) { /* ignore */ }
}

/* ------------------------------------------------------------------ utils */

function log(msg) {
  const d = new Date();
  const t = [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, "0")).join(":");
  state.log.push(`${t}  ${msg}`);
  if (state.log.length > 600) state.log.splice(0, state.log.length - 600);
  paintDiag();
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const tt = ticks => ppro.TickTime.createWithTicks(String(Math.round(ticks)));
const tk = t => (t && typeof t.ticksNumber === "number" ? t.ticksNumber : Number(t && t.ticks));
const secs = ticks => (ticks / TPS).toFixed(3) + "s";
const pct = speed => Math.round(speed * 100) + "%";
const baseName = name => String(name || "clip").replace(/\.[A-Za-z0-9]{2,5}$/, "");
const guidOf = seq => { try { return seq.guid.toString(); } catch (e) { return seq && seq.name; } };
function idOf(projectItem) {
  if (!projectItem) return null;
  try { if (typeof projectItem.getId === "function") return String(projectItem.getId()); } catch (e) { /* fall through */ }
  return "name:" + projectItem.name;
}
function mmss(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
}

class Fatal extends Error {}

/** Run one undoable Premiere transaction. `build` must add its actions synchronously. */
function tx(project, label, build) {
  let ok = false;
  let err = null;
  project.lockedAccess(() => {
    try {
      ok = project.executeTransaction(compound => { build(compound); }, label);
    } catch (e) { err = e; }
  });
  if (err) throw err;
  if (!ok) throw new Error(`Premiere refused "${label}"`);
  return true;
}

/** Build a TrackItemSelection holding `items` and hand it to fn (all synchronous). */
function withSelection(items, fn) {
  let result;
  let err = null;
  ppro.TrackItemSelection.createEmptySelection(sel => {
    try {
      for (const it of items) sel.addItem(it, true);
      result = fn(sel);
    } catch (e) { err = e; }
  });
  if (err) throw err;
  return result;
}

function removeItems(project, seq, items, mediaType, label) {
  if (!items.length) return;
  const editor = ppro.SequenceEditor.getEditor(seq);
  withSelection(items, sel => tx(project, label, ca => ca.addAction(editor.createRemoveItemsAction(sel, false, mediaType))));
}

function unwrap(kf) {
  if (kf == null) return undefined;
  let v = kf.value;
  if (v && typeof v === "object" && !Array.isArray(v) && "value" in v) v = v.value;
  return v;
}

async function findComponent(item, matchName) {
  const chain = await item.getComponentChain();
  const n = chain.getComponentCount();
  for (let i = 0; i < n; i++) {
    const comp = chain.getComponentAtIndex(i);
    if ((await comp.getMatchName()) === matchName) return comp;
  }
  return null;
}

/** Every control on an effect. Buttons and group headers can throw when read, so each is guarded. */
function paramsOf(comp) {
  const out = [];
  if (!comp) return out;
  let n = 0;
  try { n = comp.getParamCount(); } catch (e) { return out; }
  for (let i = 0; i < n; i++) {
    let p = null;
    let name = "";
    try { p = comp.getParam(i); } catch (e) { /* unreadable control */ }
    try { name = p ? String(p.displayName || "") : ""; } catch (e) { /* ignore */ }
    out.push({ i, p, name });
  }
  return out;
}

function findParam(comp, name) {
  const want = name.toLowerCase();
  const list = paramsOf(comp).filter(x => x.p);
  const hit = list.find(x => x.name.trim().toLowerCase() === want) ||
    list.find(x => x.name.trim().toLowerCase().indexOf(want) === 0);
  return hit ? hit.p : null;
}

async function readVal(p) {
  try { return unwrap(await p.getStartValue()); } catch (e) { return undefined; }
}

function setValueAction(param, value) {
  return param.createSetValueAction(param.createKeyframe(value), true);
}

/* --------------------------------------------------------- reading clips */

async function getProject() {
  return await ppro.Project.getActiveProject();
}

async function selectedVideoItems(sequence, countOnly) {
  const out = [];
  let walk = false;
  try {
    const sel = await sequence.getSelection();
    const items = (await sel.getTrackItems()) || [];
    for (const item of items) {
      if (!(item instanceof ppro.VideoClipTrackItem)) continue;
      out.push({ item, track: countOnly ? -1 : await item.getTrackIndex() });
    }
    // Selected clips but none recognised as video: check the tracks directly.
    if (items.length && !out.length) walk = true;
  } catch (e) {
    walk = true;
  }
  if (walk) {
    out.length = 0;
    const n = await sequence.getVideoTrackCount();
    for (let t = 0; t < n; t++) {
      const track = await sequence.getVideoTrack(t);
      const items = (await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false)) || [];
      for (const item of items) if (await item.getIsSelected()) out.push({ item, track: t });
    }
  }
  return out;
}

async function readParams(comp) {
  const out = {};
  const n = comp.getParamCount();
  for (let i = 0; i < n; i++) {
    const p = comp.getParam(i);
    const name = p && p.displayName;
    if (!name) continue;
    let varying = false;
    try { varying = !!p.isTimeVarying(); } catch (e) { /* ignore */ }
    let value;
    try { value = unwrap(await p.getStartValue()); } catch (e) { /* ignore */ }
    out[name] = { value, varying };
  }
  return out;
}

async function readEffects(c, item) {
  c.motion = null;
  c.opacity = null;
  c.others = [];
  const chain = await item.getComponentChain();
  const n = chain.getComponentCount();
  for (let i = 0; i < n; i++) {
    const comp = chain.getComponentAtIndex(i);
    const mn = await comp.getMatchName();
    let dn = mn;
    try { dn = await comp.getDisplayName(); } catch (e) { /* ignore */ }
    if (mn === MOTION) c.motion = await readParams(comp);
    else if (mn === OPACITY) c.opacity = await readParams(comp);
    else if (INTRINSIC_NAMES.indexOf(dn) < 0 && !/time ?remap/i.test(mn)) c.others.push(dn);
  }
}

function skip(c, why) { c.skip = why; return c; }

async function readClip(item, track) {
  const c = { item, track };
  c.name = await item.getName();
  c.startT = tk(await item.getStartTime());
  c.endT = tk(await item.getEndTime());
  c.durT = c.endT - c.startT;
  try { c.speed = Number(await item.getSpeed()) || 1; } catch (e) { c.speed = 1; }
  if (c.speed > 20) c.speed = c.speed / 100;           // in case a host reports percent
  try { c.reversed = !!(await item.isSpeedReversed()); } catch (e) { c.reversed = false; }
  try { if (await item.isAdjustmentLayer()) return skip(c, "it's an adjustment layer"); } catch (e) { /* ignore */ }

  const pi = await item.getProjectItem();
  if (!pi) return skip(c, "it has no source clip");
  c.pi = pi;
  c.piId = idOf(pi);
  let clip = null;
  try { clip = ppro.ClipProjectItem.cast(pi); } catch (e) { /* ignore */ }
  if (!clip) return skip(c, "it isn't a video clip");
  c.clip = clip;
  try { if (await clip.isSequence()) return skip(c, "it's already a nest"); } catch (e) { /* ignore */ }
  try { if (await clip.isMulticamClip()) return skip(c, "it's a multicam clip"); } catch (e) { /* ignore */ }
  try { if (await clip.isMergedClip()) return skip(c, "it's a merged clip"); } catch (e) { /* ignore */ }
  try { if (await clip.isOffline()) return skip(c, "its media is offline"); } catch (e) { /* ignore */ }
  if (c.reversed) return skip(c, "it's reversed; set it to play forwards first");

  // Which part of the source it plays. Premiere reports a speed-changed clip's
  // In/Out in "stretched" time (source time / speed); convert back (see Dolly 1.0.1).
  const repIn = tk(await item.getInPoint());
  const repOut = tk(await item.getOutPoint());
  const changed = Math.abs(c.speed - 1) > 1e-4;
  const stretched = changed && c.durT > 0 && Math.abs((repOut - repIn) / c.durT - 1) < 0.02;
  c.inT = stretched ? repIn * c.speed : repIn;
  c.outT = stretched ? repOut * c.speed : repOut;
  c.mediaT = c.outT - c.inT;
  if (changed && c.speed > 1) return skip(c, `it's sped up to ${pct(c.speed)}; set it to 100% first`);
  if (!(c.mediaT > 0)) return skip(c, "it has no length");

  try {
    const r = await clip.getVideoFrameRect();
    if (r && r.width > 0) { c.w = r.width; c.h = r.height; }
  } catch (e) { /* read from the nest later */ }
  try { c.fps = Number(await (await clip.getFootageInterpretation()).getFrameRate()) || null; } catch (e) { c.fps = null; }

  await readEffects(c, item);
  return c;
}

/* ------------------------------------------------------------ track cache */

async function readTrack(track) {
  const items = (await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false)) || [];
  const out = [];
  for (const item of items) out.push({ item, s: tk(await item.getStartTime()), e: tk(await item.getEndTime()) });
  out.sort((a, b) => a.s - b.s);
  return out;
}

async function buildCache(seq, clips) {
  const cache = { video: {}, audio: [] };
  const tracks = Array.from(new Set(clips.map(c => c.track)));
  for (const t of tracks) cache.video[t] = await readTrack(await seq.getVideoTrack(t));
  const na = await seq.getAudioTrackCount();
  for (let a = 0; a < na; a++) cache.audio.push(await readTrack(await seq.getAudioTrack(a)));
  return cache;
}

/** Find the clip starting at time t on a track (items usually come back in time order). */
async function findItemAt(track, t, tol) {
  const items = (await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false)) || [];
  const memo = new Map();
  const startOf = async i => {
    if (!memo.has(i)) memo.set(i, tk(await items[i].getStartTime()));
    return memo.get(i);
  };
  let lo = 0;
  let hi = items.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const s = await startOf(mid);
    if (Math.abs(s - t) <= tol) return items[mid];
    if (s < t) lo = mid + 1; else hi = mid - 1;
  }
  for (let i = 0; i < items.length; i++) if (Math.abs((await startOf(i)) - t) <= tol) return items[i];
  return null;
}

/* ------------------------------------------------------------ the nest */

async function ensureBin(project) {
  const root = await project.getRootItem();
  const find = async () => {
    const items = (await root.getItems()) || [];
    for (const it of items) {
      if (it.name !== BIN_NAME) continue;
      if (it.type === undefined || it.type === ppro.Constants.ProjectItemType.BIN) return it;
    }
    return null;
  };
  let bin = await find();
  if (!bin) {
    try {
      tx(project, "Gimbal: create bin", ca => ca.addAction(root.createBinAction(BIN_NAME, false)));
      bin = await find();
    } catch (e) { log(`couldn't create the "${BIN_NAME}" bin: ${e.message}`); }
  }
  return bin;
}

async function innerState(nest) {
  const track = await nest.getVideoTrack(0);
  const items = track ? ((await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false)) || []) : [];
  if (items.length !== 1) return { count: items.length, items };
  const it = items[0];
  return {
    count: 1, items, item: it,
    start: tk(await it.getStartTime()), end: tk(await it.getEndTime()),
    in: tk(await it.getInPoint()), out: tk(await it.getOutPoint())
  };
}
function describe(st) {
  if (st.count !== 1) return `${st.count} clips on V1`;
  return `start ${secs(st.start)}, length ${secs(st.end - st.start)}, source in ${secs(st.in)}`;
}
const near = (a, b, tol) => Math.abs(a - b) <= tol;
function rangeOk(st, c, tol) {
  return st.count === 1 && near(st.start, 0, tol) && near(st.in, c.inT, tol) && near(st.end - st.start, c.mediaT, tol);
}

async function allAudioItems(seq) {
  const out = [];
  const n = await seq.getAudioTrackCount();
  for (let a = 0; a < n; a++) {
    const items = (await (await seq.getAudioTrack(a)).getTrackItems(ppro.Constants.TrackItemType.CLIP, false)) || [];
    for (const it of items) out.push(it);
  }
  return out;
}

/** Make sure the nest holds exactly the part of the clip the timeline used, starting at 0. */
async function fitContent(project, nest, c) {
  const MT = ppro.Constants.MediaType;
  const frame = TPS / (c.fps || 25);
  const tol = frame * 0.5;
  let st = await innerState(nest);
  log(`  inside the nest: ${describe(st)} (want length ${secs(c.mediaT)}, source in ${secs(c.inT)})`);
  if (rangeOk(st, c, tol)) return;

  // a. right start, end a frame or two out (In/Out mark rounding)
  if (st.count === 1 && near(st.start, 0, tol) && near(st.in, c.inT, tol) && near(st.end - st.start, c.mediaT, frame * 3)) {
    tx(project, "Gimbal: trim nest", ca => ca.addAction(st.item.createSetEndAction(tt(c.mediaT))));
    st = await innerState(nest);
    log(`  trimmed end: ${describe(st)}`);
    if (rangeOk(st, c, tol)) return;
  }

  // b. the whole clip came in: overwrite it again using the clip's In/Out marks
  if (st.count === 1 && near(st.start, 0, tol) && st.in < c.inT - tol) {
    const editor = ppro.SequenceEditor.getEditor(nest);
    removeItems(project, nest, st.items, MT.VIDEO, "Gimbal: clear nest");
    const audio = await allAudioItems(nest);
    removeItems(project, nest, audio, MT.AUDIO, "Gimbal: clear nest audio");
    tx(project, "Gimbal: fill nest", ca => ca.addAction(editor.createOverwriteItemAction(c.pi, ppro.TickTime.TIME_ZERO, 0, 0)));
    st = await innerState(nest);
    log(`  re-filled from marks: ${describe(st)}`);
    if (rangeOk(st, c, tol)) return;
  }

  // c. still the whole clip: trim it down by hand and slide it to the start
  if (st.count === 1 && near(st.start, 0, tol) && st.in < c.inT - tol) {
    const a = c.inT - st.in;            // where the used part starts on the nest timeline
    const b = a + c.mediaT;
    tx(project, "Gimbal: trim nest", ca => ca.addAction(st.item.createSetEndAction(tt(b))));
    st = await innerState(nest);
    if (st.count === 1) {
      tx(project, "Gimbal: trim nest", ca => ca.addAction(st.item.createSetStartAction(tt(a))));
      st = await innerState(nest);
    }
    if (st.count === 1 && near(st.in, c.inT, tol) && near(st.start, a, tol)) {
      tx(project, "Gimbal: move nest clip", ca => ca.addAction(st.item.createMoveAction(tt(-a))));
      st = await innerState(nest);
    }
    log(`  trimmed by hand: ${describe(st)}`);
    if (rangeOk(st, c, tol)) return;
  }
  throw new Error(`couldn't fit the clip inside its nest (${describe(st)})`);
}

async function restoreMarks(project, clip, oldIn, oldOut) {
  try {
    if (oldIn == null || !(oldOut > oldIn) || oldIn < 0) {
      tx(project, "Gimbal: restore clip marks", ca => ca.addAction(clip.createClearInOutPointsAction()));
    } else {
      tx(project, "Gimbal: restore clip marks", ca => ca.addAction(clip.createSetInOutPointsAction(tt(oldIn), tt(oldOut))));
    }
  } catch (e) { log(`  couldn't put the clip's own In/Out marks back: ${e.message}`); }
}

async function discardNest(project, nest) {
  try { await project.deleteSequence(nest); log("  removed the unfinished nest"); } catch (e) { log(`  couldn't remove the unfinished nest: ${e.message}`); }
}

async function buildNest(project, parentSeq, c, s, bin) {
  const MT = ppro.Constants.MediaType;
  const name = `${baseName(c.name)} · Warp ${s.smooth}%`;

  // Mark the used range on the source clip so the new sequence takes just that part.
  let oldIn = null;
  let oldOut = null;
  try {
    oldIn = tk(await c.clip.getInPoint(MT.VIDEO));
    oldOut = tk(await c.clip.getOutPoint(MT.VIDEO));
  } catch (e) { /* no marks to remember */ }
  tx(project, "Gimbal: mark clip range", ca => ca.addAction(c.clip.createSetInOutPointsAction(tt(c.inT), tt(c.outT))));

  let nest = null;
  try {
    nest = await project.createSequenceFromMedia(name, [c.clip], bin || undefined);
    if (!nest) throw new Error("Premiere didn't create the nest sequence");
    log(`  made sequence "${name}"`);
    try {
      const active = await project.getActiveSequence();
      if (active && guidOf(active) !== guidOf(parentSeq)) await project.setActiveSequence(parentSeq);
    } catch (e) { /* ignore */ }
    await fitContent(project, nest, c);
  } catch (e) {
    if (nest) await discardNest(project, nest);
    throw e;
  } finally {
    await restoreMarks(project, c.clip, oldIn, oldOut);
  }

  try {
    await setupNest(project, nest, c, s);
  } catch (e) {
    await discardNest(project, nest);
    throw e;
  }
  return nest;
}

/** Size the nest, scale the clip to fill it, drop the nest's audio. One undo step. */
async function setupNest(project, nest, c, s) {
  const MT = ppro.Constants.MediaType;
  const st = await innerState(nest);
  const settings = await nest.getSettings();
  const rect = await settings.getVideoFrameRect();
  const cw = c.w || rect.width;
  const ch = c.h || rect.height;
  c.w = cw;
  c.h = ch;
  let fps = null;
  try { fps = settings.getVideoFrameRate().value; } catch (e) { /* ignore */ }

  // The nest must run at the clip's own rate, or slow motion just repeats frames.
  let refps = false;
  if (c.fps && fps && Math.abs(fps - c.fps) > 0.01) {
    try { refps = !!settings.setVideoFrameRate(ppro.FrameRate.createWithValue(c.fps)); } catch (e) { log(`  couldn't set the nest to ${c.fps} fps: ${e.message}`); }
    if (refps) log(`  nest was ${fps} fps; set to the clip's ${c.fps} fps`);
    fps = c.fps;
  }

  const size = SIZES.find(z => z.id === s.size) || SIZES[0];
  const W = size.w || cw;
  const H = size.h || ch;
  const resize = Math.round(rect.width) !== W || Math.round(rect.height) !== H;
  if (resize) {
    const r = new ppro.RectF();
    r.width = W;
    r.height = H;
    await settings.setVideoFrameRect(r);
    try { await settings.setPreviewFrameRect(r); } catch (e) { /* previews keep their own size */ }
  }

  // Fill the nest with the clip (a 1080 clip in a 4K nest is scaled 200%, and so on).
  c.fill = Math.max(W / cw, H / ch);
  c.nestW = W;
  c.nestH = H;
  let scaleAction = null;
  if (Math.abs(c.fill - 1) > 1e-6) {
    const motion = await findComponent(st.item, MOTION);
    const p = findParam(motion, "Scale") || findParam(motion, "Scale Height");
    if (p) scaleAction = setValueAction(p, 100 * c.fill);
    else log("  no Scale control found on the clip inside the nest");
  }

  const audio = await allAudioItems(nest);
  const editor = ppro.SequenceEditor.getEditor(nest);
  const build = sel => tx(project, "Gimbal: set up nest", ca => {
    if (resize || refps) ca.addAction(nest.createSetSettingsAction(settings));
    if (scaleAction) ca.addAction(scaleAction);
    if (sel) ca.addAction(editor.createRemoveItemsAction(sel, false, MT.AUDIO));
  });
  if (resize || refps || scaleAction || audio.length) {
    if (audio.length) withSelection(audio, build); else build(null);
  }

  let got = null;
  try { got = await nest.getFrameSize(); } catch (e) { /* ignore */ }
  log(`  nest ${got ? Math.round(got.width) + "x" + Math.round(got.height) : W + "x" + H}` +
    `${fps ? " at " + Math.round(fps * 100) / 100 + " fps" : ""}, clip ${cw}x${ch} at ${Math.round(c.fill * 10000) / 100}%`);
  if (got && (Math.round(got.width) !== W || Math.round(got.height) !== H)) {
    throw new Error(`Premiere kept the nest at ${Math.round(got.width)}x${Math.round(got.height)} instead of ${W}x${H}`);
  }
}

/* ------------------------------------------------------- back on the timeline */

async function nestLength(nest) {
  const st = await innerState(nest);
  if (st.count === 1) return st.end;
  return tk(await nest.getEndTime());
}

function freeAudioTrack(cache, a, b) {
  for (let i = 0; i < cache.audio.length; i++) {
    if (!cache.audio[i].some(r => !r.gone && r.s < b - 1 && r.e > a + 1)) return i;
  }
  return cache.audio.length;  // Premiere adds a track
}

async function linkedAudio(cache, c) {
  const out = [];
  for (let i = 0; i < cache.audio.length; i++) {
    for (const r of cache.audio[i]) {
      if (!near(r.s, c.startT, c.tol) || r.gone) continue;
      try { if (idOf(await r.item.getProjectItem()) === c.piId) out.push({ track: i, r }); } catch (e) { /* ignore */ }
    }
  }
  return out;
}

async function placeNest(project, seq, nest, c, s, cache) {
  const MT = ppro.Constants.MediaType;
  const editor = ppro.SequenceEditor.getEditor(seq);
  const nestPI = await nest.getProjectItem();
  const nestId = idOf(nestPI);
  const lane = cache.video[c.track];
  const self = lane.find(r => near(r.s, c.startT, c.tol));
  const next = lane.filter(r => r !== self && r.s >= c.endT - c.tol).reduce((m, r) => Math.min(m, r.s), Infinity);
  const room = next - c.startT;

  // Never let the nest run over the next clip: trim it inside if it's longer than the gap.
  let len = await nestLength(nest);
  if (len > room + 1000) {
    const nf = Number(await nest.getTimebase()) || TPS / (c.fps || 25);
    const target = Math.floor((room + 1000) / nf) * nf;
    const st = await innerState(nest);
    tx(project, "Gimbal: fit nest to gap", ca => ca.addAction(st.item.createSetEndAction(tt(target))));
    len = await nestLength(nest);
    log(`  trimmed the nest to ${secs(len)} so it can't overlap the next clip`);
    if (len > room + 1000) throw new Error("the nest is longer than the space for it");
  }

  const audio = await linkedAudio(cache, c);
  if (s.audio === "remove" && audio.length) {
    removeItems(project, seq, audio.map(x => x.r.item), MT.AUDIO, "Gimbal: remove clip audio");
    audio.forEach(x => { x.r.gone = true; });
    log(`  removed ${audio.length} audio clip${audio.length > 1 ? "s" : ""}`);
  }

  // A slowed clip's nest is shorter than its slot: take the clip out first so nothing's left over.
  const covers = len >= c.durT - c.tol;
  if (!covers && self) {
    removeItems(project, seq, [self.item], MT.VIDEO, "Gimbal: lift clip");
    log("  lifted the slowed clip out of its slot");
  }

  const aIdx = freeAudioTrack(cache, c.startT, c.startT + len);
  tx(project, `Gimbal: nest ${baseName(c.name)}`, ca =>
    ca.addAction(editor.createOverwriteItemAction(nestPI, tt(c.startT), c.track, aIdx)));

  const track = await seq.getVideoTrack(c.track);
  const placed = await findItemAt(track, c.startT, c.tol);
  if (!placed) throw new Error("the nest didn't land on the timeline");
  const placedId = idOf(await placed.getProjectItem());
  if (placedId !== nestId) {
    throw new Fatal("Premiere put the clip itself back instead of the nest. Turn on \"Insert and overwrite sequences as nests\" " +
      "(top-left of the timeline), press Cmd+Z until the clip is back, and run Gimbal again.");
  }
  c.placed = true;
  const pEnd = tk(await placed.getEndTime());
  log(`  placed on V${c.track + 1} at ${secs(c.startT)}, length ${secs(pEnd - c.startT)}`);
  if (self) { self.e = pEnd; self.item = placed; }

  // Tidy: any sliver of the original left after the nest, and any audio the nest brought.
  if (covers && pEnd < c.endT - c.tol) {
    const rest = await findItemAt(track, pEnd, c.tol);
    if (rest && idOf(await rest.getProjectItem()) === c.piId) {
      removeItems(project, seq, [rest], MT.VIDEO, "Gimbal: tidy");
      log("  removed a leftover frame of the original");
    }
  }
  if (aIdx < (await seq.getAudioTrackCount())) {
    const stray = await findItemAt(await seq.getAudioTrack(aIdx), c.startT, c.tol);
    if (stray && idOf(await stray.getProjectItem()) === nestId) {
      removeItems(project, seq, [stray], MT.AUDIO, "Gimbal: tidy");
      log("  removed the nest's empty audio");
    }
  }
  if (s.audio === "keep" && !covers && audio.length) {
    const still = await findItemAt(await seq.getAudioTrack(audio[0].track), c.startT, c.tol);
    if (!still) c.notes.push("Premiere removed its audio along with it (Cmd+Z brings it back)");
  }

  await writeFraming(project, placed, c);
  return placed;
}

/** Give the nest the original clip's framing (scale, position, rotation, crop, opacity). */
async function writeFraming(project, placed, c) {
  const m = c.motion || {};
  const o = c.opacity || {};
  const actions = [];
  const motion = await findComponent(placed, MOTION);
  const opacity = await findComponent(placed, OPACITY);
  const put = (comp, name, value) => {
    const p = findParam(comp, name);
    if (!p) return;
    try { actions.push(setValueAction(p, value)); } catch (e) { log(`  couldn't set ${name}: ${e.message}`); }
  };

  const scale = m["Scale"] || m["Scale Height"];
  const s0 = scale && typeof scale.value === "number" ? scale.value : 100;
  if (scale && scale.varying) c.notes.push("its Scale keyframes weren't carried over (start value used)");
  if (m["Uniform Scale"] && m["Uniform Scale"].value === false) c.notes.push("it had non-uniform scale (height used)");
  put(motion, "Scale", s0 / (c.fill || 1));

  const pos = m["Position"];
  if (pos && pos.value && !Array.isArray(pos.value) && typeof pos.value.x === "number") pos.value = [pos.value.x, pos.value.y];
  if (pos && Array.isArray(pos.value)) {
    put(motion, "Position", new ppro.PointF(pos.value[0], pos.value[1]));
    if (pos.varying) c.notes.push("its Position keyframes weren't carried over");
  }
  const rot = m["Rotation"];
  if (rot && typeof rot.value === "number" && rot.value !== 0) put(motion, "Rotation", rot.value);
  const sameShape = Math.abs((c.w / c.h) - (c.nestW / c.nestH)) < 0.01;
  ["Crop Left", "Crop Top", "Crop Right", "Crop Bottom"].forEach(k => {
    if (m[k] && typeof m[k].value === "number" && m[k].value !== 0) {
      if (sameShape) put(motion, k, m[k].value); else c.notes.push(`${k} wasn't carried over`);
    }
  });
  const op = o["Opacity"];
  if (op && typeof op.value === "number" && op.value !== 100) put(opacity, "Opacity", op.value);
  if (op && op.varying) c.notes.push("its Opacity keyframes (fades) weren't carried over");
  if (c.others.length) c.notes.push(`${c.others.join(", ")} stayed behind (not in the nest)`);

  if (!actions.length) return;
  tx(project, "Gimbal: framing", ca => actions.forEach(a => ca.addAction(a)));
  log(`  framing: scale ${Math.round((s0 / (c.fill || 1)) * 100) / 100}%${pos && Array.isArray(pos.value) ? ", position kept" : ""}`);
}

/* --------------------------------------------------------- Warp Stabilizer */

let warpMN = null;
async function warpMatchName() {
  if (warpMN) return warpMN;
  let names = [];
  let mns = [];
  try { mns = (await ppro.VideoFilterFactory.getMatchNames()) || []; } catch (e) { /* ignore */ }
  try { names = (await ppro.VideoFilterFactory.getDisplayNames()) || []; } catch (e) { /* ignore */ }
  const i = names.findIndex(n => /warp stabili[sz]er/i.test(n));
  warpMN = (i >= 0 && mns[i] && /stabili/i.test(mns[i]) ? mns[i] : null) ||
    mns.find(m => /SubspaceStabilizer/i.test(m)) || WARP_FALLBACK;
  log(`Warp Stabilizer effect: ${warpMN}`);
  return warpMN;
}

/** Work out whether Premiere's menus count from 0 or 1, from a fresh effect's defaults. */
function calibrate(methodVal, framingVal) {
  const guesses = [];
  if (typeof methodVal === "number") guesses.push(methodVal - METHOD_DEFAULT);
  if (typeof framingVal === "number") guesses.push(framingVal - FRAMING_DEFAULT);
  if (!guesses.length || guesses.some(g => g !== guesses[0]) || (guesses[0] !== 0 && guesses[0] !== 1)) return null;
  try { localStorage.setItem(BASE_KEY, String(guesses[0])); } catch (e) { /* ignore */ }
  return guesses[0];
}
function storedBase() {
  try { const v = localStorage.getItem(BASE_KEY); return v === "0" || v === "1" ? Number(v) : null; } catch (e) { return null; }
}

async function innerClip(nest) {
  const st = await innerState(nest);
  if (st.count < 1) throw new Error("the nest is empty");
  return st.items[0];
}

async function attachWarp(project, item) {
  const mn = await warpMatchName();
  const comp = await ppro.VideoFilterFactory.createComponent(mn);
  const chain = await item.getComponentChain();
  tx(project, "Gimbal: Warp Stabilizer", ca => ca.addAction(chain.createAppendComponentAction(comp)));
  const warp = await findComponent(item, mn);
  if (!warp) throw new Error("Warp Stabilizer didn't attach");
  return warp;
}

/** Log every Warp control once, so the log shows exactly what Premiere offers. */
async function dumpWarp(warp) {
  if (state.dumpedWarp) return;
  state.dumpedWarp = true;
  const parts = [];
  for (const x of paramsOf(warp)) {
    if (!x.p) { parts.push(`${x.i} (unreadable)`); continue; }
    const v = await readVal(x.p);
    parts.push(`${x.i} ${x.name || "?"}=${Array.isArray(v) ? "[" + v.join(",") + "]" : v}`);
  }
  log(`  Warp controls: ${parts.join(" · ")}`);
}

const sameVal = (a, b) => typeof a === "number" && typeof b === "number" ? Math.abs(a - b) < 0.01 : a === b;

/**
 * Write values to the Warp effect on `item` and check they took. Premiere can ignore a write
 * made while Warp is just starting its analysis, so anything that didn't stick is tried again:
 * on its own, with the control's animation switched off, after a short pause.
 */
async function writeWarp(project, item, want, label) {
  const mn = await warpMatchName();
  let warp = await findComponent(item, mn);
  if (!warp) throw new Error("there's no Warp Stabilizer in the nest");
  await dumpWarp(warp);

  const check = async () => {
    warp = await findComponent(item, mn);
    const bad = [];
    for (const w of want) {
      const p = findParam(warp, w.name);
      if (!p) { if (!w.missing) { w.missing = true; log(`  ${label}: no "${w.name}" control on Warp Stabilizer`); } continue; }
      const v = await readVal(p);
      if (!sameVal(v, w.value)) bad.push(Object.assign(w, { p, was: v }));
    }
    return bad;
  };

  let bad = await check();
  if (!bad.length) return true;
  try {
    tx(project, "Gimbal: Warp settings", ca => bad.forEach(w => ca.addAction(setValueAction(w.p, w.value))));
  } catch (e) { log(`  ${label}: setting Warp failed (${e.message})`); }
  bad = await check();

  for (let attempt = 1; attempt <= 3 && bad.length; attempt++) {
    log(`  ${label}: ${bad.map(w => `${w.name} is ${w.was}, not ${w.value}`).join("; ")}; trying again (${attempt})`);
    if (attempt === 2) await sleep(1500);
    for (const w of bad) {
      try {
        let timeVarying = false;
        try { timeVarying = !!w.p.isTimeVarying(); } catch (e) { /* ignore */ }
        if (timeVarying) tx(project, `Gimbal: ${w.name}`, ca => ca.addAction(w.p.createSetTimeVaryingAction(false)));
        const kf = w.p.createKeyframe(w.value);
        tx(project, `Gimbal: ${w.name}`, ca => ca.addAction(w.p.createSetValueAction(kf, attempt !== 3)));
      } catch (e) { log(`  ${label}: ${w.name}: ${e.message}`); }
    }
    bad = await check();
  }
  if (bad.length) {
    log(`  ${label}: ${bad.map(w => `${w.name} stayed at ${w.was}`).join("; ")}`);
    return false;
  }
  return true;
}

/** The control values a set of panel settings asks for. `fresh` = the effect was just added. */
async function warpWants(item, s, fresh) {
  const want = [{ name: "Smoothness", value: Number(s.smooth) }];
  const m = METHODS.find(x => x.id === s.method) || METHODS[0];
  const f = FRAMINGS.find(x => x.id === s.framing) || FRAMINGS[0];
  let base = null;
  if (fresh) {
    const warp = await findComponent(item, await warpMatchName());
    const mp = findParam(warp, "Method");
    const fp = findParam(warp, "Framing");
    base = calibrate(mp ? await readVal(mp) : undefined, fp ? await readVal(fp) : undefined);
  }
  if (base == null) base = storedBase();
  if (base != null) {
    want.push({ name: "Method", value: m.order + base });
    want.push({ name: "Framing", value: f.order + base });
  } else if (m.order !== METHOD_DEFAULT || f.order !== FRAMING_DEFAULT) {
    log("  couldn't work out Warp's Method/Framing menus; left them at Premiere's defaults");
  }
  return want;
}

async function addWarp(project, nest, s) {
  const item = await innerClip(nest);
  const mn = await warpMatchName();
  if (!(await findComponent(item, mn))) await attachWarp(project, item);
  else log(`  ${nest.name} already has Warp Stabilizer`);
  const ok = await writeWarp(project, item, await warpWants(item, s, true), nest.name);
  const m = METHODS.find(x => x.id === s.method) || METHODS[0];
  const f = FRAMINGS.find(x => x.id === s.framing) || FRAMINGS[0];
  log(`  Warp Stabilizer on ${nest.name}: smoothness ${s.smooth}%, ${m.label}, ${f.label}${ok ? "" : " (will check again after analysis)"}`);
  return ok;
}

/** Restart analysis: swap the effect for a fresh one with the same settings. */
async function restartWarp(project, nest) {
  const item = await innerClip(nest);
  const mn = await warpMatchName();
  const old = await findComponent(item, mn);
  const want = [];
  if (old) {
    for (const name of ["Smoothness", "Method", "Framing", "Result"]) {
      const p = findParam(old, name);
      const v = p ? await readVal(p) : undefined;
      if (v !== undefined) want.push({ name, value: v });
    }
    const chain = await item.getComponentChain();
    tx(project, "Gimbal: restart Warp", ca => ca.addAction(chain.createRemoveComponentAction(old)));
  }
  await attachWarp(project, item);
  if (want.length) await writeWarp(project, item, want, nest.name);
  log(`  restarted analysis on ${nest.name}`);
}

/** Point a Gimbal nest's name at its new smoothness ("JM1_0084 · Warp 30%"). */
function renameAction(nestPI, smooth) {
  const name = String(nestPI.name || "");
  if (!/ · Warp [\d.]+%$/.test(name)) return null;
  const next = name.replace(/ · Warp [\d.]+%$/, ` · Warp ${smooth}%`);
  if (next === name) return null;
  try {
    const clip = ppro.ClipProjectItem.cast(nestPI);
    return (clip || nestPI).createSetNameAction(next);
  } catch (e) { return null; }
}

/** Selected nests on the timeline: set their Warp Stabilizer to the panel's settings. */
async function updateNests() {
  if (state.phase || !(await waitIdle())) return;
  state.busy = true;
  const s = Object.assign({}, state.settings);
  const report = { nested: 0, updated: 0, skipped: [], notes: [], errors: [], gaps: [] };
  try {
    const project = await getProject();
    const seq = project && await project.getActiveSequence();
    if (!seq) throw new Error("Open a sequence first.");
    const picked = await selectedVideoItems(seq, true);
    const seen = new Set();
    const mn = await warpMatchName();
    log(`— Update nests: smoothness ${s.smooth}%, ${s.method}, ${s.framing}`);
    for (const { item } of picked) {
      let nestPI;
      let nest = null;
      try {
        nestPI = await item.getProjectItem();
        const clip = ppro.ClipProjectItem.cast(nestPI);
        if (clip && await clip.isSequence()) nest = await clip.getSequence();
      } catch (e) { /* not a nest */ }
      if (!nest || seen.has(guidOf(nest))) continue;
      seen.add(guidOf(nest));
      // every clip inside the nest that carries Warp Stabilizer
      const targets = [];
      const nv = await nest.getVideoTrackCount();
      for (let t = 0; t < nv; t++) {
        const items = (await (await nest.getVideoTrack(t)).getTrackItems(ppro.Constants.TrackItemType.CLIP, false)) || [];
        for (const it of items) if (await findComponent(it, mn)) targets.push(it);
      }
      if (!targets.length) { report.skipped.push(`${nest.name}: no Warp Stabilizer inside`); continue; }
      let ok = true;
      for (const it of targets) ok = (await writeWarp(project, it, await warpWants(it, s, false), nest.name)) && ok;
      const rename = renameAction(nestPI, s.smooth);
      if (rename) { try { tx(project, "Gimbal: rename nest", ca => ca.addAction(rename)); } catch (e) { /* keep old name */ } }
      if (ok) { report.updated++; log(`  ${nest.name}: updated`); } else report.errors.push(`${nest.name}: Premiere didn't take the new settings (see the log under i)`);
    }
    if (!seen.size) report.errors.push("None of the selected clips are nests.");
  } catch (e) {
    report.errors.push(e.message);
  } finally {
    state.busy = false;
  }
  state.report = report;
  render();
}

/* ------------------------------------------------------------- the queue */

async function seqFor(project, q) {
  if (q.seq) return q.seq;
  try { q.seq = await project.getSequence(ppro.Guid.fromString(q.guid)); } catch (e) { q.seq = null; }
  return q.seq;
}

async function tick() {
  if (state.busy) return;
  const live = state.queue.filter(q => q.state === "waiting" || q.state === "analysing");
  if (!live.length) return;
  state.busy = true;
  state.tick++;
  try {
    const project = await getProject();
    if (!project) return;
    let active = null;
    try { active = await project.getActiveSequence(); } catch (e) { /* ignore */ }

    for (const q of state.queue.filter(x => x.state === "analysing")) {
      const seq = await seqFor(project, q);
      if (!seq) { q.state = "gone"; log(`${q.name}: nest no longer in the project`); continue; }
      let done = false;
      try { done = !!(await seq.isDoneAnalyzingForVideoEffects()); } catch (e) { log(`${q.name}: couldn't read analysis (${e.message})`); }
      if (state.tick % 5 === 0) {
        try {
          if (!(await findComponent(await innerClip(seq), await warpMatchName()))) {
            q.state = "removed";
            log(`${q.name}: Warp Stabilizer was removed (Undo?); skipping it`);
            continue;
          }
        } catch (e) { /* ignore */ }
      }
      const age = Date.now() - q.since;
      if (done && age > 4000) {
        q.doneReads = (q.doneReads || 0) + 1;
        if (q.doneReads >= 2) {
          q.state = "done";
          q.finished = Date.now();
          log(`${q.name}: analysed in ${mmss(age)}`);
          if (q.settings) {
            try {
              const item = await innerClip(seq);
              const ok = await writeWarp(project, item, await warpWants(item, q.settings, false), q.name);
              if (!ok) q.warn = true;
            } catch (e) { log(`${q.name}: couldn't check Warp's settings (${e.message})`); }
          }
          if (!active || guidOf(active) !== q.guid) {
            try { await project.closeSequence(seq); } catch (e) { /* not open */ }
          }
        }
      } else {
        q.doneReads = 0;
      }
    }

    if (!state.paused) {
      const limit = state.settings.queue === "all" ? Infinity : 1;
      let running = state.queue.filter(x => x.state === "analysing").length;
      for (const q of state.queue.filter(x => x.state === "waiting")) {
        if (running >= limit) break;
        const seq = await seqFor(project, q);
        if (!seq) { q.state = "gone"; continue; }
        try {
          if (q.restart) await restartWarp(project, seq); else if (!(await addWarp(project, seq, q.settings))) q.warn = true;
          q.state = "analysing";
          q.since = Date.now();
          q.doneReads = 0;
          running++;
        } catch (e) {
          q.state = "failed";
          q.error = e.message;
          log(`${q.name}: couldn't add Warp Stabilizer: ${e.message}`);
        }
      }
    }
  } catch (e) {
    log(`queue: ${e.message}`);
  } finally {
    state.busy = false;
    render();
  }
}

async function restartCurrent() {
  if (!(await waitIdle())) return;
  state.busy = true;
  try {
    const project = await getProject();
    for (const q of state.queue.filter(x => x.state === "analysing")) {
      const seq = await seqFor(project, q);
      if (!seq) continue;
      try { await restartWarp(project, seq); q.since = Date.now(); q.doneReads = 0; } catch (e) { log(`${q.name}: restart failed: ${e.message}`); }
    }
  } finally {
    state.busy = false;
    render();
  }
}

/* --------------------------------------------------------------- the run */

async function waitIdle() {
  for (let i = 0; i < 100 && state.busy; i++) await sleep(100);
  return !state.busy;
}

async function run() {
  if (state.phase || !(await waitIdle())) return;
  state.busy = true;
  state.report = null;
  const report = { nested: 0, skipped: [], notes: [], errors: [], gaps: [] };
  const s = Object.assign({}, state.settings);
  const made = [];
  try {
    const project = await getProject();
    const seq = project && await project.getActiveSequence();
    if (!seq) throw new Error("Open a sequence first.");
    const picked = await selectedVideoItems(seq);
    log(`— Gimbal ${VERSION}: ${picked.length} clip${picked.length === 1 ? "" : "s"} in "${seq.name}"; ` +
      `${(SIZES.find(z => z.id === s.size) || {}).label}, smoothness ${s.smooth}%, ${s.method}, ${s.framing}, audio ${s.audio}, ${s.queue}`);
    if (!picked.length) throw new Error("Select the clips you want to stabilise first.");

    const frame = Number(await seq.getTimebase()) || TPS / 25;
    const clips = [];
    for (const p of picked) {
      let c;
      try { c = await readClip(p.item, p.track); } catch (e) { report.errors.push(`a clip couldn't be read: ${e.message}`); continue; }
      c.tol = frame / 2;
      c.notes = [];
      if (c.skip) { report.skipped.push(`${c.name}: ${c.skip}`); log(`skip ${c.name}: ${c.skip}`); } else clips.push(c);
    }
    clips.sort((a, b) => a.track - b.track || a.startT - b.startT);
    if (!clips.length) throw new Error("None of the selected clips can be nested.");

    const bin = await ensureBin(project);
    const cache = await buildCache(seq, clips);
    state.phase = { done: 0, total: clips.length, name: "" };

    for (const c of clips) {
      state.phase.name = c.name;
      render();
      log(`${c.name}: V${c.track + 1} ${secs(c.startT)}–${secs(c.endT)}, source ${secs(c.inT)}–${secs(c.outT)}` +
        `${Math.abs(c.speed - 1) > 1e-4 ? ", speed " + pct(c.speed) : ""}${c.fps ? ", " + Math.round(c.fps * 100) / 100 + " fps" : ""}` +
        `${c.w ? ", " + c.w + "x" + c.h : ""}`);
      let nest = null;
      try {
        nest = await buildNest(project, seq, c, s, bin);
        await placeNest(project, seq, nest, c, s, cache);
        made.push({ guid: guidOf(nest), seq: nest, name: nest.name, settings: s, state: "waiting" });
        report.nested++;
        if (Math.abs(c.speed - 1) > 1e-4) report.gaps.push(`${c.name} was at ${pct(c.speed)}; set its nest to ${pct(c.speed)} to fill the slot.`);
        if (c.notes.length) report.notes.push(`${c.name}: ${c.notes.join("; ")}.`);
      } catch (e) {
        log(`  failed: ${e.message}`);
        if (nest && c.placed) {
          // It's on the timeline already; keep it and still stabilise it.
          made.push({ guid: guidOf(nest), seq: nest, name: nest.name, settings: s, state: "waiting" });
          report.nested++;
          report.errors.push(`${c.name}: nested, but ${e.message}`);
        } else {
          if (nest) await discardNest(project, nest);
          if (e instanceof Fatal) { report.errors.push(e.message); break; }
          report.errors.push(`${c.name}: ${e.message}`);
        }
      }
      state.phase.done++;
      await sleep(0);
    }
    try { await project.setActiveSequence(seq); } catch (e) { /* ignore */ }
  } catch (e) {
    report.errors.push(e.message);
    log(e.message);
  } finally {
    state.phase = null;
    state.busy = false;
  }
  if (made.length) {
    state.queue = state.queue.filter(q => q.state === "waiting" || q.state === "analysing").concat(made);
    state.paused = false;
    state.pending = null;
  }
  state.report = report;
  render();
  tick();
}

/* ------------------------------------------- nests left over from a past session */

async function scanBin() {
  if (state.busy || state.queue.some(q => q.state === "waiting" || q.state === "analysing")) return;
  state.busy = true;
  const found = [];
  try {
    const project = await getProject();
    if (!project) return;
    const root = await project.getRootItem();
    const bin = ((await root.getItems()) || []).find(it => it.name === BIN_NAME);
    if (!bin) return;
    const folder = ppro.FolderItem.cast(bin);
    const items = (await folder.getItems()) || [];
    const mn = await warpMatchName();
    for (const it of items) {
      let seq = null;
      try { const clip = ppro.ClipProjectItem.cast(it); if (clip && await clip.isSequence()) seq = await clip.getSequence(); } catch (e) { /* ignore */ }
      if (!seq) continue;
      let item;
      try { item = await innerClip(seq); } catch (e) { continue; }
      const warp = await findComponent(item, mn);
      if (!warp) found.push({ guid: guidOf(seq), seq, name: seq.name, settings: Object.assign({}, state.settings), state: "waiting" });
      else if (!(await seq.isDoneAnalyzingForVideoEffects())) found.push({ guid: guidOf(seq), seq, name: seq.name, restart: true, state: "waiting" });
    }
  } catch (e) {
    log(`checking the "${BIN_NAME}" bin: ${e.message}`);
  } finally {
    state.busy = false;
  }
  state.pending = found.length ? found : null;
  if (found.length) log(`${found.length} nest${found.length > 1 ? "s" : ""} in "${BIN_NAME}" still need stabilising`);
  render();
}

/* -------------------------------------------------------------------- UI */

const $ = id => document.getElementById(id);
const segs = {};

function buildSeg(key, containerId, options, onPick) {
  const box = $(containerId);
  box.innerHTML = "";
  segs[key] = options.map(opt => {
    const d = document.createElement("div");
    d.className = "gm-opt";
    d.textContent = opt.label;
    d.addEventListener("click", () => onPick(opt.id));
    box.appendChild(d);
    return { id: opt.id, node: d };
  });
}
function paintSeg(key, value) {
  (segs[key] || []).forEach(o => { o.node.className = "gm-opt" + (String(o.id) === String(value) ? " gm-opt-on" : ""); });
}

function setSetting(k, v) {
  state.settings[k] = v;
  saveSettings();
  paintSettings();
  render();
}

function paintSettings() {
  const s = state.settings;
  paintSeg("size", s.size);
  paintSeg("smooth", SMOOTH_PRESETS.indexOf(Number(s.smooth)) >= 0 ? Number(s.smooth) : null);
  paintSeg("method", s.method);
  paintSeg("framing", s.framing);
  paintSeg("audio", s.audio);
  paintSeg("queue", s.queue);
  const input = $("gmSmoothInput");
  if (document.activeElement !== input) input.value = String(s.smooth);
  const z = SIZES.find(x => x.id === s.size) || SIZES[0];
  $("gmSizeNote").textContent = (z.w ? `${z.w} × ${z.h}` : "Each clip's own size") + " · frame rate follows each clip";
}

function commitSmoothInput() {
  const v = parseFloat(String($("gmSmoothInput").value).replace(",", "."));
  if (isFinite(v) && v >= 0 && v <= 1000) setSetting("smooth", Math.round(v * 10) / 10);
  else paintSettings();
}

function paintDiag() {
  if (typeof document === "undefined") return;
  const box = $("gmDiagText");
  if (!box || $("gmDiag").className.indexOf("gm-hidden") >= 0) return;
  box.value = state.log.join("\n");
  try { box.scrollTop = box.scrollHeight; } catch (e) { /* ignore */ }
}

function setBar(fraction) {
  const bar = $("gmBarFill");
  const total = $("gmStatus").offsetWidth || 260;
  bar.style.width = Math.round(Math.max(0, Math.min(1, fraction)) * total) + "px";
}

function actionLinks(links) {
  const box = $("gmStatusActions");
  box.innerHTML = "";
  links.forEach(([label, fn]) => {
    const a = document.createElement("span");
    a.className = "gm-link";
    a.textContent = label;
    a.addEventListener("click", fn);
    box.appendChild(a);
  });
}

function render() {
  if (typeof document === "undefined" || !$("gmGo")) return;
  const go = $("gmGo");
  if (state.phase) {
    go.className = "gm-go gm-go-off";
    go.textContent = `Nesting ${Math.min(state.phase.done + 1, state.phase.total)} of ${state.phase.total}…`;
  } else if (state.selectedCount > 0) {
    go.className = "gm-go";
    go.textContent = `Stabilise & nest ${state.selectedCount} clip${state.selectedCount === 1 ? "" : "s"}`;
  } else {
    go.className = "gm-go gm-go-off";
    go.textContent = "Select clips on the timeline";
  }
  const up = $("gmUpdate");
  if (!state.phase && state.selectedNests > 0) {
    up.className = "gm-update";
    up.textContent = `Set ${state.selectedNests} selected nest${state.selectedNests === 1 ? "" : "s"} to ${state.settings.smooth}%`;
  } else {
    up.className = "gm-update gm-hidden";
  }

  const status = $("gmStatus");
  const q = state.queue;
  const total = q.length;
  const done = q.filter(x => x.state === "done").length;
  const running = q.filter(x => x.state === "analysing");
  const waiting = q.filter(x => x.state === "waiting").length;
  const failed = q.filter(x => x.state === "failed" || x.state === "gone" || x.state === "removed");

  if (state.phase) {
    status.className = "gm-status";
    $("gmStatusLine").textContent = `Nesting ${Math.min(state.phase.done + 1, state.phase.total)} of ${state.phase.total}`;
    $("gmStatusSub").textContent = state.phase.name;
    setBar(state.phase.done / state.phase.total);
    actionLinks([]);
  } else if (running.length || waiting) {
    status.className = "gm-status";
    $("gmStatusLine").textContent = `Stabilising · ${done} of ${total} done`;
    if (running.length === 1) {
      $("gmStatusSub").textContent = `Analysing ${running[0].name} · ${mmss(Date.now() - running[0].since)}` + (state.paused ? " · paused after this one" : "");
    } else if (running.length > 1) {
      $("gmStatusSub").textContent = `Analysing ${running.length} nests`;
    } else {
      $("gmStatusSub").textContent = state.paused ? "Paused" : "Starting…";
    }
    setBar(total ? done / total : 0);
    actionLinks([
      [state.paused ? "Resume" : "Pause", () => { state.paused = !state.paused; render(); if (!state.paused) tick(); }],
      ["Restart analysis", restartCurrent]
    ]);
  } else if (total) {
    status.className = "gm-status";
    const warned = q.filter(x => x.state === "done" && x.warn);
    $("gmStatusLine").textContent = failed.length ? `${done} of ${total} stabilised` : `All ${total} stabilised`;
    $("gmStatusSub").textContent = warned.length
      ? `Premiere kept its own settings on ${warned.length}: ${warned.map(x => x.name).slice(0, 3).join(", ")}${warned.length > 3 ? "…" : ""}. Click i and send the log.`
      : failed.length
      ? `${failed.length} couldn't be stabilised: ${failed.map(x => x.name).slice(0, 4).join(", ")}${failed.length > 4 ? "…" : ""}`
      : `Nests are in the "${BIN_NAME}" bin. Set their speed when you're ready.`;
    setBar(1);
    actionLinks([["Clear", () => { state.queue = []; render(); }]]);
  } else if (state.pending) {
    status.className = "gm-status";
    const n = state.pending.length;
    $("gmStatusLine").textContent = `${n} nest${n > 1 ? "s" : ""} still need${n > 1 ? "" : "s"} stabilising`;
    $("gmStatusSub").textContent = `In the "${BIN_NAME}" bin, from an earlier run.`;
    setBar(0);
    actionLinks([
      ["Stabilise them", () => { state.queue = state.pending; state.pending = null; state.paused = false; render(); tick(); }],
      ["Dismiss", () => { state.pending = null; render(); }]
    ]);
  } else {
    status.className = "gm-status gm-hidden";
  }

  const rep = $("gmReport");
  const r = state.report;
  if (!r || state.phase) {
    rep.className = "gm-report gm-hidden";
  } else {
    rep.className = "gm-report";
    rep.innerHTML = "";
    const head = document.createElement("div");
    head.className = "gm-report-head";
    head.textContent = r.updated != null
      ? (r.updated ? `Updated ${r.updated} nest${r.updated === 1 ? "" : "s"} to ${state.settings.smooth}%` : "No nests updated")
      : (r.nested ? `Nested ${r.nested} clip${r.nested === 1 ? "" : "s"}` : "Nothing nested");
    rep.appendChild(head);
    const lines = [].concat(
      r.errors.map(x => x),
      r.gaps,
      r.skipped.map(x => `Skipped ${x}.`),
      r.notes
    );
    lines.slice(0, 30).forEach(text => {
      const d = document.createElement("div");
      d.className = "gm-report-line";
      d.textContent = text;
      rep.appendChild(d);
    });
    if (lines.length > 30) {
      const d = document.createElement("div");
      d.className = "gm-report-line";
      d.textContent = `…and ${lines.length - 30} more (see the log under i).`;
      rep.appendChild(d);
    }
  }
}

async function pollSelection() {
  if (state.busy) return;
  try {
    const project = await getProject();
    const key = project ? guidOf(project) : null;
    if (key !== state.projectKey) {
      state.projectKey = key;
      state.queue = state.queue.filter(q => q.state === "waiting" || q.state === "analysing");
      if (key) setTimeout(scanBin, 500);
    }
    if (state.pollSkip > 0) { state.pollSkip--; return; }
    const seq = project && await project.getActiveSequence();
    const picked = seq ? await selectedVideoItems(seq, true) : [];
    let clips = 0;
    let nests = 0;
    for (const { item } of picked) {
      let isNest = false;
      try {
        const clip = ppro.ClipProjectItem.cast(await item.getProjectItem());
        isNest = !!(clip && await clip.isSequence());
      } catch (e) { /* count as a clip */ }
      if (isNest) nests++; else clips++;
    }
    if (picked.length > 40) state.pollSkip = 2;   // big selections: check every 3 s
    if (clips !== state.selectedCount || nests !== state.selectedNests) {
      state.selectedCount = clips;
      state.selectedNests = nests;
      render();
    }
  } catch (e) {
    if (state.selectedCount || state.selectedNests) { state.selectedCount = 0; state.selectedNests = 0; render(); }
  }
}

function wireUI() {
  buildSeg("size", "gmSize", SIZES, v => setSetting("size", v));
  buildSeg("smooth", "gmSmooth", SMOOTH_PRESETS.map(v => ({ id: v, label: String(v) })), v => setSetting("smooth", v));
  buildSeg("method", "gmMethod", METHODS, v => setSetting("method", v));
  buildSeg("framing", "gmFraming", FRAMINGS, v => setSetting("framing", v));
  buildSeg("audio", "gmAudio", AUDIO, v => setSetting("audio", v));
  buildSeg("queue", "gmQueue", QUEUE, v => { setSetting("queue", v); tick(); });

  const input = $("gmSmoothInput");
  input.addEventListener("change", commitSmoothInput);
  input.addEventListener("blur", commitSmoothInput);
  input.addEventListener("keydown", e => { if (e.key === "Enter") { commitSmoothInput(); try { input.blur(); } catch (x) { /* ignore */ } } });

  $("gmMoreToggle").addEventListener("click", () => {
    const more = $("gmMore");
    const open = more.className.indexOf("gm-hidden") >= 0;
    more.className = open ? "gm-more" : "gm-more gm-hidden";
    $("gmMoreToggle").textContent = open ? "– Fewer settings" : "+ More settings";
  });

  $("gmGo").addEventListener("click", () => { if (!state.phase && state.selectedCount > 0) run(); });
  $("gmUpdate").addEventListener("click", () => { if (!state.phase && state.selectedNests > 0) updateNests(); });

  $("gmDiagToggle").addEventListener("click", () => {
    const d = $("gmDiag");
    const open = d.className.indexOf("gm-hidden") >= 0;
    d.className = open ? "gm-diag" : "gm-diag gm-hidden";
    $("gmDiagToggle").className = open ? "gm-icon gm-icon-on" : "gm-icon";
    paintDiag();
  });
  $("gmDiagCopy").addEventListener("click", async () => {
    const text = state.log.join("\n");
    try { await navigator.clipboard.writeText(text); $("gmDiagCopy").textContent = "Copied"; } catch (e) {
      try { await navigator.clipboard.setContent({ "text/plain": text }); $("gmDiagCopy").textContent = "Copied"; } catch (x) {
        const box = $("gmDiagText");
        box.focus();
        box.select();
        $("gmDiagCopy").textContent = "Press Cmd+C";
      }
    }
    setTimeout(() => { $("gmDiagCopy").textContent = "Copy"; }, 1800);
  });

  $("gmFoot").textContent = `Gimbal ${VERSION}`;
  paintSettings();
  render();
}

/* ----------------------------------------------------------- update check */

/*
 * Once at launch and then every few hours, Gimbal reads a small version file from
 * jordanmansfield.dev. If a newer version exists it shows a quiet notice with a
 * Download button (opens the download page in the browser). Nothing is installed
 * automatically, and if the site can't be reached nothing happens.
 */
const UPDATE_URL = "https://jordanmansfield.dev/downloads/gimbal/version.json";
const UPDATE_EVERY_MS = 6 * 60 * 60 * 1000;
let updateInfo = null;

function newerThan(a, b) {
  const pa = String(a).split(".").map(n => parseInt(n, 10) || 0);
  const pb = String(b).split(".").map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x > y;
  }
  return false;
}

async function checkForUpdate() {
  try {
    const res = await fetch(UPDATE_URL + "?t=" + Date.now(), { cache: "no-store" });
    if (!res.ok) return;
    const info = await res.json();
    if (!info || !info.version || !newerThan(info.version, VERSION)) return;
    let dismissed = null;
    try { dismissed = localStorage.getItem("gimbal.dismissed"); } catch (e) { /* ignore */ }
    if (dismissed === info.version) return;
    updateInfo = info;
    document.getElementById("gmNoticeText").textContent = "Gimbal " + info.version + " is available" + (info.summary ? " · " + info.summary : "");
    document.getElementById("gmNotice").className = "gm-notice";
  } catch (e) {
    // offline or the site can't be reached: stay quiet
  }
}

function wireUpdateNotice() {
  document.getElementById("gmNoticeGet").addEventListener("click", async () => {
    const url = (updateInfo && updateInfo.page) || "https://jordanmansfield.dev/gimbal.html";
    try { await require("uxp").shell.openExternal(url, "Opens the Gimbal download page"); } catch (e) { /* ignore */ }
  });
  document.getElementById("gmNoticeLater").addEventListener("click", () => {
    try { if (updateInfo) localStorage.setItem("gimbal.dismissed", updateInfo.version); } catch (e) { /* ignore */ }
    document.getElementById("gmNotice").className = "gm-notice gm-hidden";
  });
  checkForUpdate();
  setInterval(checkForUpdate, UPDATE_EVERY_MS);
}

function start() {
  try {
    const { entrypoints } = require("uxp");
    entrypoints.setup({ panels: { gimbal: { show() { pollSelection(); }, hide() {} } } });
  } catch (e) { /* older hosts */ }
  wireUI();
  wireUpdateNotice();
  log(`Gimbal ${VERSION} ready`);
  pollSelection();
  setInterval(pollSelection, 1000);
  setInterval(tick, 2000);
  setInterval(() => { if (state.queue.some(q => q.state === "analysing")) render(); }, 1000);
}

if (typeof document !== "undefined" && document.getElementById("gmGo")) start();

if (typeof module !== "undefined" && module.exports) {
  module.exports = { state, run, tick, scanBin, readClip, calibrate, restartCurrent, render, updateNests, pollSelection };
}
