/*
 * Runs Slate's real main.js + plan.js against a stand-in Premiere and a stand-in helper.
 * Usage: node dev/panel-tests.js
 */
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const SRC = path.resolve(__dirname, "..");
const TPS = 254016000000;
const FRAME = TPS / 25;
const sec = (s) => Math.round(s * TPS);

let failures = 0, checks = 0;
function check(cond, what) { checks++; if (!cond) { failures++; console.log("  FAIL " + what); } else console.log("  ok   " + what); }

/* ---------------- stand-in Premiere ---------------- */
function makeWorld(opts) {
  const tt = (n) => ({ ticks: String(Math.round(n)), ticksNumber: Math.round(n) });
  class TrackItem {
    constructor(kind, track, name, file, start, dur, inS, speed) {
      Object.assign(this, { kind, track, name, file, start: sec(start), end: sec(start + dur), inPt: sec(inS || 0), speed: speed || 1, partners: [] });
      this.outPt = this.inPt + (this.end - this.start);
    }
    getStartTime() { return Promise.resolve(tt(this.start)); }
    getEndTime() { return Promise.resolve(tt(this.end)); }
    getInPoint() { return Promise.resolve(tt(this.inPt)); }
    getOutPoint() { return Promise.resolve(tt(this.outPt)); }
    getTrackIndex() { return Promise.resolve(this.track); }
    getName() { return Promise.resolve(this.name); }
    getSpeed() { return Promise.resolve(this.speed); }
    isAdjustmentLayer() { return Promise.resolve(false); }
    getProjectItem() { return Promise.resolve({ file: this.file }); }
    createMoveAction(t) {
      const by = t.ticksNumber;
      return { run: () => {
        const list = [this].concat(world.linkedFollows ? this.partners : []);
        for (const it of list) { it.start += by; it.end += by; }
      } };
    }
  }
  class VideoClipTrackItem extends TrackItem { createAddVideoTransitionAction() {} }
  class AudioClipTrackItem extends TrackItem {}
  const world = { items: [], linkedFollows: opts.linkedFollows, transactions: [], selected: new Set(), seqEnd: 0 };
  function clip(track, name, file, start, dur, opt = {}) {
    const v = opt.audioOnly ? null : new VideoClipTrackItem("video", track, name, file, start, dur, opt.in, opt.speed);
    const auds = (opt.audioTracks || [track]).map((at) => new AudioClipTrackItem("audio", at, name, file, start, dur, opt.in, opt.speed));
    const all = (v ? [v] : []).concat(auds);
    for (const a of all) a.partners = all.filter((b) => b !== a);
    world.items.push(...all);
    if (!opt.unselected) all.forEach((a) => world.selected.add(a));
    return all;
  }
  const track = (kind, idx) => ({
    getTrackItems: () => world.items.filter((i) => i.kind === kind && i.track === idx).sort((a, b) => a.start - b.start),
  });
  const sequence = {
    getSelection: async () => ({ getTrackItems: async () => world.items.filter((i) => world.selected.has(i)) }),
    getTimebase: async () => String(FRAME),
    getEndTime: async () => tt(Math.max(0, ...world.items.map((i) => i.end))),
    getVideoTrack: async (i) => track("video", i),
    getAudioTrack: async (i) => track("audio", i),
  };
  const project = {
    getActiveSequence: async () => sequence,
    lockedAccess: (fn) => fn(),
    executeTransaction: (build, label) => {
      const actions = [];
      build({ addAction: (a) => actions.push(a) });
      actions.forEach((a) => a.run());
      // Premiere wouldn't allow two clips on one track to overlap
      for (const a of world.items) for (const b of world.items) {
        if (a !== b && a.kind === b.kind && a.track === b.track && a.start < b.end && b.start < a.end) world.overlapSeen = (world.overlapSeen || 0) + 1;
      }
      world.transactions.push(label);
      return true;
    },
  };
  const ppro = {
    Project: { getActiveProject: async () => project },
    TickTime: { createWithTicks: (s) => tt(Number(s)), createWithSeconds: (s) => tt(s * TPS) },
    ClipProjectItem: { cast: (pi) => ({ isSequence: async () => false, isMulticamClip: async () => false, isMergedClip: async () => false, getMediaFilePath: async () => pi.file }) },
    VideoClipTrackItem, AudioClipTrackItem,
    Constants: { TrackItemType: { CLIP: 1 }, SequenceEvent: {} },
    EventManager: { addGlobalEventListener: () => {} },
  };
  world.clip = clip; world.ppro = ppro;
  return world;
}

/* ---------------- stand-in DOM + helper ---------------- */
function makeDom() {
  const nodes = {};
  const el = (id) => {
    const n = { id, textContent: "", className: "", innerHTML: "", children: [], handlers: {},
      classList: { add() {}, remove() {}, contains: () => false },
      addEventListener(t, f) { this.handlers[t] = f; }, appendChild(c) { this.children.push(c); }, set onclick(f) { this.handlers.click = f; } };
    Object.defineProperty(n, "innerHTML", { set() { n.children = []; }, get() { return ""; } });
    return n;
  };
  return {
    nodes,
    document: { getElementById: (id) => nodes[id] || (nodes[id] = el(id)), createElement: () => el("x") },
  };
}

async function scenario(name, opts, build, answers, expect) {
  console.log("\n" + name + (opts.linkedFollows ? " (linked audio follows)" : " (linked audio moves separately)"));
  const world = makeWorld(opts);
  const pieces = build(world);
  const dom = makeDom();
  let lastJob = null;
  class FakeWS {
    constructor() { setTimeout(() => { this.onopen && this.onopen(); this.onmessage({ data: JSON.stringify({ t: "hello", version: "1.0.0" }) }); }, 0); }
    send(text) {
      const m = JSON.parse(text);
      if (m.t !== "sync") return;
      lastJob = m;
      const byPath = {};
      m.clips.forEach((c) => { byPath[c.path] = c; });
      const clips = m.clips.filter((c) => !c.ref).map((c) => {
        const a = answers[path.basename(c.path)];
        if (a === undefined) return { id: c.id, placed: false, start: c.start, ratio: 0, z: 0 };
        // answer = true start of the file's first sample on the timeline; clip starts at that + in point
        return { id: c.id, placed: true, start: a + c.in, ratio: 3, z: 20, via: "" };
      });
      const errors = m.clips.filter((c) => answers[path.basename(c.path)] === "error").map((c) => ({ id: c.id, message: "No audio in this file" }));
      setTimeout(() => this.onmessage({ data: JSON.stringify({ t: "result", id: m.id, clips: clips.filter((c) => !errors.some((e) => e.id === c.id)), errors }) }), 0);
    }
  }
  const store = {};
  const context = {
    console, setTimeout: (f, ms) => (ms >= 1000 ? 0 : setTimeout(f, ms)), setInterval: () => 0, Promise,
    document: dom.document, globalThis: null,
    window: { localStorage: { getItem: (k) => store[k] || null, setItem: (k, v) => { store[k] = v; } } },
    WebSocket: FakeWS, fetch: async () => ({ ok: false }),
    require: (m) => (m === "premierepro" ? world.ppro : { entrypoints: { setup() {} }, shell: { openExternal: async () => {} } }),
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(SRC, "plan.js"), "utf8"), context, { filename: "plan.js" });
  // poll() loops forever with sleep(1000) → our setTimeout swallows ≥1000 ms timers, so it parks
  vm.runInContext(fs.readFileSync(path.join(SRC, "main.js"), "utf8"), context, { filename: "main.js" });
  await new Promise((r) => setTimeout(r, 30));
  const btn = dom.document.getElementById("sl-sync");
  console.log("  button: " + btn.textContent);
  if (expect.button) check(btn.textContent === expect.button, "button reads \"" + expect.button + "\"");
  btn.handlers.click();
  for (let i = 0; i < 100 && (!dom.document.getElementById("sl-message").textContent); i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 30));
  console.log("  message: " + dom.document.getElementById("sl-message").textContent);
  console.log("  undo steps: " + world.transactions.join(" | "));
  const report = (dom.document.getElementById("sl-report").children || []).map((row) => row.children.map((c) => c.textContent).join(" "));
  report.forEach((l) => console.log("    " + l));
  expect.check(world, pieces, { report, message: dom.document.getElementById("sl-message").textContent, job: lastJob });
  check(!world.overlapSeen, "no two clips ever overlapped on a track");
}

const at = (p) => p.start / TPS;
const linkedTogether = (pieces) => pieces.every((p) => p.start === pieces[0].start && p.end === pieces[0].end);

(async () => {
  for (const follows of [true, false]) {
    // Two cameras with several clips each, a recorder on A3. Everything roughly dumped on the timeline.
    await scenario("Wedding: 2 cameras + recorder", { linkedFollows: follows }, (w) => ({
      rec: w.clip(2, "ZOOM0001.WAV", "/m/ZOOM0001.WAV", 0, 3600, { audioOnly: true }),
      a1: w.clip(0, "A001.MP4", "/m/A001.MP4", 0, 120),
      a2: w.clip(0, "A002.MP4", "/m/A002.MP4", 130, 300, { in: 2 }),
      a3: w.clip(0, "A003.MP4", "/m/A003.MP4", 440, 60),
      b1: w.clip(1, "B001.MP4", "/m/B001.MP4", 0, 200),
      b2: w.clip(1, "B002.MP4", "/m/B002.MP4", 210, 400),
      fast: w.clip(1, "B003.MP4", "/m/B003.MP4", 700, 30, { speed: 0.5 }),
      lost: w.clip(0, "A004.MP4", "/m/A004.MP4", 600, 40),
    }), { "A001.MP4": 100.2, "A002.MP4": 400.48, "A003.MP4": 1200, "B001.MP4": 95.6, "B002.MP4": 1500 }, {
      button: "Sync 6 clips to A3",
      check(w, p, r) {
        check(at(p.rec[0]) === 0, "recorder stays put");
        check(Math.abs(at(p.a1[0]) - 100.2) < 0.021, "A001 → 100.2s (frame-rounded): " + at(p.a1[0]));
        check(Math.abs(at(p.a2[0]) - 402.48) < 0.021, "A002 uses its In point: lands at 402.48s: " + at(p.a2[0]));
        check(Math.abs(at(p.b2[0]) - 1500) < 0.021, "B002 → 1500s");
        check(at(p.fast[0]) === 700, "speed-changed clip untouched");
        check(at(p.lost[0]) >= 1260 + 10, "unmatched clip that blocked A002 moved after the synced clips: " + at(p.lost[0]));
        check(linkedTogether(p.lost), "and kept its audio lined up");
        for (const k of ["a1", "a2", "a3", "b1", "b2"]) check(linkedTogether(p[k]), k + " video and audio still lined up");
        check(p.a1[0].track === 0 && p.b1[0].track === 1, "clips stay on their own tracks");
        check(r.job.clips.find((c) => c.path.endsWith("A002.MP4")).in === 2, "helper is told A002's In point");
        check(r.report.some((l) => l.includes("B003") && l.includes("speed")), "report lists the speed-changed clip");
        check(r.report.some((l) => l.includes("A004") && l.includes("isn't in the way")), "report lists the moved unmatched clip");
        check(w.transactions.length <= 2 + (follows ? 0 : 2), "undo steps: " + w.transactions.length);
      },
    });

    // A001 needs to go where A002 currently is → must park first.
    await scenario("Swap: clips need each other's spots", { linkedFollows: follows }, (w) => ({
      rec: w.clip(2, "REC.WAV", "/m/REC.WAV", 0, 600, { audioOnly: true }),
      a1: w.clip(0, "A001.MP4", "/m/A001.MP4", 0, 100),
      a2: w.clip(0, "A002.MP4", "/m/A002.MP4", 100, 100),
    }), { "A001.MP4": 150, "A002.MP4": 20 }, {
      check(w, p) {
        check(at(p.a1[0]) === 150 && at(p.a2[0]) === 20, "both land: " + at(p.a1[0]) + ", " + at(p.a2[0]));
        check(linkedTogether(p.a1) && linkedTogether(p.a2), "links intact");
      },
    });

    // Synced spot is taken by a clip that isn't selected → left alone and reported.
    await scenario("Blocked by an unselected clip", { linkedFollows: follows }, (w) => ({
      rec: w.clip(2, "REC.WAV", "/m/REC.WAV", 0, 600, { audioOnly: true }),
      a1: w.clip(0, "A001.MP4", "/m/A001.MP4", 400, 50),
      other: w.clip(0, "TITLE.MP4", "/m/TITLE.MP4", 100, 60, { unselected: true }),
      b1: w.clip(1, "B001.MP4", "/m/B001.MP4", 0, 50),
    }), { "A001.MP4": 120, "B001.MP4": 300 }, {
      check(w, p, r) {
        check(at(p.a1[0]) === 400, "A001 stays put (its spot is taken)");
        check(at(p.b1[0]) === 300, "B001 still syncs");
        check(r.report.some((l) => l.includes("A001") && l.includes("TITLE.MP4")), "report says what's in the way");
      },
    });

    // Already in sync → nothing moves, no undo step.
    await scenario("Already in sync", { linkedFollows: follows }, (w) => ({
      rec: w.clip(2, "REC.WAV", "/m/REC.WAV", 10, 600, { audioOnly: true }),
      a1: w.clip(0, "A001.MP4", "/m/A001.MP4", 50, 50),
    }), { "A001.MP4": 50.01 }, {
      check(w, p, r) {
        check(at(p.a1[0]) === 50 && w.transactions.length === 0, "nothing moved, nothing to undo");
        check(r.message.startsWith("1 clip in sync"), "message: " + r.message);
      },
    });

    // Camera clip that started before 00:00 would need a negative position.
    await scenario("Would start before 00:00", { linkedFollows: follows }, (w) => ({
      rec: w.clip(2, "REC.WAV", "/m/REC.WAV", 0, 600, { audioOnly: true }),
      a1: w.clip(0, "A001.MP4", "/m/A001.MP4", 50, 50),
    }), { "A001.MP4": -5 }, {
      check(w, p, r) {
        check(at(p.a1[0]) === 50, "left in place");
        check(r.report.some((l) => l.includes("before the beginning")), "explained");
      },
    });
  }
  await scenario("Speed-changed clip is an obstacle", { linkedFollows: true }, (w) => ({
    rec: w.clip(2, "REC.WAV", "/m/REC.WAV", 0, 600, { audioOnly: true }),
    slow: w.clip(0, "SLOW.MP4", "/m/SLOW.MP4", 100, 30, { speed: 0.5 }),
    a1: w.clip(0, "A001.MP4", "/m/A001.MP4", 0, 50),
  }), { "A001.MP4": 110 }, {
    check(w, p, r) { check(at(p.a1[0]) === 0 && at(p.slow[0]) === 100, "neither moved (A001 would overwrite the slowed clip)"); },
  });
  // Selecting only one track
  await scenario("Only one track selected", { linkedFollows: true }, (w) => ({ a1: w.clip(0, "A001.MP4", "/m/A001.MP4", 0, 50) }), {}, {
    button: "Select clips on a second track",
    check(w, p, r) { check(w.transactions.length === 0, "nothing happens"); },
  });

  console.log("\n" + (checks - failures) + "/" + checks + " checks passed");
  process.exit(failures ? 1 : 0);
})();
