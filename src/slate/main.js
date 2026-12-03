/*
 * Slate — one-click audio sync for Premiere Pro.
 *
 * Premiere's own Synchronize only takes one clip per track, and plugins can't
 * press it for you. So Slate does the syncing itself: select every clip (all
 * cameras, all recorders, as many clips per track as you like), click Sync, and
 * the Slate Helper app listens to each clip's audio, finds where it sits against
 * the reference recording, and Slate slides the clips into place on the tracks
 * they're already on.
 *
 *   - The reference track stays put. By default that's the audio-only track with
 *     the most recorded time (your recorder); you can pick another.
 *   - A clip that matches no reference clip can still sync through another camera
 *     that does (C syncs to B, B syncs to the recorder).
 *   - Clips with no confident match are left exactly where they are, and listed.
 *   - Nothing gets overwritten: a clip whose synced spot is already taken stays
 *     put and is listed instead.
 */

const ppro = require("premierepro");
const Plan = (typeof window !== "undefined" && window.SlatePlan) || globalThis.SlatePlan;   // from plan.js

const VERSION = "1.0.0";
const TPS = 254016000000;
const HELPER_URLS = ["ws://127.0.0.1:51851", "ws://localhost:51851"];
const HELPER_PAGE = "https://jordanmansfield.dev/slate";
const UPDATE_URL = "https://jordanmansfield.dev/downloads/slate/version.json";

const state = {
  busy: false,
  visible: true,
  groups: [],
  skipped: [],
  lanes: [],
  autoRef: null,
  ref: "auto",           // "auto" or a lane id like "A3"
  signature: "",
  job: null,
  lastReport: [],
};

/* ------------------------------------------------------------------ utils */

function $(id) { return document.getElementById(id); }
function toggleClass(node, cls, on) { if (on) node.classList.add(cls); else node.classList.remove(cls); }
function storeGet(key) { try { return window.localStorage.getItem(key); } catch (e) { return null; } }
function storeSet(key, v) { try { window.localStorage.setItem(key, v); } catch (e) {} }
function logError(where, err) { console.error("[Slate] " + where, err); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function ticksOf(t) { if (!t) return 0; if (typeof t.ticksNumber === "number") return t.ticksNumber; return Number(t.ticks) || 0; }
function plural(n, one, many) { return n + " " + (n === 1 ? one : many || one + "s"); }

function tickTime(n) {
  const v = Math.round(n);
  try { return ppro.TickTime.createWithTicks(String(v)); }
  catch (e) { return ppro.TickTime.createWithSeconds(v / TPS); }
}

function fmtDur(ticks) {
  const s = Math.round(Math.abs(ticks) / TPS);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(ss).padStart(2, "0");
}
function fmtShift(ticks) {
  const s = ticks / TPS;
  const sign = s < 0 ? "−" : "+";
  const a = Math.abs(s);
  if (a < 60) return sign + a.toFixed(2) + "s";
  return sign + fmtDur(ticks);
}

/* ---------------------------------------------------------------- helper */

const helper = { ws: null, connected: false, version: "", urlIndex: 0, waiting: new Map(), lastError: "" };

function connectHelper() {
  if (helper.ws) return;
  const url = HELPER_URLS[helper.urlIndex % HELPER_URLS.length];
  let ws;
  try { ws = new WebSocket(url); }
  catch (e) { helper.lastError = (e && e.message) || String(e); retryHelper(); return; }
  helper.ws = ws;
  ws.onopen = () => { helper.connected = true; helper.lastError = ""; render(); };
  ws.onmessage = (ev) => {
    let m;
    try { m = JSON.parse(ev.data); } catch (e) { return; }
    if (m.t === "hello") { helper.version = m.version || ""; render(); return; }
    const w = helper.waiting.get(m.id);
    if (!w) return;
    if (m.t === "progress") w.progress(m);
    if (m.t === "result") { helper.waiting.delete(m.id); w.resolve(m); }
  };
  ws.onclose = () => {
    const was = helper.connected;
    helper.connected = false; helper.ws = null;
    for (const [, w] of helper.waiting) w.reject(new Error("Slate Helper closed while syncing"));
    helper.waiting.clear();
    if (was) render();
    retryHelper();
  };
  ws.onerror = () => {};
}

function retryHelper() {
  helper.urlIndex++;
  setTimeout(connectHelper, helper.connected ? 500 : 2000);
}

function askHelper(clips, onProgress) {
  return new Promise((resolve, reject) => {
    if (!helper.connected || !helper.ws) { reject(new Error("Slate Helper isn't running")); return; }
    const id = "job" + Date.now();
    state.job = id;
    helper.waiting.set(id, { resolve, reject, progress: onProgress });
    helper.ws.send(JSON.stringify({ t: "sync", id, clips }));
  });
}

function cancelJob() {
  if (state.job && helper.ws) { try { helper.ws.send(JSON.stringify({ t: "cancel", id: state.job })); } catch (e) {} }
}

async function openHelper() {
  try { await require("uxp").shell.openExternal("slatehelper://open", "Opens the Slate Helper app"); return true; }
  catch (e) { logError("open helper", e); return false; }
}

/* ------------------------------------------------------- premiere: reading */

async function getSequence() {
  const project = await ppro.Project.getActiveProject();
  if (!project) return { project: null, sequence: null };
  const sequence = await project.getActiveSequence();
  return { project, sequence };
}

async function frameTicks(sequence) {
  let tb = 0;
  try { tb = Number(await sequence.getTimebase()); } catch (e) {}
  if (tb > 1000000) return tb;
  if (tb > 0 && tb < 1000) return TPS / tb;
  return TPS / 25;
}

function kindOf(it) {
  try { if (ppro.VideoClipTrackItem && it instanceof ppro.VideoClipTrackItem) return "video"; } catch (e) {}
  try { if (ppro.AudioClipTrackItem && it instanceof ppro.AudioClipTrackItem) return "audio"; } catch (e) {}
  return typeof it.createAddVideoTransitionAction === "function" ? "video" : "audio";
}

async function mediaPath(item) {
  try {
    const pi = await item.getProjectItem();
    if (!pi) return "";
    const clip = ppro.ClipProjectItem.cast(pi);
    if (!clip) return "";
    try { if (await clip.isSequence()) return ""; } catch (e) {}
    try { if (await clip.isMulticamClip()) return ""; } catch (e) {}
    try { if (await clip.isMergedClip()) return ""; } catch (e) {}
    return (await clip.getMediaFilePath()) || "";
  } catch (e) { return ""; }
}

async function describe(item) {
  const kind = kindOf(item);
  const [start, end, inPt, outPt, track, name] = await Promise.all([
    item.getStartTime().then(ticksOf).catch(() => 0),
    item.getEndTime().then(ticksOf).catch(() => 0),
    item.getInPoint().then(ticksOf).catch(() => 0),
    item.getOutPoint().then(ticksOf).catch(() => 0),
    item.getTrackIndex().catch(() => 0),
    item.getName().catch(() => "clip"),
  ]);
  let speed = 1;
  try { speed = Number(await item.getSpeed()) || 1; } catch (e) {}
  return { item, kind, start, end, inPt, outPt, track: Number(track) || 0, name: name || "clip", speed, path: "" };
}

async function readSelection(sequence, withPaths) {
  const selection = await sequence.getSelection();
  const raw = (await selection.getTrackItems()) || [];
  const items = [];
  for (const it of raw) {
    let adj = false;
    try { adj = await it.isAdjustmentLayer(); } catch (e) {}
    if (adj) continue;
    const d = await describe(it);
    if (d.end <= d.start) continue;
    if (withPaths) d.path = await mediaPath(it);
    else d.path = d.name;   // good enough to group for the summary
    items.push(d);
  }
  return items;
}

/* Every clip on the given tracks that isn't part of the selection (so we never land on it). */
async function othersOnTracks(sequence, trackKeys, selected) {
  const sig = (d) => d.kind + d.track + "@" + d.start + "-" + d.end;
  const mine = new Set(selected.map(sig));
  const out = [];
  for (const key of trackKeys) {
    const kind = key[0] === "v" ? "video" : "audio";
    const idx = parseInt(key.slice(1), 10);
    let track = null;
    try { track = kind === "video" ? await sequence.getVideoTrack(idx) : await sequence.getAudioTrack(idx); } catch (e) {}
    if (!track) continue;
    let items = [];
    try { items = (await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false)) || []; } catch (e) { logError("getTrackItems", e); }
    for (const it of items) {
      const [start, end, name] = await Promise.all([
        it.getStartTime().then(ticksOf).catch(() => 0),
        it.getEndTime().then(ticksOf).catch(() => 0),
        it.getName().catch(() => "a clip"),
      ]);
      const d = { kind, track: idx, start, end, name };
      if (!mine.has(sig(d))) out.push(d);
    }
  }
  return out;
}

/* ------------------------------------------------------ premiere: writing */

function transact(project, label, build) {
  let ok = false;
  project.lockedAccess(() => {
    ok = project.executeTransaction((ca) => { build(ca); }, label);
  });
  return ok !== false;
}

async function startOf(d) { try { return ticksOf(await d.item.getStartTime()); } catch (e) { return NaN; } }

/*
 * Moves each group by its amount. Premiere may or may not carry a linked partner
 * along when one piece moves, and the API doesn't say, so: move one piece of each
 * clip, look at where the others ended up, then move the ones that stayed behind.
 * `follow` remembers the answer per clip for later rounds.
 */
async function moveGroups(project, jobs, label, half) {
  // round 1: the lead piece of every clip (plus partners already known not to follow)
  const ok1 = transact(project, label, (ca) => {
    for (const j of jobs) {
      ca.addAction(j.lead.item.createMoveAction(tickTime(j.amount)));
      if (j.follow) for (const p of j.partners) if (j.follow.get(p) === false) ca.addAction(p.item.createMoveAction(tickTime(j.amount)));
    }
  });
  if (!ok1) throw new Error("Premiere refused the move");
  // round 2: any partner left behind
  const behind = [];
  for (const j of jobs) {
    if (!j.follow) j.follow = new Map();
    for (const p of j.partners) {
      if (j.follow.get(p) === false) continue;
      const now = await startOf(p);
      const moved = Math.abs(now - (p.at + j.amount)) < half;
      if (!j.follow.has(p)) j.follow.set(p, moved);
      if (!moved) { j.follow.set(p, false); behind.push({ p, amount: j.amount }); }
    }
    j.lead.at += j.amount;
    for (const p of j.partners) p.at += j.amount;
  }
  if (behind.length) {
    const ok2 = transact(project, label + " (linked audio)", (ca) => { for (const b of behind) ca.addAction(b.p.item.createMoveAction(tickTime(b.amount))); });
    if (!ok2) throw new Error("Premiere refused to move the linked audio");
  }
  return behind.length ? 2 : 1;
}

/* ---------------------------------------------------------------- syncing */

async function refresh() {
  if (state.busy) return;
  try {
    const { sequence } = await getSequence();
    if (!sequence) { state.groups = []; state.lanes = []; render(); return; }
    const items = await readSelection(sequence, false);
    const sig = items.map((d) => d.kind + d.track + "@" + d.start).join(",");
    if (sig === state.signature) return;
    state.signature = sig;
    const { groups, skipped } = Plan.groupClips(items);
    const { lanes, auto } = Plan.lanesOf(groups);
    state.groups = groups; state.skipped = skipped; state.lanes = lanes; state.autoRef = auto;
    render();
  } catch (e) { logError("refresh", e); }
}

function refLane() {
  if (state.ref !== "auto" && state.lanes.some((l) => l.id === state.ref)) return state.ref;
  return state.autoRef;
}

async function syncSelection() {
  if (!helper.connected) {
    message("Slate Helper isn't running. Opening it… click Sync again once the dot turns white.");
    await openHelper();
    return;
  }
  state.busy = true; state.lastReport = [];
  render();
  try {
    progress("Reading clips…");
    const { project, sequence } = await getSequence();
    if (!sequence) { message("Open a sequence first."); return; }
    const items = await readSelection(sequence, true);
    const { groups, skipped } = Plan.groupClips(items);
    const { lanes, auto } = Plan.lanesOf(groups);
    const ref = (state.ref !== "auto" && lanes.some((l) => l.id === state.ref)) ? state.ref : auto;
    const toSync = groups.filter((g) => g.lane !== ref);
    if (!ref || !toSync.length) {
      message(groups.length ? "Select clips on at least two tracks: the reference and the clips to sync to it." : "Select the clips you want to sync first.");
      return;
    }
    const half = (await frameTicks(sequence)) / 2;
    const clips = groups.map((g) => ({ id: g.id, path: g.path, in: g.inPt / TPS, out: g.outPt / TPS, start: g.start / TPS, ref: g.lane === ref }));
    const reply = await askHelper(clips, (m) => progress(m.label + (m.total ? "  ·  " + Math.round((m.done / m.total) * 100) + "%" : "")));
    const results = {};
    for (const c of reply.clips || []) results[c.id] = c;
    const errors = new Map((reply.errors || []).map((e) => [e.id, e.message]));
    if (errors.get("") === "Cancelled") { message("Cancelled. Nothing was moved."); return; }

    progress("Checking the timeline…");
    const keys = new Set();
    for (const g of groups) { g.video.forEach((v) => keys.add("v" + v.track)); g.audio.forEach((a) => keys.add("a" + a.track)); }
    const others = await othersOnTracks(sequence, [...keys], items);
    for (const sk of skipped) for (const d of sk.pieces || []) others.push({ kind: d.kind, track: d.track, start: d.start, end: d.end, name: d.name });
    const plan = Plan.planMoves(groups, results, others, half * 2);

    let undoSteps = 0;
    if (plan.moves.length) {
      progress("Moving " + plural(plan.moves.length, "clip") + "…");
      const jobs = plan.moves.map((m) => {
        const pieces = m.group.video.concat(m.group.audio);
        pieces.forEach((p) => { p.at = p.start; });
        return { group: m.group, lead: pieces[0], partners: pieces.slice(1), delta: m.delta, amount: m.delta };
      });
      // If a clip's new spot is where another moving clip sits now, park everything past the end first.
      const clash = jobs.some((a) => jobs.some((b) => a !== b && sharesTrack(a.group, b.group) &&
        a.group.start + a.delta < b.group.end - half && b.group.start < a.group.end + a.delta - half));
      if (clash) {
        let seqEnd = 0;
        try { seqEnd = ticksOf(await sequence.getEndTime()); } catch (e) {}
        const minStart = Math.min(...jobs.map((j) => j.group.start));
        const maxEnd = Math.max(seqEnd, ...jobs.map((j) => j.group.end + Math.max(0, j.delta)));
        const park = Math.ceil((maxEnd - minStart + 60 * TPS) / (half * 2)) * (half * 2);
        jobs.forEach((j) => { j.amount = park; });
        undoSteps += await moveGroups(project, jobs, "Slate: sync (step 1)", half);
        jobs.forEach((j) => { j.amount = j.delta - park; });
        undoSteps += await moveGroups(project, jobs, "Slate: sync (step 2)", half);
      } else {
        undoSteps += await moveGroups(project, jobs, "Slate: sync", half);
      }
      // check every piece landed where it should
      for (const j of jobs) {
        for (const p of [j.lead].concat(j.partners)) {
          const now = await startOf(p);
          if (Math.abs(now - (p.start + j.delta)) >= half) j.misplaced = true;
        }
      }
      plan.misplaced = jobs.filter((j) => j.misplaced).map((j) => j.group);
    }
    report(plan, errors, skipped, groups, ref, undoSteps);
  } catch (e) {
    logError("sync", e);
    message("Something went wrong: " + (e && e.message ? e.message : e));
  } finally {
    state.busy = false; state.job = null; state.signature = "";
    render();
    refresh();
  }
}

function sharesTrack(a, b) {
  const ka = new Set(a.video.map((v) => "v" + v.track).concat(a.audio.map((x) => "a" + x.track)));
  return b.video.some((v) => ka.has("v" + v.track)) || b.audio.some((x) => ka.has("a" + x.track));
}

function report(plan, errors, skipped, groups, ref, undoSteps) {
  const lines = [];
  const moved = plan.moves.filter((m) => !m.parked && !(plan.misplaced || []).includes(m.group));
  for (const m of moved) lines.push(["ok", m.group.name, fmtShift(m.delta)]);
  for (const m of plan.moves) if (m.parked && !(plan.misplaced || []).includes(m.group)) lines.push(["no", m.group.name, "no match found, moved after the synced clips so it isn't in the way"]);
  for (const g of plan.inSync) lines.push(["ok", g.name, "already in sync"]);
  for (const g of plan.noMatch) lines.push(["no", g.name, "no match found, left in place"]);
  for (const b of plan.blocked) lines.push(["no", b.group.name, b.why + ", left in place"]);
  for (const g of plan.misplaced || []) lines.push(["no", g.name, "Premiere didn't put it where expected, check it"]);
  for (const g of groups) if (errors.has(g.id)) lines.push(["no", g.name, errors.get(g.id)]);
  for (const s of skipped) lines.push(["no", s.name, "skipped: " + s.why]);
  state.lastReport = lines;
  const good = moved.length + plan.inSync.length;
  const bad = lines.length - good;
  let text = plural(good, "clip") + " in sync with " + ref + (bad ? " · " + bad + " left alone" : "") + ".";
  if (undoSteps) text += " To undo: Cmd+Z" + (undoSteps === 2 ? " twice" : undoSteps > 2 ? " " + undoSteps + " times" : "") + ".";
  if (errors.get("")) text = errors.get("") + ". " + text;
  message(text);
}

/* -------------------------------------------------------------------- ui */

function message(text) { $("sl-message").textContent = text || ""; }
function progress(text) { $("sl-progress").textContent = text || ""; }

function render() {
  // helper status
  $("sl-dot").className = "sl-dot" + (helper.connected ? " sl-on" : "");
  $("sl-statusText").textContent = helper.connected ? "Slate Helper connected" : "Slate Helper isn't running";
  toggleClass($("sl-openHelper"), "sl-hidden", helper.connected);

  // reference chips
  const box = $("sl-refs");
  box.innerHTML = "";
  const chips = [{ id: "auto", text: "Auto" + (state.autoRef ? " · " + state.autoRef : "") }].concat(state.lanes.map((l) => ({ id: l.id, text: l.id })));
  for (const c of chips) {
    const el = document.createElement("div");
    el.className = "sl-chip" + ((state.ref === c.id || (c.id === "auto" && !state.lanes.some((l) => l.id === state.ref))) ? " sl-active" : "");
    el.textContent = c.text;
    el.addEventListener("click", () => { if (state.busy) return; state.ref = c.id; storeSet("slate.ref", c.id); render(); });
    box.appendChild(el);
  }
  const ref = refLane();
  const lane = state.lanes.find((l) => l.id === ref);
  $("sl-refInfo").textContent = lane
    ? lane.id + ": " + lane.names.slice(0, 2).join(", ") + (lane.count > 2 ? " +" + (lane.count - 2) : "") + " · " + fmtDur(lane.ticks) + " stays put"
    : "The track that stays put. Auto picks your longest audio-only track.";

  // selection summary + main button
  const toSync = state.groups.filter((g) => g.lane !== ref).length;
  const tracks = state.lanes.length;
  $("sl-summary").textContent = state.groups.length
    ? plural(state.groups.length, "clip") + " on " + plural(tracks, "track") + " selected" + (state.skipped.length ? " · " + state.skipped.length + " can't be synced" : "")
    : "Select all the clips to sync: cameras and recorder, as many per track as you like.";
  const btn = $("sl-sync");
  if (state.busy) { btn.textContent = "Cancel"; btn.className = "sl-primary sl-busy"; }
  else if (toSync && ref) { btn.textContent = "Sync " + plural(toSync, "clip") + " to " + ref; btn.className = "sl-primary"; }
  else { btn.textContent = state.groups.length ? "Select clips on a second track" : "Select clips to sync"; btn.className = "sl-primary sl-off"; }
  if (!state.busy) progress("");

  // last report
  const list = $("sl-report");
  list.innerHTML = "";
  for (const [kind, name, what] of state.lastReport) {
    const row = document.createElement("div");
    row.className = "sl-row" + (kind === "ok" ? "" : " sl-faint");
    const a = document.createElement("span"); a.className = "sl-mark"; a.textContent = kind === "ok" ? "✓" : "–";
    const b = document.createElement("span"); b.className = "sl-name"; b.textContent = name;
    const c = document.createElement("span"); c.className = "sl-what"; c.textContent = what;
    row.appendChild(a); row.appendChild(b); row.appendChild(c);
    list.appendChild(row);
  }
}

/* ---------------------------------------------------------------- updates */

function newerThan(a, b) {
  const pa = String(a).split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) { const x = pa[i] || 0, y = pb[i] || 0; if (x !== y) return x > y; }
  return false;
}

async function checkForUpdate() {
  try {
    const res = await fetch(UPDATE_URL + "?t=" + Date.now(), { cache: "no-store" });
    if (!res.ok) return;
    const info = await res.json();
    if (!info || !info.version || !newerThan(info.version, VERSION) || storeGet("slate.dismissed") === info.version) return;
    $("sl-updateText").textContent = "Slate " + info.version + " is available" + (info.summary ? " · " + info.summary : "");
    $("sl-update").classList.remove("sl-hidden");
    $("sl-updateGet").onclick = () => require("uxp").shell.openExternal(info.page || HELPER_PAGE, "Opens the Slate download page").catch(() => {});
    $("sl-updateDismiss").onclick = () => { storeSet("slate.dismissed", info.version); $("sl-update").classList.add("sl-hidden"); };
  } catch (e) { /* offline: stay quiet */ }
}

/* -------------------------------------------------------------- lifecycle */

function wire() {
  $("sl-sync").addEventListener("click", () => {
    if (state.busy) { cancelJob(); progress("Cancelling…"); return; }
    if (!state.groups.length) return;
    syncSelection().catch((e) => { logError("sync", e); message(String(e && e.message || e)); });
  });
  $("sl-openHelper").addEventListener("click", async () => {
    if (!(await openHelper())) {
      try { await require("uxp").shell.openExternal(HELPER_PAGE, "Opens the Slate download page"); } catch (e) {}
    }
  });
  $("sl-foot").textContent = "Slate " + VERSION;
  const saved = storeGet("slate.ref");
  if (saved) state.ref = saved;
}

function listen() {
  try {
    ppro.EventManager.addGlobalEventListener(ppro.Constants.SequenceEvent.SELECTION_CHANGED, () => refresh());
  } catch (e) { logError("selection listener", e); }
  try {
    ppro.EventManager.addGlobalEventListener(ppro.Constants.SequenceEvent.ACTIVATED, () => { state.signature = ""; refresh(); });
  } catch (e) {}
}

async function poll() {
  for (;;) {
    await sleep(1000);
    if (state.visible && !state.busy) { try { await refresh(); } catch (e) {} }
  }
}

try {
  require("uxp").entrypoints.setup({
    panels: { slate: { show() { state.visible = true; refresh(); }, hide() { state.visible = false; } } },
  });
} catch (e) {}

wire();
render();
listen();
connectHelper();
refresh();
poll();
checkForUpdate();
setInterval(checkForUpdate, 6 * 60 * 60 * 1000);
