/* Runs Grip (core + actions + panel) against the mock Premiere API. */
const vm = require("vm");
const fs = require("fs");
const path = require("path");
const { makeMock, TPS } = require("./mock-ppro");

const DIR = path.resolve(__dirname, "..");
let clock = 5_000_000;
Date.now = () => clock;   // the mock reads the same clock
let failures = 0;
let checks = 0;
const check = (c, m) => { checks++; if (!c) failures++; console.log(`    ${c ? "✓" : "✗"} ${m}`); };

function load(scene, store = {}) {
  const ctx = {
    console,
    setTimeout: (fn, ms) => setTimeout(fn, 0),   // no real waiting in tests
    setInterval: () => 0,
    localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } },
    Date: class extends Date { static now() { return clock; } },
    require: n => { if (n === "premierepro") return scene.ppro; throw new Error("no " + n); }
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  // load the scripts in the same order as index.html
  const html = fs.readFileSync(path.join(DIR, "index.html"), "utf8");
  const scripts = [...html.matchAll(/<script src="([^"]+)"><\/script>/g)].map(m => m[1]);
  for (const s of scripts) vm.runInContext(fs.readFileSync(path.join(DIR, s), "utf8"), ctx, { filename: s });
  return ctx.Grip;
}

async function finishWatches(G) {
  for (let i = 0; i < 100 && G.state.watches.length; i++) { clock += 3000; await G.runWatches(); }
}

async function scenario(name, cfg, values, build, verify) {
  console.log(`\n■ ${name}`);
  const sc = makeMock(cfg);
  const ctx = build(sc);
  const G = load(sc);
  const action = G.actions.find(a => a.id === "warp");
  Object.assign(action.values, values || {});
  await G.runAction("warp");
  await finishWatches(G);
  try { await verify(sc, ctx, G, G.state.cards.warp.result); } catch (e) { failures++; checks++; console.log("    ✗ threw " + e.stack); }
  if (process.env.LOG) console.log(G.logLines.map(l => "      " + l).join("\n"));
}

const warpOf = item => item.components.find(c => c.isWarp);
const warps = item => item.components.filter(c => c.isWarp).length;

(async () => {
  await scenario("three clips, 10%", {}, { smooth: 10 }, sc => {
    const seq = sc.sequence("Edit");
    const items = [0, 1, 2].map(i => sc.put(sc.project.active, sc.clip({ name: `C${i}.MP4` }), 0, i * 3, 3, 0, { select: true, effects: i === 1 ? [sc.lumetri()] : [] }));
    seq.audio[0].items.forEach(a => { a.selected = true; });   // audio selected too
    return { seq, items };
  }, async (sc, { items }, G, r) => {
    check(items.every(i => warps(i) === 1 && warpOf(i).p("Smoothness").value === 10), "each clip has one Warp at 10%");
    check(sc.undo.filter(l => /^Grip/.test(l)).length === 2, `two undo steps for the whole click (${sc.undo.join(" | ")})`);
    check(r.head === "Stabilised 3 clips at 10%", "result: " + r.head);
    check(G.state.cards.warp.statusText === "Analysis finished.", "status after analysis: " + G.state.cards.warp.statusText);
  });

  await scenario("clip that already has Warp gets the new smoothness", {}, { smooth: 30 }, sc => {
    sc.sequence("Edit");
    const a = sc.put(sc.project.active, sc.clip({ name: "A.MP4" }), 0, 0, 3, 0, { select: true });
    const w = sc.warpComp(); w.addedAt = clock - 999999; w.attached = true; a.components.push(w);
    const b = sc.put(sc.project.active, sc.clip({ name: "B.MP4" }), 0, 3, 3, 0, { select: true });
    return { a, b };
  }, async (sc, { a, b }, G, r) => {
    check(warps(a) === 1 && warpOf(a).p("Smoothness").value === 30, "A still has one Warp, now 30%");
    check(warps(b) === 1 && warpOf(b).p("Smoothness").value === 30, "B gets Warp at 30%");
    check(/Stabilised 1 clip at 30%, and updated 1 that already had it/.test(r.head), "result: " + r.head);
  });

  await scenario("only clips that already have Warp", {}, { smooth: 5 }, sc => {
    sc.sequence("Edit");
    const a = sc.put(sc.project.active, sc.clip({ name: "A.MP4" }), 0, 0, 3, 0, { select: true });
    const w = sc.warpComp(); w.addedAt = clock - 999999; w.attached = true; a.components.push(w);
    return { a };
  }, async (sc, { a }, G, r) => {
    check(warpOf(a).p("Smoothness").value === 5, "set to 5%");
    check(r.head === "Set 1 clip to 5%", "result: " + r.head);
    check(G.state.watches.length === 0 && !G.state.cards.warp.statusText, "no analysis to wait for");
  });

  await scenario("skips speed-changed, reversed clips and adjustment layers", {}, {}, sc => {
    sc.sequence("Edit");
    const p = (n, t, o) => sc.put(sc.project.active, sc.clip({ name: n }), 0, t, 2, 0, Object.assign({ select: true }, o));
    const slow = p("Slow.MP4", 0, { speed: 0.5 });
    const rev = p("Rev.MP4", 2); rev.reversed = true;
    const adj = p("Adj", 4); adj.adj = true;
    const ok = p("OK.MP4", 6);
    return { slow, rev, adj, ok };
  }, async (sc, { slow, rev, adj, ok }, G, r) => {
    check(!warps(slow) && !warps(rev) && !warps(adj), "none of them got Warp");
    check(warps(ok) === 1, "the normal clip did");
    check(r.lines.length === 3 && /Gimbal nests it first/.test(r.lines[0]), "explains why: " + r.lines.join(" | "));
  });

  for (const [label, cfg] of [
    ["Warp's buttons can't be read", { buttonParams: true }],
    ["first write ignored", { ignoreSets: 1 }],
    ["first two writes ignored", { ignoreSets: 2, buttonParams: true }],
    ["smoothness reset when analysis finishes", { resetOnAnalysis: true }]
  ]) {
    await scenario(`Premiere quirk: ${label}`, cfg, { smooth: 10 }, sc => {
      sc.sequence("Edit");
      return { items: [0, 1].map(i => sc.put(sc.project.active, sc.clip({ name: `C${i}.MP4` }), 0, i * 3, 3, 0, { select: true })) };
    }, async (sc, { items }, G, r) => {
      check(items.every(i => warpOf(i).p("Smoothness").value === 10), `both at 10% (got ${items.map(i => warpOf(i).p("Smoothness").value).join(", ")})`);
      check(r.lines.length === 0 && G.state.cards.warp.statusText === "Analysis finished.", "no warnings");
    });
  }

  await scenario("smoothness never takes: says so", { neverSets: true }, { smooth: 10 }, sc => {
    sc.sequence("Edit");
    sc.put(sc.project.active, sc.clip({ name: "A.MP4" }), 0, 0, 3, 0, { select: true });
    return {};
  }, async (sc, x, G, r) => {
    check(/kept its own settings on A.MP4/.test(r.lines[0] || ""), "result warns: " + r.lines[0]);
    check(G.logLines.some(l => /Warp Stabilizer controls: .*Smoothness=50/.test(l) || /controls: .*Smoothness=50/.test(l)), "log lists Warp's controls");
  });

  await scenario("custom smoothness 7.5", {}, { smooth: 7.5 }, sc => {
    sc.sequence("Edit");
    return { a: sc.put(sc.project.active, sc.clip({ name: "A.MP4" }), 0, 0, 3, 0, { select: true }) };
  }, async (sc, { a }) => {
    check(warpOf(a).p("Smoothness").value === 7.5, "7.5%");
  });

  // Result: Smooth Motion / No Motion
  const two = sc => { sc.sequence("Edit"); return { items: [0, 1].map(i => sc.put(sc.project.active, sc.clip({ name: `C${i}.MP4` }), 0, i * 3, 3, 0, { select: true })) }; };
  const vals = (items, k) => items.map(i => warpOf(i).p(k).value).join(", ");
  for (const base of [0, 1]) {
    await scenario(`No motion (menus count from ${base})`, { menuBase: base }, { result: "none", smooth: 10 }, two, async (sc, { items }, G, r) => {
      check(items.every(i => warpOf(i).p("Result").value === 1 + base), `Result = No Motion (${1 + base}) on both (got ${vals(items, "Result")})`);
      check(items.every(i => warpOf(i).p("Smoothness").value === 50), "Smoothness left alone (Premiere ignores it for No Motion)");
      check(r.head === "Stabilised 2 clips with No motion" && !r.lines.length, "result: " + r.head);
      const a = G.actions.find(x => x.id === "warp");
      check(a.button({ video: 2 }, a.values) === "Stabilise 2 clips · No motion", "button: " + a.button({ video: 2 }, a.values));
      check(a.settings.find(x => x.key === "smooth").showIf(a.values) === false, "smoothness row hidden");
    });
    await scenario(`Smooth motion 10% (menus count from ${base})`, { menuBase: base }, { result: "smooth", smooth: 10 }, two, async (sc, { items }, G, r) => {
      check(items.every(i => warpOf(i).p("Result").value === base && warpOf(i).p("Smoothness").value === 10), `Smooth Motion at 10% (got Result ${vals(items, "Result")}, Smoothness ${vals(items, "Smoothness")})`);
    });
  }
  await scenario("can't read an unattached effect: works it out from the one it just added", { menuBase: 1, detachedUnreadable: true }, { result: "none" }, two, async (sc, { items }, G) => {
    check(items.every(i => warpOf(i).p("Result").value === 2), `No Motion (2) (got ${vals(items, "Result")})`);
    check(G.logLines.some(l => /count from 1 \(worked out from a newly added effect\)/.test(l)), "log says how it worked it out");
  });
  await scenario("clip already on No Motion → Smooth 30%, only existing clips", { menuBase: 0, detachedUnreadable: true }, { result: "smooth", smooth: 30 }, sc => {
    sc.sequence("Edit");
    const a = sc.put(sc.project.active, sc.clip({ name: "A.MP4" }), 0, 0, 3, 0, { select: true });
    const w = sc.warpComp(); w.addedAt = clock - 999999; w.attached = true; w.p("Result").value = 1; a.components.push(w);
    return { a };
  }, async (sc, { a }, G, r) => {
    check(warpOf(a).p("Result").value === 0 && warpOf(a).p("Smoothness").value === 30, `back to Smooth Motion at 30% (got ${warpOf(a).p("Result").value}, ${warpOf(a).p("Smoothness").value})`);
    check(r.head === "Set 1 clip to 30%", "result: " + r.head);
  });
  await scenario("menus can't be worked out: says so instead of guessing", { menuBase: 0, detachedUnreadable: true }, { result: "none" }, sc => {
    sc.sequence("Edit");
    const a = sc.put(sc.project.active, sc.clip({ name: "A.MP4" }), 0, 0, 3, 0, { select: true });
    const w = sc.warpComp(); w.addedAt = clock - 999999; w.attached = true; w.p("Method").value = 0; a.components.push(w);
    return { a };
  }, async (sc, { a }, G, r) => {
    check(warpOf(a).p("Result").value === 0, "Result untouched");
    check(/Couldn't switch Warp to No Motion/.test(r.lines[0] || ""), "explains: " + r.lines[0]);
  });
  await scenario("No motion with Premiere ignoring the first write", { menuBase: 1, ignoreSets: 1, buttonParams: true }, { result: "none" }, two, async (sc, { items }, G, r) => {
    check(items.every(i => warpOf(i).p("Result").value === 2) && !r.lines.length, `No Motion on both (got ${vals(items, "Result")})`);
  });

  console.log("\n■ menu numbering remembered for next time");
  {
    const sc = makeMock({ menuBase: 1 });
    two(sc);
    const store = {};
    let G = load(sc, store);
    await G.runAction("warp");
    check(JSON.parse(store["grip.warp.menuBase"]).base === 1, "stored: menus count from 1");
    const sc2 = makeMock({ menuBase: 1, detachedUnreadable: true });
    const { items } = two(sc2);
    items.forEach(i => { const w = sc2.warpComp(); w.attached = true; w.addedAt = clock - 999999; w.p("Method").value = 1; i.components.push(w); });   // Method changed: can't infer
    G = load(sc2, store);
    G.actions.find(x => x.id === "warp").values.result = "none";
    await G.runAction("warp");
    check(items.every(i => warpOf(i).p("Result").value === 2), "uses the remembered numbering");
  }

  console.log("\n■ selection count and remembered settings");
  {
    const sc = makeMock({});
    sc.sequence("Edit");
    [0, 1].forEach(i => sc.put(sc.project.active, sc.clip({ name: `C${i}.MP4` }), 0, i * 3, 3, 0, { select: true }));
    sc.project.active.audio[0].items.forEach(a => { a.selected = true; });
    const store = {};
    let G = load(sc, store);
    await G.pollSelection();
    check(G.state.sel.video === 2, "counts 2 video clips (audio ignored)");
    const a = G.actions.find(x => x.id === "warp");
    check(a.button(G.state.sel, a.values) === "Stabilise 2 clips at 10%", "button: " + a.button(G.state.sel, a.values));
    a.values.smooth = 30;
    G.store.set("action.warp", a.values);
    G = load(sc, store);
    check(G.actions.find(x => x.id === "warp").values.smooth === 30, "30% remembered after reopening");
  }

  console.log(`\n${checks - failures}/${checks} checks passed`);
  process.exit(failures ? 1 : 0);
})();
