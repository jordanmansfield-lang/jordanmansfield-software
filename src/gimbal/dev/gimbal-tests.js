/* Runs Gimbal's main.js against the mock Premiere API in a set of scenarios. */
const Module = require("module");
const path = require("path");
const { makeMock, TPS } = require("./mock-ppro");

let clock = 1_000_000;
Date.now = () => clock;
const store = {};
global.localStorage = { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } };

function load(scene, settings) {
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
  Object.assign(m.state.settings, settings || {});
  return m;
}

async function drain(m, maxTicks = 400) {
  for (let i = 0; i < maxTicks; i++) {
    const live = m.state.queue.filter(q => q.state === "waiting" || q.state === "analysing");
    if (!live.length) return i;
    while (m.state.busy) await new Promise(r => setImmediate(r));   // let a running check finish first
    clock += 2000;
    await m.tick();
  }
  throw new Error("queue never finished");
}

const sec = s => Math.round(s * TPS);
const S = t => (t / TPS).toFixed(3);
let failures = 0;
let checks = 0;
function check(cond, msg) {
  checks++;
  if (!cond) { failures++; console.log("    ✗ " + msg); } else console.log("    ✓ " + msg);
}
const approx = (a, b, tol = 1000) => Math.abs(a - b) <= tol;

function warpOf(nest) {
  const it = nest.video[0].items[0];
  return it && it.components.find(c => c.isWarp);
}
function nestItemAt(seq, track, t) {
  return seq.video[track].items.find(i => approx(i.start, sec(t), sec(0.001)));
}

async function scenario(name, cfg, settings, build, verify) {
  console.log(`\n■ ${name}`);
  const scene = makeMock(cfg);
  const ctx = build(scene);
  const m = load(scene, settings);
  await m.run();
  while (m.state.busy) await new Promise(r => setImmediate(r));
  const ticks = await drain(m);
  if (process.env.LOG) console.log(m.state.log.map(l => "      " + l).join("\n"));
  try { await verify(scene, ctx, m, ticks); } catch (e) { failures++; console.log("    ✗ threw: " + e.stack); console.log(m.state.log.map(l => "      " + l).join("\n")); }
}

(async () => {
  // 1. The main case: 4K 50p clips in a 1080 25p timeline at 50%, trimmed, graded, with neighbours.
  await scenario("4K 50p clips in a 1080 25p edit, 4K nest, 10%", {}, { size: "uhd", smooth: 10 }, sc => {
    const seq = sc.sequence("Wedding edit", { w: 1920, h: 1080, fps: 25 });
    const a = sc.clip({ name: "JM1_0084.MP4" });
    const b = sc.clip({ name: "JM1_0085.MP4" });
    const c = sc.clip({ name: "JM1_0086.MP4" });
    sc.put(seq, a, 0, 0, 3, 1);
    sc.put(seq, b, 0, 3, 4, 2.5, { select: true, scale: 50, position: [0.52, 0.48], effects: [sc.lumetri()] });
    sc.put(seq, c, 0, 7, 2, 0, { select: true, scale: 56 });
    return { seq, a, b, c };
  }, async (sc, { seq, b, c }, m) => {
    const n1 = nestItemAt(seq, 0, 3);
    const n2 = nestItemAt(seq, 0, 7);
    check(n1 && n1.pi.seq, "JM1_0085 replaced by a nest at 3s");
    check(n1 && approx(n1.end, sec(7), sec(0.001)), "nest ends exactly where the clip did (7s)");
    const nest = n1.pi.seq;
    check(nest.w === 3840 && nest.h === 2160, `nest is 3840x2160 (got ${nest.w}x${nest.h})`);
    check(nest.fps === 50, `nest runs at the clip's 50 fps (got ${nest.fps})`);
    const inner = nest.video[0].items[0];
    check(nest.video[0].items.length === 1 && inner.start === 0, "one clip inside, starting at 0");
    check(approx(inner.srcIn, sec(2.5), sec(0.001)) && approx(inner.end - inner.start, sec(4), sec(0.001)), `inside: source 2.5s for 4s (got ${S(inner.srcIn)} for ${S(inner.end - inner.start)})`);
    check(inner.components.find(x => x.mn === "AE.ADBE Motion").p("Scale").value === 100, "clip fills the 4K nest at 100%");
    check(nest.audio.every(t => !t.items.length), "no audio inside the nest");
    const w = warpOf(nest);
    check(w && w.p("Smoothness").value === 10, "Warp Stabilizer at 10% smoothness");
    check(w && w.p("Method").value === 3 && w.p("Framing").value === 2, "Method/Framing left at defaults");
    const mo = n1.components.find(x => x.mn === "AE.ADBE Motion");
    check(mo.p("Scale").value === 50, `nest scaled 50% in the 1080 edit (got ${mo.p("Scale").value})`);
    check(mo.p("Position").value[0] === 0.52 && mo.p("Position").value[1] === 0.48, "position carried over");
    check(n2 && n2.pi.seq && n2.components.find(x => x.mn === "AE.ADBE Motion").p("Scale").value === 56, "punched-in clip keeps its 56% framing");
    check(seq.video[0].items.length === 3 && nestItemAt(seq, 0, 0).pi.name === "JM1_0084.MP4", "the unselected neighbour is untouched");
    const a1 = seq.audio[0].items.map(i => `${i.pi.name}@${S(i.start)}`).join(", ");
    check(seq.audio[0].items.length === 3 && seq.audio.slice(1).every(t => !t.items.length), `original audio left alone (${a1})`);
    check(b.marks === null || (b.marks && b.marks.in === 0), "source clip marks restored");
    check(m.state.report.notes.some(x => /Lumetri Color stayed behind/.test(x)), "report mentions Lumetri stayed behind");
    check(m.state.queue.every(q => q.state === "done"), "both nests analysed");
    check(sc.project.active === seq, "the edit is the active sequence again");
    check(!sc.project.open.has(nest), "finished nest tab closed");
  });

  // 2. One at a time: only one analysis running at once.
  await scenario("queue runs one analysis at a time", {}, { queue: "one" }, sc => {
    const seq = sc.sequence("Edit");
    for (let i = 0; i < 4; i++) sc.put(seq, sc.clip({ name: `C${i}.MP4` }), 0, i * 3, 3, 1, { select: true, scale: 50 });
    return { seq };
  }, async (sc, { seq }, m) => {
    // re-run the queue manually to watch concurrency
    check(m.state.queue.length === 4 && m.state.queue.every(q => q.state === "done"), "4 nests stabilised");
    const starts = seq.video[0].items.map(i => warpOf(i.pi.seq).addedAt).sort((a, b) => a - b);
    check(starts.every((t, i) => i === 0 || t - starts[i - 1] >= 30000), "each Warp added only after the previous finished");
  });

  await scenario("all at once", {}, { queue: "all" }, sc => {
    const seq = sc.sequence("Edit");
    for (let i = 0; i < 4; i++) sc.put(seq, sc.clip({ name: `C${i}.MP4` }), 0, i * 3, 3, 1, { select: true, scale: 50 });
    return { seq };
  }, async (sc, { seq }) => {
    const starts = seq.video[0].items.map(i => warpOf(i.pi.seq).addedAt);
    check(Math.max(...starts) - Math.min(...starts) < 3000, "all four Warps added together");
  });

  // 3. HD nest for a 4K clip: clip scaled 50% inside, nest 100% in a 1080 edit.
  await scenario("HD nest, 4K clip", {}, { size: "hd" }, sc => {
    const seq = sc.sequence("Edit");
    sc.put(seq, sc.clip({ name: "A.MP4" }), 0, 0, 3, 0, { select: true, scale: 50 });
    return { seq };
  }, async (sc, { seq }) => {
    const n = seq.video[0].items[0];
    const nest = n.pi.seq;
    check(nest.w === 1920 && nest.h === 1080, "nest is 1920x1080");
    check(nest.video[0].items[0].components.find(x => x.mn === "AE.ADBE Motion").p("Scale").value === 50, "4K clip at 50% inside");
    check(n.components.find(x => x.mn === "AE.ADBE Motion").p("Scale").value === 100, "nest at 100% in the edit");
  });

  // 4. Match clip with a 1080 clip in a 4K timeline
  await scenario("Match clip: 1080 clip in a 4K edit", {}, { size: "clip" }, sc => {
    const seq = sc.sequence("Edit", { w: 3840, h: 2160 });
    sc.put(seq, sc.clip({ name: "B.MP4", w: 1920, h: 1080 }), 0, 0, 3, 0, { select: true, scale: 200 });
    return { seq };
  }, async (sc, { seq }) => {
    const n = seq.video[0].items[0];
    check(n.pi.seq.w === 1920, "nest matches the clip (1920)");
    check(n.components.find(x => x.mn === "AE.ADBE Motion").p("Scale").value === 200, "nest keeps the 200% framing");
  });

  // 5. createSequenceFromMedia ignores marks → refilled from marks
  await scenario("new sequence ignores In/Out marks", { respectMarks: false }, {}, sc => {
    const seq = sc.sequence("Edit");
    sc.put(seq, sc.clip({ name: "A.MP4" }), 0, 5, 4, 6, { select: true, scale: 50 });
    return { seq };
  }, async (sc, { seq }) => {
    const inner = seq.video[0].items[0].pi.seq.video[0].items[0];
    check(approx(inner.srcIn, sec(6), sec(0.001)) && inner.start === 0 && approx(inner.end, sec(4), sec(0.001)), `nest trimmed to source 6s for 4s (got ${S(inner.srcIn)} for ${S(inner.end)})`);
  });

  // 6. Marks ignored everywhere → trimmed by hand
  await scenario("marks ignored everywhere → trimmed by hand", { respectMarks: false, overwriteMarks: false }, {}, sc => {
    const seq = sc.sequence("Edit");
    sc.put(seq, sc.clip({ name: "A.MP4" }), 0, 5, 4, 6, { select: true, scale: 50 });
    return { seq };
  }, async (sc, { seq }) => {
    const n = seq.video[0].items[0];
    const inner = n.pi.seq.video[0].items[0];
    check(n.pi.seq && approx(inner.srcIn, sec(6), sec(0.001)) && inner.start === 0 && approx(inner.end, sec(4), sec(0.001)), `nest trimmed to source 6s for 4s (got ${S(inner.srcIn)} @${S(inner.start)} for ${S(inner.end - inner.start)})`);
  });

  await scenario("…and if Premiere's start-trim moves instead, the clip is skipped safely", { respectMarks: false, overwriteMarks: false, trimMode: "move" }, {}, sc => {
    const seq = sc.sequence("Edit");
    const v = sc.put(seq, sc.clip({ name: "A.MP4" }), 0, 5, 4, 6, { select: true, scale: 50 });
    return { seq, v };
  }, async (sc, { seq, v }, m) => {
    check(seq.video[0].items.length === 1 && seq.video[0].items[0] === v, "original clip still there, untouched");
    check(sc.project.sequences.length === 1, "half-made nest removed from the project");
    check(m.state.report.errors.length === 1, "reported: " + m.state.report.errors[0]);
  });

  // 7. Out mark treated as inclusive (one frame long) → end trimmed
  await scenario("Out mark adds a frame", { outInclusive: true }, {}, sc => {
    const seq = sc.sequence("Edit");
    sc.put(seq, sc.clip({ name: "A.MP4" }), 0, 0, 3, 1, { select: true, scale: 50 });
    sc.put(seq, sc.clip({ name: "N.MP4" }), 0, 3, 3, 1);
    return { seq };
  }, async (sc, { seq }) => {
    const items = seq.video[0].getTrackItems();
    check(items.length === 2 && approx(items[0].end, sec(3), sec(0.001)) && approx(items[1].start, sec(3), sec(0.001)), "nest is exactly 3s; next clip untouched");
  });

  // 8. Slowed clip: nest = source length, gap left, note
  await scenario("clip already at 50%", {}, {}, sc => {
    const seq = sc.sequence("Edit");
    sc.put(seq, sc.clip({ name: "S.MP4" }), 0, 0, 4, 3, { select: true, speed: 0.5, scale: 50 });
    sc.put(seq, sc.clip({ name: "N.MP4" }), 0, 4, 2, 0);
    return { seq };
  }, async (sc, { seq }, m) => {
    const items = seq.video[0].getTrackItems();
    const inner = items[0].pi.seq && items[0].pi.seq.video[0].items[0];
    check(items.length === 2 && items[0].pi.seq && approx(items[0].end, sec(2), sec(0.001)), `nest is the 2s of source it played (ends ${S(items[0].end)})`);
    check(inner && approx(inner.srcIn, sec(3), sec(0.001)), `nest starts at source 3s (got ${inner && S(inner.srcIn)})`);
    check(approx(items[1].start, sec(4), sec(0.001)), "next clip untouched");
    check(m.state.report.gaps.length === 1, "tells you to set the nest to 50%: " + m.state.report.gaps[0]);
    check(warpOf(items[0].pi.seq), "stabilised");
  });

  // 9. Things it should skip
  await scenario("skips nests, sped-up, reversed and multicam clips", {}, {}, sc => {
    const seq = sc.sequence("Edit");
    const inner = sc.sequence("Old nest");
    sc.project.active = seq;
    sc.put(seq, inner.pi, 0, 0, 2, 0, { select: true, noAudio: true });
    sc.put(seq, sc.clip({ name: "F.MP4" }), 0, 2, 2, 0, { select: true, speed: 2 });
    const r = sc.put(seq, sc.clip({ name: "R.MP4" }), 0, 4, 2, 0, { select: true });
    r.reversed = true;
    sc.put(seq, sc.clip({ name: "M.MP4", multicam: true }), 0, 6, 2, 0, { select: true });
    sc.put(seq, sc.clip({ name: "OK.MP4" }), 0, 8, 2, 0, { select: true, scale: 50 });
    return { seq };
  }, async (sc, { seq }, m) => {
    check(m.state.report.skipped.length === 4, "4 skipped: " + m.state.report.skipped.join(" | "));
    check(m.state.report.nested === 1, "the normal clip was nested");
  });

  // 10. "Individual clips" mode: stops after the first, leaves no orphan nest
  await scenario("timeline set to insert sequences as individual clips", { nestMode: "individual" }, {}, sc => {
    const seq = sc.sequence("Edit");
    sc.put(seq, sc.clip({ name: "A.MP4" }), 0, 0, 3, 0, { select: true, scale: 50 });
    sc.put(seq, sc.clip({ name: "B.MP4" }), 0, 3, 3, 0, { select: true, scale: 50 });
    return { seq };
  }, async (sc, { seq }, m) => {
    check(m.state.report.errors.length === 1 && /Insert and overwrite sequences as nests/.test(m.state.report.errors[0]), "stops with the toggle instructions");
    check(m.state.report.nested === 0 && m.state.queue.length === 0, "nothing queued");
    check(sc.project.sequences.length === 1, "the unused nest was removed");
    check(seq.video[0].getTrackItems()[1].pi.name === "B.MP4", "second clip never touched");
  });

  // 11. Remove audio
  await scenario("audio: remove", { removeTakesLinked: true }, { audio: "remove" }, sc => {
    const seq = sc.sequence("Edit");
    sc.put(seq, sc.clip({ name: "A.MP4" }), 0, 0, 3, 0, { select: true, scale: 50 });
    sc.put(seq, sc.clip({ name: "B.MP4" }), 0, 3, 3, 0);
    return { seq };
  }, async (sc, { seq }) => {
    check(seq.audio[0].items.length === 1 && seq.audio[0].items[0].pi.name === "B.MP4", "A's audio removed, B's kept");
  });

  // 12. Nest that comes with an empty audio clip, and A1 is busy
  await scenario("nest brings empty audio; A1 busy under the clip", { nestBringsAudio: true }, {}, sc => {
    const seq = sc.sequence("Edit");
    sc.put(seq, sc.clip({ name: "A.MP4" }), 0, 0, 3, 0, { select: true, scale: 50 });
    return { seq };
  }, async (sc, { seq }) => {
    check(seq.audio[0].items.length === 1 && seq.audio[0].items[0].pi.name === "A.MP4", "original audio on A1 untouched");
    check(seq.audio.slice(1).every(t => t.items.length === 0), "the nest's empty audio was removed");
  });

  // 13. 59.94 clip in a 25p edit: frames don't line up; never overwrite the next clip
  await scenario("59.94 fps clip in a 25 fps edit", {}, {}, sc => {
    const seq = sc.sequence("Edit");
    sc.put(seq, sc.clip({ name: "A.MP4", fps: 59.94 }), 0, 0, 3, 1.04, { select: true, scale: 50 });
    sc.put(seq, sc.clip({ name: "N.MP4" }), 0, 3, 3, 0);
    return { seq };
  }, async (sc, { seq }) => {
    const items = seq.video[0].getTrackItems();
    check(approx(items[items.length - 1].start, sec(3), sec(0.001)) && items[items.length - 1].pi.name === "N.MP4" && approx(items[items.length - 1].srcIn, 0, 10), "next clip not overwritten");
    check(items[0].pi.seq && items[0].pi.seq.fps === 59.94, "nest at 59.94 fps");
    check(items.every(i => i.pi.seq || i.pi.name === "N.MP4"), `no leftover sliver of the original (${items.map(i => i.pi.name + "@" + S(i.start) + "-" + S(i.end)).join(", ")})`);
  });

  // 14. Method/framing menus, counted from 1
  await scenario("Perspective + Crop, menus counted from 1", { menuBase: 1 }, { method: "perspective", framing: "crop", smooth: 30 }, sc => {
    const seq = sc.sequence("Edit");
    sc.put(seq, sc.clip({ name: "A.MP4" }), 0, 0, 3, 0, { select: true, scale: 50 });
    return { seq };
  }, async (sc, { seq }) => {
    const w = warpOf(seq.video[0].items[0].pi.seq);
    check(w.p("Method").value === 3 && w.p("Framing").value === 2 && w.p("Smoothness").value === 30, `Method=3, Framing=2 (1-based), Smoothness 30 (got ${w.p("Method").value}, ${w.p("Framing").value}, ${w.p("Smoothness").value})`);
  });
  await scenario("Position + Stabilise only, menus counted from 0", { menuBase: 0 }, { method: "position", framing: "only" }, sc => {
    const seq = sc.sequence("Edit");
    sc.put(seq, sc.clip({ name: "A.MP4" }), 0, 0, 3, 0, { select: true, scale: 50 });
    return { seq };
  }, async (sc, { seq }) => {
    const w = warpOf(seq.video[0].items[0].pi.seq);
    check(w.p("Method").value === 0 && w.p("Framing").value === 0, `Method=0, Framing=0 (got ${w.p("Method").value}, ${w.p("Framing").value})`);
  });

  // 15. Picking up unstabilised nests from an earlier session
  console.log("\n■ resume: nests left in the bin from an earlier session");
  {
    const sc = makeMock({});
    const seq = sc.sequence("Edit");
    for (let i = 0; i < 3; i++) sc.put(seq, sc.clip({ name: `C${i}.MP4` }), 0, i * 3, 3, 0, { select: true, scale: 50 });
    let m = load(sc, { queue: "one" });
    await m.run();
    clock += 2000; await m.tick();   // first Warp added, then Premiere "quits"
    m = load(sc, { queue: "one" });
    await m.scanBin();
    check(m.state.pending && m.state.pending.length === 3, `found 3 unfinished nests (got ${m.state.pending && m.state.pending.length})`);
    clock += 60000;                   // the first one finished in the meantime
    m.state.pending = null;
    await m.scanBin();
    check(m.state.pending && m.state.pending.length === 2, "2 still need Warp after the first finished");
    m.state.queue = m.state.pending; m.state.pending = null;
    await drain(m);
    check(seq.video[0].items.every(i => warpOf(i.pi.seq)), "all three stabilised");
  }

  // 17. Ways Premiere might refuse the smoothness
  for (const [label, cfg] of [
    ["Warp's buttons can't be read", { buttonParams: true }],
    ["first write after adding Warp is ignored", { ignoreSets: 1 }],
    ["first two writes ignored", { buttonParams: true, ignoreSets: 2 }],
    ["Smoothness reset when analysis finishes", { resetOnAnalysis: true }]
  ]) {
    await scenario(`smoothness 10%: ${label}`, cfg, { smooth: 10 }, sc => {
      const seq = sc.sequence("Edit");
      sc.put(seq, sc.clip({ name: "A.MP4" }), 0, 0, 3, 0, { select: true, scale: 50 });
      return { seq };
    }, async (sc, { seq }, m) => {
      const w = warpOf(seq.video[0].items[0].pi.seq);
      check(w && w.p("Smoothness").value === 10, `Smoothness is 10 (got ${w && w.p("Smoothness").value})`);
      check(m.state.queue.every(q => q.state === "done" && !q.warn), "no warning in the panel");
      check(m.state.log.some(l => /Warp controls: .*Smoothness=50/.test(l)), "log lists Warp's controls");
    });
  }
  await scenario("smoothness never takes: says so instead of claiming success", { neverSets: true }, { smooth: 10 }, sc => {
    const seq = sc.sequence("Edit");
    sc.put(seq, sc.clip({ name: "A.MP4" }), 0, 0, 3, 0, { select: true, scale: 50 });
    return { seq };
  }, async (sc, { seq }, m) => {
    check(m.state.queue[0].warn === true, "nest flagged");
    check(m.state.log.some(l => /Smoothness stayed at 50/.test(l)), "log says Smoothness stayed at 50");
  });

  // 18. Fixing nests that already exist
  console.log("\n■ update selected nests to 30%");
  {
    const sc = makeMock({ ignoreSets: 1 });
    const seq = sc.sequence("Edit");
    for (let i = 0; i < 2; i++) sc.put(seq, sc.clip({ name: `C${i}.MP4` }), 0, i * 3, 3, 0, { select: true, scale: 50 });
    sc.put(seq, sc.clip({ name: "Plain.MP4" }), 0, 6, 3, 0);
    let m = load(sc, { smooth: 10, queue: "all" });
    await m.run();
    while (m.state.busy) await new Promise(r => setImmediate(r));
    await drain(m);
    // a nest made by 1.0.0 that got left at 50%
    const nests = seq.video[0].getTrackItems().filter(i => i.pi.seq);
    warpOf(nests[0].pi.seq).p("Smoothness").value = 50;
    seq.video[0].items.forEach(i => { i.selected = true; });
    await m.pollSelection();
    check(m.state.selectedNests === 2 && m.state.selectedCount === 1, `panel sees 2 nests + 1 clip selected (got ${m.state.selectedNests} + ${m.state.selectedCount})`);
    m.state.settings.smooth = 30;
    await m.updateNests();
    check(nests.every(n => warpOf(n.pi.seq).p("Smoothness").value === 30), "both nests now at 30%");
    check(nests.every(n => / · Warp 30%$/.test(n.pi.name)), `nests renamed (${nests.map(n => n.pi.name).join(", ")})`);
    check(m.state.report.updated === 2 && !m.state.report.errors.length, "report: updated 2");
    check(seq.video[0].getTrackItems().find(i => i.pi.name === "Plain.MP4"), "plain clip left alone");
  }

  // 16. Popup calibration logic
  console.log("\n■ menu calibration");
  {
    const sc = makeMock({});
    const m = load(sc);
    check(m.calibrate(3, 2) === 0 && m.calibrate(4, 3) === 1, "reads 0- and 1-based menus");
    check(m.calibrate(3, 3) === null && m.calibrate(undefined, undefined) === null, "refuses when unsure");
  }

  console.log(`\n${checks - failures}/${checks} checks passed`);
  process.exit(failures ? 1 : 0);
})();
