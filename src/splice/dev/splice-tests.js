/* Splice's tests: the sums in plan.js on their own, then main.js against the mock Premiere API. */
const Module = require("module");
const path = require("path");
const Plan = require("../plan.js");
const { makeMock, TPS } = require("./mock-ppro");

const store = {};
global.localStorage = { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } };

let failures = 0;
let checks = 0;
function check(cond, msg) {
  checks++;
  if (!cond) { failures++; console.log("    ✗ " + msg); } else console.log("    ✓ " + msg);
}
const sum = a => a.reduce((x, y) => x + y, 0);

/* ------------------------------------------------------------ the sums */

function run(lens, o = {}) {
  let pos = o.at || 1000;
  const clips = lens.map((len, i) => {
    const gap = (o.gapsBefore && o.gapsBefore[i]) || 0;
    pos += gap;
    const c = { start: pos, end: pos + len, headRoom: o.head == null ? 0 : (Array.isArray(o.head) ? o.head[i] : o.head), tailRoom: o.tail == null ? 0 : (Array.isArray(o.tail) ? o.tail[i] : o.tail), locked: !!(o.locked && o.locked.includes(i)) };
    pos += len;
    return c;
  });
  return clips;
}
const build = (clips, target, o = {}) => Plan.build(Object.assign({ clips, target, from: "both", anchor: "start", minLen: 12, roomAfter: Infinity, roomBefore: Infinity }, o));

/** Carry out the ops on a copy of the clips, checking nothing ever overlaps. */
function simulate(clips, plan) {
  const live = clips.map(c => ({ s: c.start, e: c.end }));
  const problems = [];
  const overlap = () => { for (let i = 1; i < live.length; i++) if (live[i - 1].e > live[i].s) return true; return false; };
  for (const op of Plan.ops(plan)) {
    const c = live[op.i];
    if (op.op === "start") c.s += op.by; else if (op.op === "end") c.e += op.by; else { c.s += op.by; c.e += op.by; }
    if (c.e <= c.s) problems.push("empty clip");
    if (overlap()) problems.push(`overlap after ${JSON.stringify(op)}`);
  }
  plan.clips.forEach((p, i) => { if (live[i].s !== p.newStart || live[i].e !== p.newEnd) problems.push(`clip ${i} ended at ${live[i].s}-${live[i].e}, wanted ${p.newStart}-${p.newEnd}`); });
  return problems;
}

console.log("\n■ sums: the example (52 s of clips into a 45 s gap at 25 fps)");
{
  const lens = [100, 90, 75, 110, 88, 96, 60, 105, 92, 84, 97, 101, 80, 122];   // 1300 frames
  const clips = run(lens);
  const p = build(clips, 1125);
  const cuts = p.clips.map(c => c.cutHead + c.cutTail);
  check(sum(lens) === 1300 && p.total === 1125 && p.miss === 0, `lands on 1125 frames exactly (got ${p.total})`);
  check(sum(cuts) === 175, "175 frames come off in all");
  check(Math.max(...cuts) - Math.min(...cuts) <= 1, `no clip takes more than a frame extra (${Math.min(...cuts)}–${Math.max(...cuts)} each)`);
  check(p.clips.every(c => Math.abs(c.cutHead - c.cutTail) <= 1), "each clip's trim is split between its start and end");
  check(p.clips[0].newStart === clips[0].start && p.clips.every((c, i) => !i || c.newStart === p.clips[i - 1].newEnd), "the start stays put and the run is continuous");
  check(simulate(clips, p).length === 0, "the edits never overlap two clips on the way");
}

console.log("\n■ sums: leftovers, minimum length, locks, ends");
{
  let clips = run([50, 50, 50, 50, 50, 50, 50]);
  let p = build(clips, 340);
  let cuts = p.clips.map(c => c.cutHead + c.cutTail);
  check(cuts.filter(c => c === 2).length === 3 && cuts.filter(c => c === 1).length === 4, `10 frames over 7 clips: three clips lose 2, four lose 1 (${cuts.join(",")})`);
  check(!(cuts[0] === 2 && cuts[1] === 2 && cuts[2] === 2), "the extra frames are spaced along the run, not bunched at the front");

  clips = run([14, 60, 60]);
  p = build(clips, 104);
  cuts = p.clips.map(c => c.cutHead + c.cutTail);
  check(p.total === 104 && cuts[0] === 2 && p.clips[0].newLen === 12, `a 14-frame clip stops at 12 and the others take the rest (${cuts.join(",")})`);
  p = build(clips, 20);
  check(p.total === 36 && p.stuck === 16 && p.miss === 16, "asking the impossible: stops at the minimums and reports 16 frames over");
  p = build(clips, 104, { minLen: 30 });
  check(p.clips[0].cutHead + p.clips[0].cutTail === 0, "a clip already under the minimum is left alone");

  clips = run([50, 50, 50, 50], { locked: [1] });
  p = build(clips, 170);
  cuts = p.clips.map(c => c.cutHead + c.cutTail);
  check(cuts[1] === 0 && sum(cuts) === 30 && p.total === 170, `a locked clip isn't touched (${cuts.join(",")})`);

  clips = run([50, 50, 50]);
  p = build(clips, 141, { from: "start" });
  check(p.clips.every(c => c.cutTail === 0) && sum(p.clips.map(c => c.cutHead)) === 9, "Start: every frame comes off the start");
  p = build(clips, 141, { from: "end" });
  check(p.clips.every(c => c.cutHead === 0) && sum(p.clips.map(c => c.cutTail)) === 9, "End: every frame comes off the end");
  p = build(clips, 141, { anchor: "end" });
  check(p.clips[2].newEnd === clips[2].end && p.clips[0].newStart === clips[0].start + 9, "Keep end fixed: the last clip's end stays and the start moves in");
  check(simulate(clips, p).length === 0, "…and those edits are safe too");
}

console.log("\n■ sums: gaps and lengthening");
{
  let clips = run([50, 50, 50], { gapsBefore: [0, 6, 4] });
  let p = build(clips, 150);
  check(p.gaps === 10 && p.current === 160 && p.total === 150 && p.clips.every(c => c.cutHead + c.cutTail === 0), "10 frames of gaps closed covers a 10-frame cut with no trimming");
  p = build(clips, 144);
  check(p.total === 144 && sum(p.clips.map(c => c.cutHead + c.cutTail)) === 6, "gaps count first, then the clips are trimmed for the rest");
  check(simulate(clips, p).length === 0, "closing gaps and trimming is safe");

  clips = run([50, 50, 50], { head: [3, 0, 10], tail: [2, 0, 10] });
  p = build(clips, 162);
  check(p.total === 162 && p.clips[1].newLen === 50, "lengthening only uses clips with spare media");
  check(p.clips.every((c, i) => -c.cutHead <= clips[i].headRoom && -c.cutTail <= clips[i].tailRoom), "…and never more than each end has");
  p = build(clips, 200);
  check(p.total === 175 && p.noMedia === 25 && p.miss === -25, "not enough media: goes as far as it can and reports 25 frames short");
  p = build(clips, 170, { roomAfter: 8 });
  check(p.total === 158 && p.noRoom === 12, "a clip in the way after the run: stops 12 frames short rather than overwrite it");
  p = build(clips, 162, { from: "end" });
  check(p.clips.every(c => c.cutHead === 0) && p.total === 162, "End: only the ends are let out");
  check(simulate(clips, build(clips, 170, { anchor: "end" })).length === 0, "lengthening with the end fixed is safe");
}

console.log("\n■ sums: 3,000 random runs");
{
  let seed = 11;
  const rnd = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  let bad = 0;
  let exact = 0;
  let uneven = 0;
  for (let k = 0; k < 3000; k++) {
    const n = 1 + rnd(22);
    const lens = Array.from({ length: n }, () => 8 + rnd(200));
    const o = {
      gapsBefore: lens.map((_, i) => (i && rnd(5) === 0 ? rnd(20) : 0)),
      head: lens.map(() => rnd(30)), tail: lens.map(() => rnd(30)),
      locked: lens.map((_, i) => i).filter(() => rnd(8) === 0)
    };
    const clips = run(lens, o);
    const span = clips[n - 1].end - clips[0].start;
    const target = Math.max(1, span - 250 + rnd(500));
    const opts = { from: ["start", "end", "both"][rnd(3)], anchor: ["start", "end"][rnd(2)], minLen: 1 + rnd(20), roomAfter: rnd(3) ? Infinity : rnd(60), roomBefore: rnd(3) ? Infinity : rnd(60) };
    const p = build(clips, target, opts);
    const probs = simulate(clips, p);
    if (p.total - target !== p.miss) probs.push("miss is wrong");
    if (p.miss === 0) exact++;
    if (p.miss > 0 && !p.stuck) probs.push("over with no reason");
    if (p.miss < 0 && !p.noMedia && !p.noRoom) probs.push("short with no reason");
    p.clips.forEach((c, i) => {
      if (c.locked && (c.cutHead || c.cutTail)) probs.push("locked clip trimmed");
      if (c.cutHead + c.cutTail > 0 && c.newLen < opts.minLen) probs.push("under the minimum");
      if (-c.cutHead > clips[i].headRoom || -c.cutTail > clips[i].tailRoom) probs.push("past the source");
      if (opts.from === "start" && c.cutTail) probs.push("wrong end");
      if (opts.from === "end" && c.cutHead) probs.push("wrong end");
    });
    if (opts.anchor === "start" ? p.newStart !== clips[0].start : p.newEnd !== clips[n - 1].end) probs.push("anchor moved");
    if (p.newEnd - p.newStart !== p.total) probs.push("not continuous");
    // evenness: when shortening, a clip only gets less than the rest if it hit its minimum
    if (p.total < p.clipTotal) {
      const cuts = p.clips.map(c => c.cutHead + c.cutTail);
      const top = Math.max(...cuts);
      p.clips.forEach((c, i) => { if (!c.locked && cuts[i] < top - 1 && c.newLen > opts.minLen) uneven++; });
    }
    if (probs.length) { bad++; if (bad < 4) console.log("      " + JSON.stringify({ lens, target, opts, probs: probs.slice(0, 3) })); }
  }
  check(bad === 0, `every run is continuous, keeps its fixed end, respects locks, minimums and source limits, and edits without overlaps (${exact} of 3000 landed exactly; the rest said why not)`);
  check(uneven === 0, "no clip is let off lightly unless it's locked or at its minimum");
}

console.log("\n■ sums: reading and writing lengths");
{
  check(Plan.parse("45", 25) === 1125 && Plan.parse("45s", 25) === 1125 && Plan.parse("45.5", 25) === 1138, "45, 45s and 45.5 are seconds");
  check(Plan.parse("45:12", 25) === 1137 && Plan.parse("1:02:10", 25) === 1560 && Plan.parse("0:01:02:10", 25) === 1560, "45:12, 1:02:10 and 0:01:02:10 are timecode");
  check(Plan.parse("1080f", 25) === 1080 && Plan.parse("abc", 25) === null, "1080f is frames; nonsense is refused");
  check(Plan.tc(1125, 25) === "0:45:00" && Plan.tc(1560, 25) === "1:02:10" && Plan.tc(1079, 23.976) === "0:44:23", "frames print as m:ss:ff");
  check(Plan.short(-175, 25) === "-7:00" && Plan.short(9, 25) === "+9f", "differences print short");
}

/* --------------------------------------------------- against "Premiere" */

function load(scene, settings) {
  for (const k of Object.keys(store)) delete store[k];
  if (settings && settings._store) Object.assign(store, settings._store);
  const orig = Module._load;
  Module._load = function (req, ...rest) {
    if (req === "premierepro") return scene.ppro;
    if (req === "uxp") throw new Error("no uxp here");
    return orig.call(this, req, ...rest);
  };
  const file = path.resolve(__dirname, "../main.js");
  delete require.cache[file];
  const m = require(file);
  Module._load = orig;
  const s = Object.assign({ mode: "type", from: "both", anchor: "start", minLen: 12 }, settings || {});
  delete s._store;
  Object.assign(m.state.settings, s);
  return m;
}

/** A timeline like the one in the brief: a run on V1 with linked audio on A1, music on A3, clips either side. */
function film(scene, o = {}) {
  const fps = o.fps || 25;
  const seq = scene.sequence("Film", { fps });
  const fr = TPS / fps;
  const F = f => f * fr;
  const lens = o.lens || [100, 90, 75, 110, 88, 96, 60, 105, 92, 84, 97, 101, 80, 122];
  const at = o.at == null ? 2250 : o.at;       // 1:30:00
  const items = [];
  let pos = at;
  const place = (name, start, len, extra = {}) => {
    const clip = extra.clip || scene.clip({ name, duration: F(extra.media || 1000), fps: 50 });
    const link = "T" + name + start;
    const speed = extra.speed || 1;
    const v = seq.video[extra.track || 0].add({ pi: clip, start: F(start), end: F(start + len), srcIn: F(extra.srcIn == null ? 200 : extra.srcIn), speed, linkId: link, selected: extra.select !== false });
    let a = null;
    if (!extra.noAudio) a = seq.audio[extra.atrack || 0].add({ pi: clip, start: F(start), end: F(start + len), srcIn: F(extra.srcIn == null ? 200 : extra.srcIn), speed, linkId: link, components: [] });
    return { v, a, clip };
  };
  lens.forEach((len, i) => {
    pos += (o.gapsBefore && o.gapsBefore[i]) || 0;
    items.push(place("JM1_" + String(100 + i).padStart(4, "0"), pos, len, (o.extra && o.extra[i]) || {}));
    pos += len;
  });
  const before = o.noBefore ? null : place("BEFORE", at - 200, 200, { select: false });
  const after = o.noAfter ? null : place("AFTER", pos + (o.gapAfter || 0), 300, { select: false });
  const song1 = seq.audio[2].add({ pi: scene.clip({ name: "Song 1", duration: F(9000) }), start: 0, end: F(at), srcIn: 0, components: [] });
  const song2 = seq.audio[2].add({ pi: scene.clip({ name: "Song 2", duration: F(9000) }), start: F(at + 1125), end: F(at + 1125 + 4000), srcIn: 0, components: [] });
  return { seq, fr, F, items, before, after, song1, song2, at, end: pos };
}
const snap = it => (it ? [it.start, it.end, it.srcIn].join("/") : "");
const synced = (ctx) => ctx.items.every(x => !x.a || (x.a.start === x.v.start && x.a.end === x.v.end && Math.abs(x.a.srcIn - x.v.srcIn) < 2));
const continuous = (ctx) => ctx.items.every((x, i) => !i || x.v.start === ctx.items[i - 1].v.end);
const total = (ctx) => (ctx.items[ctx.items.length - 1].v.end - ctx.items[0].v.start) / ctx.fr;

async function scenario(name, cfg, settings, make, drive, verify) {
  console.log(`\n■ ${name}`);
  const scene = makeMock(cfg);
  const ctx = make(scene);
  const m = load(scene, settings);
  await m.refresh(true);
  if (drive) await drive(m, ctx, scene);
  await verify(m, ctx, scene);
}

(async () => {
  await scenario("the brief: 14 clips, 52 s into the 45 s between two songs", {}, {},
    scene => film(scene),
    async (m, ctx) => { ctx.was = [ctx.before, ctx.after, { v: ctx.song1 }, { v: ctx.song2 }].map(x => snap(x.v) + snap(x.a)); m.state.typed = 1125; await m.apply(); },
    async (m, ctx, scene) => {
      check(total(ctx) === 1125, `the run is 45:00 to the frame (${total(ctx)} frames)`);
      check(ctx.items[0].v.start === ctx.F(ctx.at) && continuous(ctx), "it still starts where it did and has no gaps");
      check(ctx.items[13].v.end === ctx.song2.start, "it ends exactly where the next song starts");
      check(synced(ctx), "every clip's linked audio has the same cut and the same source frames as its picture");
      check([ctx.before, ctx.after, { v: ctx.song1 }, { v: ctx.song2 }].map(x => snap(x.v) + snap(x.a)).join() === ctx.was.join(), "the music and the clips either side are untouched");
      check(scene.project.txCount === 1, `one undo step (${scene.undo.join(", ")})`);
      check(scene.faults.length === 0, "no clip overlapped another or ran past its source at any point" + (scene.faults[0] ? ": " + scene.faults[0] : ""));
      const cuts = ctx.items.map((x, i) => [100, 90, 75, 110, 88, 96, 60, 105, 92, 84, 97, 101, 80, 122][i] - (x.v.end - x.v.start) / ctx.fr);
      check(Math.max(...cuts) - Math.min(...cuts) <= 1, `clips lost ${Math.min(...cuts)}–${Math.max(...cuts)} frames each`);
      check(!m.state.report.bad && /0:45:00/.test(m.state.report.head), `panel reports: ${m.state.report.head}`);
      check(m.state.plan && !m.state.plan.changed, "afterwards the panel sees the run is already the right length");
    });

  await scenario("target from the sequence In and Out", {}, { mode: "inout" },
    scene => { const c = film(scene); c.seq.inT = c.F(2250); c.seq.outT = c.F(2250 + 1200); return c; },
    async (m) => { await m.apply(); },
    async (m, ctx, scene) => {
      check(total(ctx) === 1200, `fits In→Out (${total(ctx)} frames)`);
      check(scene.faults.length === 0 && synced(ctx), "clean and in sync");
    });

  await scenario("no In/Out set", {}, { mode: "inout" }, scene => film(scene), null,
    async (m) => { check(m.state.target.error && !m.state.plan, `asks for them: "${m.state.target.error}"`); });

  await scenario("target from two markers", {}, { mode: "markers" },
    scene => { const c = film(scene); c.seq.markers = [{ t: c.F(100), name: "intro" }, { t: c.F(2250), name: "song out" }, { t: c.F(3375), name: "song in" }, { t: c.F(5000) }]; return c; },
    async (m, ctx) => { ctx.note = m.state.target.note; await m.apply(); },
    async (m, ctx, scene) => {
      check(/song out/.test(ctx.note) && /song in/.test(ctx.note), `picks the markers around the run: ${ctx.note}`);
      check(total(ctx) === 1125 && scene.faults.length === 0, "fits between them");
    });

  await scenario("fit to the gap before the next clip (lengthening)", {}, { mode: "next" },
    scene => film(scene, { lens: [100, 100, 100, 100], gapAfter: 30 }),
    async (m, ctx) => { ctx.afterWas = snap(ctx.after.v); await m.apply(); },
    async (m, ctx, scene) => {
      check(total(ctx) === 430 && ctx.items[3].v.end === ctx.after.v.start, "the run now meets the next clip");
      check(snap(ctx.after.v) === ctx.afterWas, "the next clip didn't move");
      check(synced(ctx) && scene.faults.length === 0 && scene.project.txCount === 1, "in sync, clean, one undo step");
    });

  await scenario("lengthening with too little spare media", {}, {},
    scene => film(scene, { lens: [100, 100, 100], noAfter: true, extra: [{ srcIn: 2, media: 104 }, { srcIn: 0, media: 100 }, { srcIn: 3, media: 110 }] }),
    async (m, ctx) => { m.state.typed = 360; await m.refresh(false); ctx.plan = m.state.plan; await m.apply(); },
    async (m, ctx, scene) => {
      check(ctx.plan.total === 314 && ctx.plan.noMedia === 46, "preview says it can only reach 314 frames, 46 short");
      check(total(ctx) === 314 && scene.faults.length === 0, "applies what it can without running past any source");
      check(m.state.report.lines.some(l => /Falls 1:21 short/.test(l)), `and says so: ${m.state.report.lines.find(l => /short/.test(l))}`);
    });

  await scenario("a clip in the way when lengthening", {}, {},
    scene => film(scene, { lens: [100, 100, 100], gapAfter: 10 }),
    async (m, ctx) => { m.state.typed = 340; ctx.afterWas = snap(ctx.after.v); await m.apply(); },
    async (m, ctx, scene) => {
      check(total(ctx) === 310 && snap(ctx.after.v) === ctx.afterWas, "stops at the next clip instead of overwriting it");
      check(m.state.report.lines.some(l => /in the way/.test(l)) && scene.faults.length === 0, "and says why it fell short");
    });

  await scenario("clips on two video tracks", {}, {},
    scene => film(scene, { lens: [100, 100, 100], extra: [{}, { track: 1, atrack: 1 }, {}] }),
    async (m) => { m.state.typed = 280; await m.apply(); },
    async (m, ctx, scene) => {
      check(/one video track/.test(m.state.problem.problem), `refuses: "${m.state.problem.problem}"`);
      check(scene.project.txCount === 0, "nothing was changed");
    });

  await scenario("an unselected clip in the middle of the run", {}, {},
    scene => film(scene, { lens: [100, 100, 100], extra: [{}, { select: false }, {}] }),
    async (m) => { m.state.typed = 280; await m.apply(); },
    async (m, ctx, scene) => {
      check(m.state.run.blocks.length >= 1 && scene.project.txCount === 0 && /Nothing was changed/.test(m.state.report.head), `blocked, nothing changed: ${m.state.run.blocks[0]}`);
    });

  await scenario("gaps inside the run", {}, {},
    scene => film(scene, { lens: [100, 100, 100], gapsBefore: [0, 8, 5] }),
    async (m, ctx) => { m.state.typed = 300; await m.refresh(false); ctx.plan = m.state.plan; await m.apply(); },
    async (m, ctx, scene) => {
      check(ctx.plan.gaps === 13 && ctx.plan.clips.every(c => !c.cutHead && !c.cutTail), "13 frames of gaps cover the cut, so no clip is trimmed");
      check(total(ctx) === 300 && continuous(ctx) && synced(ctx) && scene.faults.length === 0, "the run closes up, audio with it");
    });

  await scenario("slow-motion clips and a nest in the run", {}, {},
    scene => {
      const inner = scene.sequence("JM1_0200 · Warp 10%", { fps: 50 });
      inner.video[0].add({ pi: scene.clip({ name: "JM1_0200" }), start: 0, end: 400 * (TPS / 50), srcIn: 0 });
      inner.endTicks = () => 400 * (TPS / 50);
      const c = film(scene, { lens: [100, 100, 100, 100], extra: [{}, { speed: 0.5, srcIn: 100 }, { clip: inner.pi, speed: 0.5, srcIn: 50, noAudio: true }, {}] });
      scene.project.active = c.seq;
      return c;
    },
    async (m, ctx) => { ctx.rooms = m.state.run.clips.map(c => c.headRoom + "/" + c.tailRoom); m.state.typed = 372; await m.apply(); },
    async (m, ctx, scene) => {
      check(total(ctx) === 372 && continuous(ctx) && synced(ctx), "all four take the same 7-frame trim in sequence frames");
      check(ctx.items[1].v.speed === 0.5 && Math.abs(ctx.items[1].v.srcIn - ctx.F(100 + 3 * 0.5)) < 2, "the 50% clip keeps its speed; 3 timeline frames off its start is 1.5 source frames");
      check(ctx.rooms[1] === "200/1700" && ctx.rooms[2] === "100/200", `spare media is counted in timeline frames at 50% (${ctx.rooms[1]}, nest ${ctx.rooms[2]})`);
      check(scene.faults.length === 0, "clean");
    });

  await scenario("23.976 fps sequence", {}, {},
    scene => film(scene, { fps: 24000 / 1001, lens: [48, 61, 37, 90, 55] }),
    async (m) => { m.state.typed = 240; await m.apply(); },
    async (m, ctx, scene) => {
      const fr = ctx.fr;
      check(total(ctx) === 240, "lands on 240 frames");
      check(ctx.items.every(x => Number.isInteger(x.v.start / fr) && Number.isInteger(x.v.end / fr)), "every cut is on a whole frame of the sequence");
      check(scene.faults.length === 0 && synced(ctx), "clean and in sync");
    });

  await scenario("keep the end fixed, trim from the start only, one clip locked, minimum 40", {}, { anchor: "end", from: "start", minLen: 40 },
    scene => film(scene, { lens: [100, 45, 100, 100] }),
    async (m, ctx) => {
      m.state.locks[m.state.run.clips[2].key] = true;
      ctx.endWas = ctx.items[3].v.end; ctx.srcEnd = ctx.items.map(x => x.v.srcIn + (x.v.end - x.v.start));
      m.state.typed = 300; await m.apply();
    },
    async (m, ctx, scene) => {
      const lens = ctx.items.map(x => (x.v.end - x.v.start) / ctx.fr);
      check(total(ctx) === 300 && ctx.items[3].v.end === ctx.endWas, "the end stays put and the run is 300 frames");
      check(lens[2] === 100, "the locked clip is untouched");
      check(lens[1] === 40, `the short clip stops at the 40-frame minimum (${lens.join(", ")})`);
      check(ctx.items.every((x, i) => x.v.srcIn + (x.v.end - x.v.start) === ctx.srcEnd[i]), "every clip still ends on the same source frame: the trim came off the starts");
      check(scene.faults.length === 0 && synced(ctx) && scene.project.txCount === 1, "clean, in sync, one undo step");
    });

  await scenario("a Premiere that moves linked audio by itself", { linkFollows: true }, {},
    scene => film(scene, { lens: [100, 100, 100] }),
    async (m, ctx) => { m.state.typed = 280; await m.apply(); ctx.first = m.state.report; ctx.learned = store["splice.linkFollows.v1"]; },
    async (m, ctx) => {
      check(ctx.first.bad && /Cmd\+Z/.test(ctx.first.lines[0]), `Splice notices the audio went too far and says: "${ctx.first.lines[0].slice(0, 70)}…"`);
      check(ctx.learned === "yes", "and remembers how this Premiere behaves");
    });
  await scenario("…the same Premiere, second go", { linkFollows: true }, { _store: { "splice.linkFollows.v1": "yes" } },
    scene => film(scene, { lens: [100, 100, 100] }),
    async (m) => { m.state.typed = 280; await m.apply(); },
    async (m, ctx, scene) => {
      check(total(ctx) === 280 && synced(ctx) && scene.faults.length === 0 && !m.state.report.bad, "lands right, audio in sync");
    });

  await scenario("a Premiere whose 'set start' slides the clip instead of trimming it", { trimMode: "move" }, {},
    scene => film(scene, { lens: [100, 100, 100] }),
    async (m) => { m.state.typed = 280; await m.apply(); },
    async (m) => {
      check(m.state.report.bad || m.state.report.lines.some(l => /instead/.test(l)), `Splice reads the timeline back and reports it: "${m.state.report.head}"`);
    });

  await scenario("Premiere won't give source lengths", { noMediaLength: true }, {},
    scene => film(scene, { lens: [100, 100, 100], noAfter: true }),
    async (m, ctx) => { m.state.typed = 320; await m.refresh(false); ctx.plan = m.state.plan; m.state.typed = 280; await m.apply(); },
    async (m, ctx, scene) => {
      check(ctx.plan.total === 300 && ctx.plan.noMedia === 20, "lengthening is refused rather than guessed");
      check(total(ctx) === 280 && scene.faults.length === 0, "shortening still works");
    });

  await scenario("an L-cut: the last clip's audio runs on past its picture", {}, {},
    scene => { const c = film(scene, { lens: [100, 100, 100], noAfter: true }); c.items[2].a.end += c.F(20); return c; },
    async (m, ctx) => { ctx.aLen = (ctx.items[2].a.end - ctx.items[2].a.start) / ctx.fr; m.state.typed = 270; await m.apply(); },
    async (m, ctx, scene) => {
      const x = ctx.items[2];
      check(total(ctx) === 270 && !m.state.report.bad && scene.faults.length === 0, "the run still fits (the audio tail doesn't block it)");
      check(x.a.start === x.v.start && Math.abs(x.a.srcIn - x.v.srcIn) < 2, "that clip's audio starts with its picture and stays in sync");
      check((x.a.end - x.a.start) / ctx.fr === ctx.aLen - 5 && (x.a.end - x.v.end) / ctx.fr === 25, `its tail isn't trimmed with the picture's end: only the shared start is (${(x.a.end - x.a.start) / ctx.fr} frames, was ${ctx.aLen})`);
    });

  await scenario("a J-cut in the middle that would collide", {}, {},
    scene => { const c = film(scene, { lens: [100, 100, 100], noAfter: true }); c.items[0].a.end -= c.F(10); c.items[1].a.start -= c.F(10); c.items[1].a.srcIn -= c.F(10); return c; },
    async (m, ctx) => { ctx.was = ctx.items.map(x => snap(x.v) + snap(x.a)).join(); m.state.typed = 270; await m.apply(); },
    async (m, ctx, scene) => {
      check(m.state.report.bad && /run into/.test(m.state.report.lines[0]) && scene.project.txCount === 0, `refuses before touching anything: "${m.state.report.lines[0]}"`);
      check(ctx.items.map(x => snap(x.v) + snap(x.a)).join() === ctx.was, "timeline unchanged");
    });

  await scenario("a sound effect on the same audio track, in a gap in the run", {}, {},
    scene => { const c = film(scene, { lens: [100, 100, 100], gapsBefore: [0, 30, 0], noAfter: true }); c.fx = c.seq.audio[0].add({ pi: scene.clip({ name: "whoosh.wav" }), start: c.F(2250 + 105), end: c.F(2250 + 125), srcIn: 0, components: [] }); return c; },
    async (m, ctx) => { m.state.typed = 300; await m.apply(); },
    async (m, ctx, scene) => {
      check(m.state.report.bad && scene.project.txCount === 0 && scene.faults.length === 0, `refuses rather than overwrite it: "${m.state.report.lines[0]}"`);
    });

  await scenario("a new selection starts clean", {}, {},
    scene => film(scene, { lens: [100, 100, 100] }),
    async (m, ctx) => {
      m.state.typed = 280; await m.refresh(false);
      ctx.items[2].v.selected = false; await m.refresh(false);
    },
    async (m) => {
      check(m.state.typed === null && m.state.run.clips.length === 2 && !m.state.plan.changed, "a typed length isn't carried over to a different run");
    });

  console.log(`\n${checks - failures} of ${checks} checks passed`);
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
