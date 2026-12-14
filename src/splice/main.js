/*
 * Splice: make a run of clips fit an exact length.
 *
 * Select a run of clips on one video track, give Splice a target length, and it
 * takes a frame or two off every clip (or adds them back where there's spare
 * media), closes the run up and lands it on the target to the frame.
 *
 *   - the frames are shared evenly; leftovers go one per clip
 *   - linked audio gets the same trim and the same move as its picture
 *   - nothing outside the run is touched; if something is in the way, Splice
 *     says so instead of overwriting it
 *   - the whole edit is one undo step
 *
 * The sums live in plan.js. This file reads the timeline, draws the panel and
 * makes the edit.
 */

/* global document, localStorage, navigator, setInterval, setTimeout, fetch, SplicePlan */

const ppro = require("premierepro");
const Plan = (typeof SplicePlan !== "undefined") ? SplicePlan : require("./plan.js");

const VERSION = "1.0.0";
const TPS = 254016000000;               // Premiere ticks per second
const STORE_KEY = "splice.settings.v1";
const LINK_KEY = "splice.linkFollows.v1";

const MODES = [
  { id: "type", label: "Type" },
  { id: "inout", label: "In–Out" },
  { id: "markers", label: "Markers" },
  { id: "next", label: "Next clip" }
];
const FROMS = [
  { id: "start", label: "Start" },
  { id: "both", label: "Both" },
  { id: "end", label: "End" }
];
const ANCHORS = [
  { id: "start", label: "Start" },
  { id: "end", label: "End" }
];
const DEFAULTS = { mode: "type", from: "both", anchor: "start", minLen: 12 };

/* ------------------------------------------------------------------ state */

const state = {
  settings: loadSettings(),
  busy: false,
  sig: null,            // what the selection looked like at the last full read
  clipSet: null,        // which clips are in the run (to know when it's a different run)
  run: null,            // the run as read from the timeline (see readRun)
  problem: null,        // why there's no run: "Select clips…"
  typed: null,          // typed / nudged target, in frames
  markerShift: 0,       // ‹ › on the marker pair
  locks: {},            // clip key -> true
  target: null,         // { frames, note } or { error }
  plan: null,
  clash: [],
  report: null,
  log: [],
  drawn: ""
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
/** Whether this Premiere moves linked audio by itself when its picture is edited (learned on the first run). */
function linkFollows() {
  try { return localStorage.getItem(LINK_KEY) === "yes"; } catch (e) { return false; }
}

/* ------------------------------------------------------------------ utils */

function log(msg) {
  const d = new Date();
  const t = [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, "0")).join(":");
  state.log.push(`${t}  ${msg}`);
  if (state.log.length > 600) state.log.splice(0, state.log.length - 600);
  paintDiag();
}

const tt = ticks => ppro.TickTime.createWithTicks(String(Math.round(ticks)));
const tk = t => (t && typeof t.ticksNumber === "number" ? t.ticksNumber : Number(t && t.ticks));
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const guidOf = seq => { try { return seq.guid.toString(); } catch (e) { return seq && seq.name; } };
function idOf(projectItem) {
  if (!projectItem) return null;
  try { if (typeof projectItem.getId === "function") return String(projectItem.getId()); } catch (e) { /* fall through */ }
  return "name:" + projectItem.name;
}

/** Run one undoable Premiere edit. `build` must add its actions synchronously. */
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

/* ---------------------------------------------------- reading the timeline */

async function getProject() {
  return await ppro.Project.getActiveProject();
}

async function selectedVideoItems(sequence) {
  const out = [];
  let walk = false;
  try {
    const sel = await sequence.getSelection();
    const items = (await sel.getTrackItems()) || [];
    for (const item of items) {
      if (!(item instanceof ppro.VideoClipTrackItem)) continue;
      out.push({ item, track: await item.getTrackIndex() });
    }
    if (items.length && !out.length) walk = true;   // selected, but none recognised as video: check the tracks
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

async function trackRows(track) {
  const items = (await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false)) || [];
  const out = [];
  for (const item of items) out.push({ item, s: tk(await item.getStartTime()), e: tk(await item.getEndTime()) });
  out.sort((a, b) => a.s - b.s);
  return out;
}

const mediaCache = {};
/** How long a clip's source is, in ticks (null if Premiere won't say). */
async function mediaTicks(pi, piId) {
  if (piId in mediaCache) return mediaCache[piId];
  let out = null;
  let clip = null;
  try { clip = ppro.ClipProjectItem.cast(pi); } catch (e) { /* ignore */ }
  if (clip) {
    try {
      if (await clip.isSequence()) {
        const inner = await clip.getSequence();
        const v = tk(await inner.getEndTime());
        if (v > 0) out = v;
      }
    } catch (e) { /* not a nest */ }
    if (out == null) {
      try {
        const media = await clip.getMedia();
        if (media) {
          const d = typeof media.getDuration === "function" ? await media.getDuration() : await media.duration;
          const v = tk(d);
          if (v > 0) out = v;
        }
      } catch (e) { /* older Premiere: no media length */ }
    }
  }
  mediaCache[piId] = out;
  return out;
}

/** Spare source either side of what a clip plays, in timeline ticks. */
async function readRooms(c, item) {
  c.speed = 1;
  c.reversed = false;
  try { c.speed = Number(await item.getSpeed()) || 1; } catch (e) { /* ignore */ }
  if (c.speed > 20) c.speed = c.speed / 100;                 // in case a host reports percent
  c.speed = Math.abs(c.speed) || 1;
  try { c.reversed = !!(await item.isSpeedReversed()); } catch (e) { /* ignore */ }
  const repIn = tk(await item.getInPoint());
  const repOut = tk(await item.getOutPoint());
  c.repIn = repIn;
  const dur = c.eT - c.sT;
  const changed = Math.abs(c.speed - 1) > 1e-4;
  // Premiere reports a speed-changed clip's In/Out in "stretched" time (source time / speed); see Dolly 1.0.1.
  const stretched = changed && dur > 0 && Math.abs((repOut - repIn) / dur - 1) < 0.02;
  const inTl = stretched ? repIn : repIn / c.speed;
  const outTl = stretched ? repOut : repOut / c.speed;
  const media = await mediaTicks(c.pi, c.piId);
  if (media == null || !(outTl > inTl)) { c.headT = 0; c.tailT = 0; c.roomKnown = false; return; }
  let head = Math.max(0, inTl);
  let tail = Math.max(0, media / c.speed - outTl);
  if (c.reversed) { const x = head; head = tail; tail = x; }
  c.headT = head;
  c.tailT = tail;
  c.roomKnown = true;
}

/**
 * Read the selected run and everything around it that matters.
 * Returns { problem } or the run: clips in order (in frames), their linked audio,
 * the free room either side, and anything that blocks the edit.
 */
async function readRun(seq) {
  const frame = Number(await seq.getTimebase()) || TPS / 25;
  const F = t => Math.round(t / frame);
  const half = frame / 2;
  const near = (a, b) => Math.abs(a - b) <= half;

  const picked = await selectedVideoItems(seq);
  if (!picked.length) return { problem: "Select a run of clips on the timeline" };
  const tracks = Array.from(new Set(picked.map(p => p.track))).sort((a, b) => a - b);
  if (tracks.length > 1) {
    return { problem: "Select clips on one video track", detail: `This selection is on ${tracks.map(t => "V" + (t + 1)).join(" and ")}. Splice fits one track at a time.` };
  }
  const vTrack = tracks[0];

  const clips = [];
  for (const p of picked) {
    const c = { item: p.item };
    c.name = await p.item.getName();
    c.sT = tk(await p.item.getStartTime());
    c.eT = tk(await p.item.getEndTime());
    c.start = F(c.sT);
    c.end = F(c.eT);
    c.pi = await p.item.getProjectItem();
    c.piId = idOf(c.pi);
    await readRooms(c, p.item);
    c.headRoom = Math.floor(c.headT / frame + 1e-6);
    c.tailRoom = Math.floor(c.tailT / frame + 1e-6);
    c.audio = [];
    clips.push(c);
  }
  clips.sort((a, b) => a.sT - b.sT);
  clips.forEach((c, i) => { c.key = c.piId + "#" + i; });

  const run = {
    seq, guid: guidOf(seq), frame, fps: TPS / frame, vTrack, clips,
    runStart: clips[0].start, runEnd: clips[clips.length - 1].end,
    blocks: [], notes: [], roomAfter: Infinity, roomBefore: clips[0].start,
    nextGap: null, prevGap: clips[0].start
  };
  const a = clips[0].sT;
  const b = clips[clips.length - 1].eT;

  // The video track: anything unselected inside the run blocks it; the neighbours set the room.
  const mine = new Set(clips.map(c => c.item));
  const vRows = await trackRows(await seq.getVideoTrack(vTrack));
  const isMine = r => mine.has(r.item) || clips.some(c => near(c.sT, r.s) && near(c.eT, r.e));
  for (const r of vRows) {
    if (isMine(r)) continue;
    if (r.s < b - half && r.e > a + half) {
      let nm = "a clip";
      try { nm = await r.item.getName(); } catch (e) { /* ignore */ }
      run.blocks.push(`${nm} on V${vTrack + 1} sits inside the run but isn't selected.`);
    } else if (r.s >= b - half) {
      run.roomAfter = Math.min(run.roomAfter, F(r.s) - run.runEnd);
      if (run.nextGap == null) run.nextGap = F(r.s) - run.runEnd;
    } else if (r.e <= a + half) {
      run.roomBefore = Math.min(run.roomBefore, run.runStart - F(r.e));
      run.prevGap = run.runStart - F(r.e);
    }
  }

  // Audio: Premiere's plugin API doesn't say what's linked to what, so Splice works it out.
  //   - audio cut at the same two points as a clip is that clip's audio (the camera's own
  //     sound, or a recorder track synced to it)
  //   - audio from the same source that overlaps its clip but is cut differently (a J or L cut)
  //     rides along: it moves with the picture, and is trimmed only at an end it shares
  // Everything else on those tracks stays put, and is checked for collisions before any edit.
  run.statics = { v: [] , a: {} };
  for (const r of vRows) if (!isMine(r)) run.statics.v.push({ s: F(r.s), e: F(r.e) });
  const nA = await seq.getAudioTrackCount();
  for (let t = 0; t < nA; t++) {
    const rows = await trackRows(await seq.getAudioTrack(t));
    const riders = new Set();
    for (const r of rows) {
      let owner = clips.find(c => near(c.sT, r.s) && near(c.eT, r.e));
      if (!owner) {
        if (r.e <= a + half || r.s >= b - half) continue;
        let id = null;
        try { id = idOf(await r.item.getProjectItem()); } catch (e) { /* ignore */ }
        const over = clips.filter(c => c.piId === id && r.s < c.eT - half && r.e > c.sT + half);
        if (over.length === 1) owner = over[0];
        else if (over.length > 1) run.notes.push(`${over[0].name}: one piece of its audio on A${t + 1} runs under ${over.length} of the clips, so it stays where it is.`);
      }
      if (!owner) continue;
      owner.audio.push({ item: r.item, track: t, sT: r.s, eT: r.e, s: F(r.s), e: F(r.e), sA: near(owner.sT, r.s), eA: near(owner.eT, r.e) });
      riders.add(r);
    }
    if (!riders.size) continue;
    let first = Infinity;
    let last = -Infinity;
    for (const r of riders) { first = Math.min(first, r.s); last = Math.max(last, r.e); }
    run.statics.a[t] = [];
    for (const r of rows) {
      if (riders.has(r)) continue;
      run.statics.a[t].push({ s: F(r.s), e: F(r.e) });
      if (r.s >= last - half) run.roomAfter = Math.min(run.roomAfter, F(r.s) - F(last));
      else if (r.e <= first + half) run.roomBefore = Math.min(run.roomBefore, F(first) - F(r.e));
    }
  }
  const unknown = clips.filter(c => !c.roomKnown).length;
  if (unknown) run.unknownRooms = unknown;
  run.roomAfter = Math.max(0, run.roomAfter);
  run.roomBefore = Math.max(0, run.roomBefore);
  return run;
}

/** How far a clip's kept frames move (its audio moves the same distance to stay in sync). */
function shiftOf(p) {
  return (p.newStart + Math.max(-p.cutHead, 0)) - (p.start + Math.max(p.cutHead, 0));
}
/** Where a clip's audio ends up: an end it shares with the picture follows the picture's trim; any other end just moves. */
function audioAfter(au, p) {
  const by = shiftOf(p);
  return { s: au.sA ? p.newStart : au.s + by, e: au.eA ? p.newEnd : au.e + by };
}

/**
 * Walk through the edits on paper, track by track, and report anything that would land on
 * something else, at the end or on the way. Returns a list of problems (empty = safe).
 */
function rehearse(run, plan, ops) {
  const tracks = {};
  const lane = (k, name) => (tracks[k] || (tracks[k] = { name, items: [] }));
  const v = lane("v", "V" + (run.vTrack + 1));
  run.statics.v.forEach(x => v.items.push({ s: x.s, e: x.e, fixed: true }));
  const live = run.clips.map((c, i) => {
    const me = { s: c.start, e: c.end, name: c.name, parts: [] };
    v.items.push(me);
    c.audio.forEach(au => {
      const l = lane("a" + au.track, "A" + (au.track + 1));
      const part = { s: au.s, e: au.e, name: c.name + " audio", sA: au.sA, eA: au.eA };
      l.items.push(part);
      me.parts.push(part);
    });
    return me;
  });
  Object.keys(run.statics.a).forEach(t => { const l = lane("a" + t, "A" + (Number(t) + 1)); run.statics.a[t].forEach(x => l.items.push({ s: x.s, e: x.e, fixed: true })); });
  const problems = [];
  const seen = {};
  const check = () => {
    for (const k of Object.keys(tracks)) {
      const items = tracks[k].items.slice().sort((x, y) => x.s - y.s);
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (!it.fixed && it.e <= it.s && !seen[it.name + "0"]) { seen[it.name + "0"] = 1; problems.push(`${it.name} would be trimmed to nothing.`); }
        if (!it.fixed && it.s < 0 && !seen[it.name + "<"]) { seen[it.name + "<"] = 1; problems.push(`${it.name} would start before the sequence does.`); }
        if (!i) continue;
        const pr = items[i - 1];
        if (pr.e > it.s && !(pr.fixed && it.fixed)) {
          const who = (it.fixed ? pr : it).name;
          if (!seen[who + k]) { seen[who + k] = 1; problems.push(`${who} would run into ${it.fixed || pr.fixed ? "another clip" : (it.fixed ? it : pr).name} on ${tracks[k].name}.`); }
        }
      }
    }
  };
  check();                 // anything already touching before the edit isn't Splice's doing
  problems.length = 0;
  for (const op of ops) {
    const me = live[op.i];
    const all = [me].concat(me.parts);
    for (const it of all) {
      const isAudio = it !== me;
      if (op.op === "start") { if (!isAudio || it.sA) it.s += op.by; }
      else if (op.op === "end") { if (!isAudio || it.eA) it.e += op.by; }
      else { it.s += op.by; it.e += op.by; }
    }
    check();
  }
  return problems;
}

/** A cheap fingerprint of what's selected and what the target hangs off, to spot changes without a full read. */
async function quickSig(seq) {
  const picked = await selectedVideoItems(seq);
  const parts = [guidOf(seq), state.settings.mode];
  for (const p of picked) parts.push(p.track + ":" + tk(await p.item.getStartTime()) + "-" + tk(await p.item.getEndTime()));
  if (picked.length && state.settings.mode === "inout") {
    try { parts.push("io" + tk(await seq.getInPoint()) + "-" + tk(await seq.getOutPoint())); } catch (e) { /* ignore */ }
  }
  if (picked.length && state.settings.mode === "markers") {
    try { parts.push("mk" + (await readMarkers(seq, 1)).map(m => m.t).join(",")); } catch (e) { /* ignore */ }
  }
  return parts.join("|");
}

async function readMarkers(seq, frame) {
  const owner = await ppro.Markers.getMarkers(seq);
  const list = (await owner.getMarkers()) || [];
  const out = [];
  for (const m of list) {
    const t = tk(await m.getStart());
    let name = "";
    try { name = String((await m.getName()) || ""); } catch (e) { /* ignore */ }
    out.push({ t, f: Math.round(t / frame), name });
  }
  out.sort((x, y) => x.t - y.t);
  return out;
}

/* --------------------------------------------------------------- target */

/** Work out the target length from the chosen source. Returns { frames, note } or { error }. */
async function readTarget(run) {
  const s = state.settings;
  const fps = run.fps;
  const span = run.runEnd - run.runStart;
  const edge = s.anchor === "start" ? run.runStart : run.runEnd;
  const offNote = (point, what) => {
    const d = edge - point;
    if (!d) return "";
    return ` · run ${s.anchor === "start" ? "starts" : "ends"} ${Plan.short(Math.abs(d), fps).slice(1)} ${d > 0 ? "after" : "before"} ${what}`;
  };

  if (s.mode === "type") {
    if (state.typed == null) return { frames: span, unset: true, note: "Type a length, or nudge it" };
    return { frames: state.typed, note: "" };
  }
  if (s.mode === "inout") {
    let i = 0;
    let o = 0;
    try { i = Math.round(tk(await run.seq.getInPoint()) / run.frame); o = Math.round(tk(await run.seq.getOutPoint()) / run.frame); } catch (e) { return { error: "Couldn't read the sequence In and Out" }; }
    if (!(o > i)) return { error: "Set an In and an Out point on the sequence" };
    return { frames: o - i, note: `In ${Plan.tc(i, fps)} → Out ${Plan.tc(o, fps)}` + offNote(s.anchor === "start" ? i : o, s.anchor === "start" ? "the In" : "the Out") };
  }
  if (s.mode === "markers") {
    let ms = [];
    try { ms = await readMarkers(run.seq, run.frame); } catch (e) { return { error: "Couldn't read the sequence markers" }; }
    if (ms.length < 2) return { error: "Add two markers to the sequence" };
    // Start from the pair whose first marker is nearest the run's start (or whose second is nearest its end).
    let best = 0;
    let bestD = Infinity;
    for (let k = 0; k < ms.length - 1; k++) {
      const d = Math.abs((s.anchor === "start" ? ms[k].f : ms[k + 1].f) - edge);
      if (d < bestD) { bestD = d; best = k; }
    }
    const k = Math.max(0, Math.min(ms.length - 2, best + state.markerShift));
    state.markerShift = k - best;
    const m1 = ms[k];
    const m2 = ms[k + 1];
    const nm = m => (m.name ? `“${m.name}” ` : "") + Plan.tc(m.f, fps);
    return {
      frames: m2.f - m1.f, pair: true, canPrev: k > 0, canNext: k < ms.length - 2,
      note: `${nm(m1)} → ${nm(m2)}` + offNote(s.anchor === "start" ? m1.f : m2.f, "the marker")
    };
  }
  // next: fill up to the neighbouring clip on the same video track
  if (s.anchor === "start") {
    if (run.nextGap == null) return { error: `No clip after the run on V${run.vTrack + 1}` };
    return { frames: span + run.nextGap, note: run.nextGap ? `Gap of ${Plan.short(run.nextGap, fps).slice(1)} before the next clip` : "The run already meets the next clip" };
  }
  return { frames: span + run.prevGap, note: run.prevGap ? `Gap of ${Plan.short(run.prevGap, fps).slice(1)} after the clip before` : "The run already meets the clip before" };
}

function makePlan(run, frames) {
  const s = state.settings;
  return Plan.build({
    clips: run.clips.map(c => ({ start: c.start, end: c.end, headRoom: c.headRoom, tailRoom: c.tailRoom, locked: !!state.locks[c.key] })),
    target: frames, from: s.from, anchor: s.anchor, minLen: s.minLen,
    roomAfter: run.roomAfter, roomBefore: run.roomBefore
  });
}

/** The shortest and longest the run can go with the current settings (for the slider). */
function limits(run) {
  const lo = makePlan(run, 0).total;
  const hi = makePlan(run, (run.runEnd - run.runStart) + 100000).total;
  return { lo, hi };
}

async function refresh(force) {
  const project = await getProject();
  const seq = project && await project.getActiveSequence();
  if (!seq) {
    state.run = null; state.plan = null; state.problem = { problem: "Open a sequence" }; state.sig = null;
    return;
  }
  const sig = await quickSig(seq);
  if (force || sig !== state.sig) {
    if (sig !== state.sig && !state.justApplied) state.report = null;   // the timeline has moved on from the last report
    state.justApplied = false;
    const run = await readRun(seq);
    state.sig = sig;
    if (run.problem) {
      state.run = null; state.plan = null; state.problem = run; state.clipSet = null;
      return;
    }
    const set = run.guid + "/" + run.vTrack + "/" + run.clips.map(c => c.piId).join(",");
    if (set !== state.clipSet) {       // a different run: start clean
      state.clipSet = set;
      state.typed = null;
      state.markerShift = 0;
      state.locks = {};
      state.report = null;
    }
    state.run = run;
    state.problem = null;
  }
  if (!state.run) return;
  state.target = await readTarget(state.run);
  state.plan = state.target.error ? null : makePlan(state.run, state.target.frames);
  state.clash = (state.plan && state.plan.changed && !state.run.blocks.length) ? rehearse(state.run, state.plan, Plan.ops(state.plan)) : [];
}

/* ------------------------------------------------------------------ apply */

async function apply() {
  if (state.busy) return;
  state.busy = true;
  state.report = null;
  try {
    const project = await getProject();
    await refresh(true);                    // always work from the timeline as it is right now
    const run = state.run;
    const plan = state.plan;
    if (!run || !plan) throw new Error((state.problem && state.problem.problem) || (state.target && state.target.error) || "Nothing to do.");
    if (run.blocks.length) throw new Error(run.blocks[0]);
    if (state.clash.length) throw new Error(state.clash[0]);
    if (!plan.changed) throw new Error("The run is already that length.");

    const fps = run.fps;
    const follows = linkFollows();
    log(`— Splice ${VERSION}: ${plural(run.clips.length, "clip")} on V${run.vTrack + 1} of "${run.seq.name}", ` +
      `${Plan.tc(plan.current, fps)} → ${Plan.tc(plan.total, fps)} (asked ${Plan.tc(plan.target, fps)}), from ${plan.from}, fixed ${plan.anchor}, min ${plan.minLen}f` +
      `${follows ? ", linked audio follows" : ""}`);
    run.clips.forEach((c, i) => {
      const p = plan.clips[i];
      log(`  ${c.name}: ${p.start}–${p.end} → ${p.newStart}–${p.newEnd}, head ${-p.cutHead}, tail ${-p.cutTail}` +
        `${p.locked ? " (locked)" : ""}, room ${c.roomKnown ? c.headRoom + "/" + c.tailRoom : "?"}, audio ${c.audio.map(x => "A" + (x.track + 1) + (x.sA && x.eA ? "" : "~")).join(",") || "none"}`);
    });

    const ops = Plan.ops(plan);
    const T = f => tt(f * run.frame);
    // Premiere only lets edits be created inside a locked transaction, so the list is built there.
    let made = 0;
    tx(project, `Splice: fit ${plural(run.clips.length, "clip")}`, ca => {
      for (const op of ops) {
        const c = run.clips[op.i];
        // Each edge is given as "where it is now, plus so many frames": Premiere measures every
        // edit in a transaction from the clip's position before the transaction began.
        const items = [{ item: c.item, sT: c.sT, eT: c.eT, sA: true, eA: true }].concat(follows ? [] : c.audio);
        for (const it of items) {
          let act = null;
          if (op.op === "start") { if (it.sA) act = it.item.createSetStartAction(tt(it.sT + op.by * run.frame)); }
          else if (op.op === "end") { if (it.eA) act = it.item.createSetEndAction(tt(it.eT + op.by * run.frame)); }
          else act = it.item.createMoveAction(T(op.by));
          if (act) { ca.addAction(act); made++; }
        }
      }
    });
    log(`  ${made} edits in one undo step`);

    const check = await verify(run, plan);
    const lines = [];
    if (plan.gaps) lines.push(`Closed ${Plan.short(plan.gaps, fps).slice(1)} of gaps.`);
    missLines(plan, fps).forEach(l => lines.push(l));
    run.notes.forEach(l => lines.push(l));
    if (check.bad.length) {
      if (check.learned) {
        lines.unshift("This Premiere moves linked audio by itself, so the audio went too far. Press Cmd+Z, then click the button again: Splice has adjusted.");
      } else {
        lines.unshift(`Premiere didn't put ${plural(check.bad.length, "clip")} where Splice asked (${check.bad.slice(0, 3).join(", ")}${check.bad.length > 3 ? "…" : ""}). Press Cmd+Z to undo, then send me the log (i → Copy).`);
      }
      state.report = { head: "Something didn't land right", lines, bad: true };
    } else {
      if (check.headOff) lines.push(`Premiere took the start trims from the end of ${plural(check.headOff, "clip")} instead. The lengths are right.`);
      lines.push("Check any transitions in the run. Cmd+Z undoes the whole thing.");
      state.report = { head: `${plural(run.clips.length, "clip")} now ${Plan.tc(plan.total, fps)} (was ${Plan.tc(plan.current, fps)})`, lines };
    }
    log(`  ${state.report.head}${check.bad.length ? ": " + check.bad.join("; ") : ""}`);
  } catch (e) {
    log(`failed: ${e.message}`);
    state.report = { head: "Nothing was changed", lines: [e.message], bad: true };
  } finally {
    state.busy = false;
    state.justApplied = true;
    try { state.sig = await quickSig(await (await getProject()).getActiveSequence()); } catch (e) { state.sig = null; }
    try { await refresh(true); } catch (e) { /* ignore */ }
    render();
  }
}

/** Read the timeline back and check every clip, and its audio, is where the plan put it. */
async function verify(run, plan) {
  const frame = run.frame;
  const half = frame / 2;
  const near = (a, b) => Math.abs(a - b) <= half;
  const out = { bad: [], headOff: 0, learned: false };
  const vRows = await trackRows(await run.seq.getVideoTrack(run.vTrack));
  const aRows = {};
  let audioDouble = 0;
  let audioBad = 0;
  for (let i = 0; i < run.clips.length; i++) {
    const c = run.clips[i];
    const p = plan.clips[i];
    const s = p.newStart * frame;
    const e = p.newEnd * frame;
    let hit = null;
    for (const r of vRows) {
      if (!near(r.s, s) || !near(r.e, e)) continue;
      let id = null;
      try { id = idOf(await r.item.getProjectItem()); } catch (x) { /* ignore */ }
      if (id === c.piId) { hit = r; break; }
    }
    if (!hit) { out.bad.push(c.name); continue; }
    try { c.nowIn = tk(await hit.item.getInPoint()); } catch (x) { /* ignore */ }
    if (p.cutHead !== 0) {
      try {
        const moved = c.nowIn - c.repIn;
        if (Math.abs(moved) < half && Math.abs(p.cutHead) >= 1) out.headOff++;
      } catch (x) { /* ignore */ }
    }
    for (const au of c.audio) {
      if (!aRows[au.track]) aRows[au.track] = await trackRows(await run.seq.getAudioTrack(au.track));
      const want = audioAfter(au, p);
      const ws = want.s * frame;
      const we = want.e * frame;
      const ok = aRows[au.track].some(r => near(r.s, ws) && near(r.e, we));
      if (ok) continue;
      audioBad++;
      // Changed twice as much as asked? Then Premiere had already edited it along with its picture.
      const ds = ws - au.s * frame;
      const de = we - au.e * frame;
      if ((ds || de) && aRows[au.track].some(r => near(r.s, ws + ds) && near(r.e, we + de))) audioDouble++;
      out.bad.push(`${c.name} audio`);
    }
  }
  log("  read back: " + run.clips.map((c, i) => `${c.name} in ${c.repIn}→${c.nowIn}`).slice(0, 6).join("; "));
  if (audioBad && audioDouble && audioDouble >= audioBad / 2 && !linkFollows()) {
    try { localStorage.setItem(LINK_KEY, "yes"); out.learned = true; } catch (e) { /* ignore */ }
    log("  linked audio moved with its picture: remembered for next time");
  }
  return out;
}

function missLines(plan, fps) {
  const out = [];
  const len = f => Plan.short(f, fps).slice(1);
  if (plan.stuck) out.push(`Still ${len(plan.stuck)} over: every unlocked clip is at the ${plan.minLen}-frame minimum.`);
  if (plan.noMedia) out.push(`Falls ${len(plan.noMedia)} short: the clips have no more spare media${plan.from === "both" ? "" : " at that end"}.`);
  if (plan.noRoom) out.push(`Falls ${len(plan.noRoom)} short: ${plan.anchor === "start" ? "the next clip is" : "the clip before is"} in the way.`);
  return out;
}

/* ---------------------------------------------------------------------- UI */

const $ = id => document.getElementById(id);
const segs = {};

function buildSeg(key, containerId, options, onPick) {
  const box = $(containerId);
  box.innerHTML = "";
  segs[key] = options.map(opt => {
    const d = document.createElement("div");
    d.className = "sp-opt";
    d.textContent = opt.label;
    d.addEventListener("click", () => onPick(opt.id));
    box.appendChild(d);
    return { id: opt.id, node: d };
  });
}
function paintSeg(key, value) {
  (segs[key] || []).forEach(o => { o.node.className = "sp-opt" + (String(o.id) === String(value) ? " sp-opt-on" : ""); });
}

async function setSetting(k, v) {
  state.settings[k] = v;
  saveSettings();
  state.report = null;
  await update(k === "mode");
}

/** Re-read what's needed and redraw. */
async function update(force) {
  if (state.busy) return;
  try { await refresh(!!force); } catch (e) { log(`read failed: ${e.message}`); }
  render();
}

function setTyped(frames) {
  state.typed = Math.max(1, Math.round(frames));
  state.report = null;
  if (state.settings.mode !== "type") { state.settings.mode = "type"; saveSettings(); }
  update(false);
}

function nudge(frames) {
  if (!state.run) return;
  const base = (state.plan && state.target && !state.target.unset) ? state.target.frames : (state.run.runEnd - state.run.runStart);
  setTyped(base + frames);
}

function commitTyped() {
  const run = state.run;
  const v = Plan.parse($("spTargetInput").value, run ? run.fps : 25);
  if (v != null && v > 0) setTyped(v);
  else render(true);
}

function commitMin() {
  const v = parseInt($("spMinInput").value, 10);
  if (isFinite(v) && v >= 1 && v <= 10000) setSetting("minLen", v);
  else render(true);
}

function paintDiag() {
  if (typeof document === "undefined") return;
  const box = $("spDiagText");
  if (!box || $("spDiag").className.indexOf("sp-hidden") >= 0) return;
  box.value = state.log.join("\n");
  try { box.scrollTop = box.scrollHeight; } catch (e) { /* ignore */ }
}

function show(id, on, cls) { $(id).className = on ? cls : cls + " sp-hidden"; }

function clipLine(p, fps) {
  if (p.locked) return "locked";
  const bits = [];
  const word = v => (v > 0 ? "−" + v : "+" + (-v));
  if (p.cutHead) bits.push(word(p.cutHead) + " start");
  if (p.cutTail) bits.push(word(p.cutTail) + " end");
  if (!bits.length) return "no change";
  return bits.join(" · ");
}

function render(forceInputs) {
  if (typeof document === "undefined" || !$("spGo")) return;
  const s = state.settings;
  const run = state.run;
  const plan = state.plan;
  const tgt = state.target;
  const fps = run ? run.fps : 25;

  paintSeg("mode", s.mode);
  paintSeg("from", s.from);
  paintSeg("anchor", s.anchor);
  const minInput = $("spMinInput");
  if (forceInputs || document.activeElement !== minInput) minInput.value = String(s.minLen);

  // headline
  if (!run) {
    $("spCount").textContent = "No run selected";
    $("spNow").textContent = "–";
    $("spTarget").textContent = "–";
    $("spDelta").textContent = "";
  } else {
    const aTracks = Array.from(new Set([].concat(...run.clips.map(c => c.audio.map(x => x.track))))).sort((x, y) => x - y);
    $("spCount").textContent = `${plural(run.clips.length, "clip")} on V${run.vTrack + 1}` + (aTracks.length ? ` · audio on ${aTracks.map(t => "A" + (t + 1)).join(", ")}` : " · no audio") + (plan && plan.gaps ? ` · ${Plan.short(plan.gaps, fps).slice(1)} of gaps` : "");
    $("spNow").textContent = Plan.tc(run.runEnd - run.runStart, fps);
    if (plan && !tgt.unset) {
      $("spTarget").textContent = Plan.tc(plan.target, fps);
      const d = plan.target - plan.current;
      $("spDelta").textContent = d ? Plan.short(d, fps).replace("-", "−") + ` (${d > 0 ? "+" : "−"}${Math.abs(d)} frames)` : "same length";
    } else {
      $("spTarget").textContent = "–";
      $("spDelta").textContent = "";
    }
  }

  // target source
  show("spTypeRow", s.mode === "type", "sp-row sp-type");
  const input = $("spTargetInput");
  if (forceInputs || document.activeElement !== input) input.value = (run && state.typed != null) ? Plan.tc(state.typed, fps) : "";
  show("spPair", !!(run && tgt && tgt.pair), "sp-row sp-pair");
  $("spPrev").className = "sp-step" + (tgt && tgt.canPrev ? "" : " sp-step-off");
  $("spNext").className = "sp-step" + (tgt && tgt.canNext ? "" : " sp-step-off");
  const note = !run ? "" : (tgt && (tgt.error || tgt.note)) || "";
  $("spTargetNote").textContent = note;
  show("spTargetNote", !!note, "sp-sub");

  // slider
  const slider = $("spSlider");
  let lim = null;
  if (run && !run.blocks.length) lim = limits(run);
  if (lim) {     // a workable range around the run as it is, not everything the media would allow
    const span = run.runEnd - run.runStart;
    lim.lo = Math.max(lim.lo, Math.round(span * 0.5));
    lim.hi = Math.min(lim.hi, Math.round(span * 1.5));
  }
  if (lim && lim.hi > lim.lo) {
    show("spSliderRow", true, "sp-slider-row");
    try {
      slider.min = String(lim.lo);
      slider.max = String(lim.hi);
      if (forceInputs || document.activeElement !== slider) slider.value = String(plan ? plan.total : run.runEnd - run.runStart);
    } catch (e) { /* ignore */ }
    $("spSliderLo").textContent = Plan.tc(lim.lo, fps);
    $("spSliderHi").textContent = Plan.tc(lim.hi, fps);
  } else show("spSliderRow", false, "sp-slider-row");

  // preview
  const list = $("spList");
  const key = JSON.stringify([run && run.clips.map(c => [c.key, c.name]), plan && plan.clips.map(p => [p.cutHead, p.cutTail, p.newLen, p.locked]), fps]);
  if (key !== state.drawn) {
    state.drawn = key;
    list.innerHTML = "";
    if (run && plan) {
      run.clips.forEach((c, i) => {
        const p = plan.clips[i];
        const row = document.createElement("div");
        row.className = "sp-clip" + (p.locked ? " sp-clip-locked" : "");
        const lock = document.createElement("div");
        lock.className = "sp-lock" + (p.locked ? " sp-lock-on" : "");
        lock.title = p.locked ? "Locked: click to let Splice trim this clip" : "Click to lock this clip so it's left alone";
        lock.addEventListener("click", () => {
          if (state.locks[c.key]) delete state.locks[c.key]; else state.locks[c.key] = true;
          state.report = null;
          update(false);
        });
        const name = document.createElement("div");
        name.className = "sp-clip-name";
        name.textContent = String(c.name || "clip").replace(/\.[A-Za-z0-9]{2,5}$/, "");
        name.title = c.name;
        const what = document.createElement("div");
        what.className = "sp-clip-what" + (p.cutHead || p.cutTail ? " sp-clip-hit" : "");
        what.textContent = clipLine(p, fps);
        const len = document.createElement("div");
        len.className = "sp-clip-len";
        len.textContent = p.newLen === p.len ? `${p.len}f` : `${p.len} → ${p.newLen}f`;
        row.appendChild(lock); row.appendChild(name); row.appendChild(what); row.appendChild(len);
        list.appendChild(row);
      });
    }
  }
  show("spPreview", !!(run && plan), "sp-section");

  // warnings
  const warn = [];
  if (!run && state.problem && state.problem.detail) warn.push(state.problem.detail);
  if (run) run.blocks.forEach(b => warn.push(b));
  if (run && state.clash) state.clash.forEach(b => warn.push(b));
  if (run && plan && !tgt.unset) missLines(plan, fps).forEach(l => warn.push(l));
  if (run && run.unknownRooms && plan && plan.target > plan.clipTotal) warn.push(`Premiere won't say how much spare media ${plural(run.unknownRooms, "clip")} ${run.unknownRooms === 1 ? "has" : "have"}, so ${run.unknownRooms === 1 ? "it isn't" : "they aren't"} lengthened.`);
  if (run) run.notes.forEach(n => warn.push(n));
  const wbox = $("spWarn");
  wbox.innerHTML = "";
  warn.forEach(w => { const d = document.createElement("div"); d.className = "sp-warn-line"; d.textContent = w; wbox.appendChild(d); });
  show("spWarn", warn.length > 0, "sp-warn");

  // button
  const go = $("spGo");
  let label = "";
  let on = false;
  if (state.busy) label = "Working…";
  else if (!run) label = (state.problem && state.problem.problem) || "Select a run of clips on the timeline";
  else if (run.blocks.length || (state.clash && state.clash.length && !(tgt && (tgt.error || tgt.unset)))) label = "Something is in the way";
  else if (tgt && tgt.error) label = tgt.error;
  else if (tgt && tgt.unset) label = "Set a target length";
  else if (!plan.changed) label = plan.miss ? "Can't get any closer" : `Already ${Plan.tc(plan.total, fps)}`;
  else {
    on = true;
    const verb = plan.total < plan.current ? "Trim" : (plan.total > plan.current ? "Extend" : "Close up");
    label = `${verb} ${plural(run.clips.length, "clip")} to ${Plan.tc(plan.total, fps)}` + (plan.miss ? " (closest)" : "");
  }
  go.textContent = label;
  go.className = on ? "sp-go" : "sp-go sp-go-off";
  state.canGo = on;

  // report
  const rep = $("spReport");
  rep.innerHTML = "";
  if (state.report) {
    const h = document.createElement("div");
    h.className = "sp-report-head";
    h.textContent = state.report.head;
    rep.appendChild(h);
    state.report.lines.forEach(l => { const d = document.createElement("div"); d.className = "sp-report-line"; d.textContent = l; rep.appendChild(d); });
  }
  show("spReport", !!state.report, "sp-report");
}

let polling = false;
async function poll() {
  if (polling || state.busy) return;
  polling = true;
  try {
    const before = state.sig;
    await refresh(false);
    if (state.sig !== before || state.settings.mode !== "type") render();
  } catch (e) {
    /* Premiere busy: try again next time */
  } finally { polling = false; }
}

function wireUI() {
  buildSeg("mode", "spMode", MODES, v => setSetting("mode", v));
  buildSeg("from", "spFrom", FROMS, v => setSetting("from", v));
  buildSeg("anchor", "spAnchor", ANCHORS, v => setSetting("anchor", v));

  const input = $("spTargetInput");
  input.addEventListener("change", commitTyped);
  input.addEventListener("keydown", e => { if (e.key === "Enter") { commitTyped(); try { input.blur(); } catch (x) { /* ignore */ } } });
  const min = $("spMinInput");
  min.addEventListener("change", commitMin);
  min.addEventListener("keydown", e => { if (e.key === "Enter") { commitMin(); try { min.blur(); } catch (x) { /* ignore */ } } });

  [["spM1s", -1, true], ["spM1f", -1, false], ["spP1f", 1, false], ["spP1s", 1, true]].forEach(([id, n, sec]) => {
    $(id).addEventListener("click", () => nudge(sec ? n * Math.round(state.run ? state.run.fps : 25) : n));
  });
  const slider = $("spSlider");
  const slide = () => { const v = parseInt(slider.value, 10); if (isFinite(v) && state.run) setTyped(v); };
  slider.addEventListener("input", slide);
  slider.addEventListener("change", slide);

  $("spPrev").addEventListener("click", () => { state.markerShift--; state.report = null; update(false); });
  $("spNext").addEventListener("click", () => { state.markerShift++; state.report = null; update(false); });

  $("spMoreToggle").addEventListener("click", () => {
    const more = $("spMore");
    const open = more.className.indexOf("sp-hidden") >= 0;
    more.className = open ? "sp-more" : "sp-more sp-hidden";
    $("spMoreToggle").textContent = open ? "– Fewer settings" : "+ More settings";
  });

  $("spGo").addEventListener("click", () => { if (state.canGo && !state.busy) apply(); });

  $("spDiagToggle").addEventListener("click", () => {
    const d = $("spDiag");
    const open = d.className.indexOf("sp-hidden") >= 0;
    d.className = open ? "sp-diag" : "sp-diag sp-hidden";
    $("spDiagToggle").className = open ? "sp-icon sp-icon-on" : "sp-icon";
    paintDiag();
  });
  $("spDiagCopy").addEventListener("click", async () => {
    const text = state.log.join("\n");
    try { await navigator.clipboard.writeText(text); $("spDiagCopy").textContent = "Copied"; } catch (e) {
      try { await navigator.clipboard.setContent({ "text/plain": text }); $("spDiagCopy").textContent = "Copied"; } catch (x) {
        const box = $("spDiagText");
        box.focus();
        box.select();
        $("spDiagCopy").textContent = "Press Cmd+C";
      }
    }
    setTimeout(() => { $("spDiagCopy").textContent = "Copy"; }, 1800);
  });

  $("spFoot").textContent = `Splice ${VERSION}`;
  render(true);
}

/* ----------------------------------------------------------- update check */

/*
 * Once at launch and then every few hours, Splice reads a small version file from
 * jordanmansfield.dev. If a newer version exists it shows a quiet notice with a
 * Download button (opens the download page in the browser). Nothing is installed
 * automatically, and if the site can't be reached nothing happens.
 */
const UPDATE_URL = "https://jordanmansfield.dev/downloads/splice/version.json";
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
    try { dismissed = localStorage.getItem("splice.dismissed"); } catch (e) { /* ignore */ }
    if (dismissed === info.version) return;
    updateInfo = info;
    $("spNoticeText").textContent = "Splice " + info.version + " is available" + (info.summary ? " · " + info.summary : "");
    $("spNotice").className = "sp-notice";
  } catch (e) {
    // offline or the site can't be reached: stay quiet
  }
}

function wireUpdateNotice() {
  $("spNoticeGet").addEventListener("click", async () => {
    const url = (updateInfo && updateInfo.page) || "https://jordanmansfield.dev/splice.html";
    try { await require("uxp").shell.openExternal(url, "Opens the Splice download page"); } catch (e) { /* ignore */ }
  });
  $("spNoticeLater").addEventListener("click", () => {
    try { if (updateInfo) localStorage.setItem("splice.dismissed", updateInfo.version); } catch (e) { /* ignore */ }
    $("spNotice").className = "sp-notice sp-hidden";
  });
  checkForUpdate();
  setInterval(checkForUpdate, UPDATE_EVERY_MS);
}

function start() {
  try {
    const { entrypoints } = require("uxp");
    entrypoints.setup({ panels: { splice: { show() { poll(); }, hide() {} } } });
  } catch (e) { /* older hosts */ }
  wireUI();
  wireUpdateNotice();
  log(`Splice ${VERSION} ready`);
  poll();
  setInterval(poll, 1000);
}

if (typeof document !== "undefined" && document.getElementById("spGo")) start();

if (typeof module !== "undefined" && module.exports) {
  module.exports = { state, refresh, apply, render, readRun, makePlan, limits, VERSION };
}
