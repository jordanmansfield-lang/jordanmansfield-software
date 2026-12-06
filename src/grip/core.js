/*
 * Grip core: the shared helpers every action uses.
 *
 * An action lives in its own file under actions/ and registers itself with
 * Grip.define({...}). This file holds the plumbing they share: reading the
 * selection, running undoable Premiere edits, finding effects and their
 * controls, and writing values in a way that checks they actually took.
 */

/* global localStorage, setTimeout */

(function (root) {
  const ppro = require("premierepro");
  const TPS = 254016000000;   // Premiere ticks per second

  const Grip = {
    ppro,
    TPS,
    VERSION: "1.1.1",
    actions: [],
    logLines: [],
    onLog: null
  };

  /* ---------------------------------------------------------------- log */

  Grip.log = function (msg) {
    const d = new Date();
    const t = [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, "0")).join(":");
    Grip.logLines.push(`${t}  ${msg}`);
    if (Grip.logLines.length > 800) Grip.logLines.splice(0, Grip.logLines.length - 800);
    if (Grip.onLog) Grip.onLog();
  };

  /* -------------------------------------------------------------- basics */

  Grip.sleep = ms => new Promise(r => setTimeout(r, ms));
  Grip.tt = ticks => ppro.TickTime.createWithTicks(String(Math.round(ticks)));
  Grip.tk = t => (t && typeof t.ticksNumber === "number" ? t.ticksNumber : Number(t && t.ticks));
  Grip.plural = (n, word, many) => `${n} ${n === 1 ? word : (many || word + "s")}`;

  Grip.unwrap = function (kf) {
    if (kf == null) return undefined;
    let v = kf.value;
    if (v && typeof v === "object" && !Array.isArray(v) && "value" in v) v = v.value;
    return v;
  };

  /** Run one undoable Premiere edit. `build` must add its actions synchronously. */
  Grip.tx = function (project, label, build) {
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
  };

  /* ----------------------------------------------------------- selection */

  /** The video clips selected in a sequence (audio and other items are ignored). */
  Grip.selectedVideo = async function (sequence) {
    const out = [];
    let walk = false;
    try {
      const sel = await sequence.getSelection();
      const items = (await sel.getTrackItems()) || [];
      for (const item of items) if (item instanceof ppro.VideoClipTrackItem) out.push(item);
      if (items.length && !out.length) walk = true;
    } catch (e) { walk = true; }
    if (walk) {
      out.length = 0;
      const n = await sequence.getVideoTrackCount();
      for (let t = 0; t < n; t++) {
        const track = await sequence.getVideoTrack(t);
        const items = (await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false)) || [];
        for (const item of items) if (await item.getIsSelected()) out.push(item);
      }
    }
    return out;
  };

  /** A clip's speed as a fraction (1 = 100%), and whether it's reversed. */
  Grip.speedOf = async function (item) {
    let speed = 1;
    let reversed = false;
    try { speed = Number(await item.getSpeed()) || 1; } catch (e) { /* ignore */ }
    if (speed > 20) speed = speed / 100;
    try { reversed = !!(await item.isSpeedReversed()); } catch (e) { /* ignore */ }
    return { speed, reversed, changed: Math.abs(speed - 1) > 1e-4 || reversed };
  };

  /* ------------------------------------------------------------- effects */

  const effectCache = {};
  /**
   * Premiere's internal name for an effect, found by its display name
   * (e.g. /warp stabili[sz]er/i), with a fallback if the list can't be read.
   */
  Grip.effectMatchName = async function (key, displayRe, matchRe, fallback) {
    if (effectCache[key]) return effectCache[key];
    let names = [];
    let mns = [];
    try { mns = (await ppro.VideoFilterFactory.getMatchNames()) || []; } catch (e) { /* ignore */ }
    try { names = (await ppro.VideoFilterFactory.getDisplayNames()) || []; } catch (e) { /* ignore */ }
    const i = names.findIndex(n => displayRe.test(n));
    effectCache[key] = (i >= 0 && mns[i] && (!matchRe || matchRe.test(mns[i])) ? mns[i] : null) ||
      (matchRe ? mns.find(m => matchRe.test(m)) : null) || fallback;
    Grip.log(`effect "${key}": ${effectCache[key]}`);
    return effectCache[key];
  };

  Grip.findComponent = async function (item, matchName) {
    const chain = await item.getComponentChain();
    const n = chain.getComponentCount();
    for (let i = 0; i < n; i++) {
      const comp = chain.getComponentAtIndex(i);
      if ((await comp.getMatchName()) === matchName) return comp;
    }
    return null;
  };

  /** Every control on an effect. Buttons and group headers can throw when read, so each is guarded. */
  Grip.paramsOf = function (comp) {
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
  };

  Grip.findParam = function (comp, name) {
    const want = name.toLowerCase();
    const list = Grip.paramsOf(comp).filter(x => x.p);
    const hit = list.find(x => x.name.trim().toLowerCase() === want) ||
      list.find(x => x.name.trim().toLowerCase().indexOf(want) === 0);
    return hit ? hit.p : null;
  };

  Grip.readVal = async function (p) {
    try { return Grip.unwrap(await p.getStartValue()); } catch (e) { return undefined; }
  };

  Grip.setValueAction = (param, value) => param.createSetValueAction(param.createKeyframe(value), true);

  const sameVal = (a, b) => (typeof a === "number" && typeof b === "number" ? Math.abs(a - b) < 0.01 : a === b);

  const dumped = {};
  /** Log every control on an effect once per session, so the log shows exactly what Premiere offers. */
  Grip.dumpControls = async function (comp, key) {
    if (dumped[key]) return;
    dumped[key] = true;
    const parts = [];
    for (const x of Grip.paramsOf(comp)) {
      if (!x.p) { parts.push(`${x.i} (unreadable)`); continue; }
      const v = await Grip.readVal(x.p);
      parts.push(`${x.i} ${x.name || "?"}=${Array.isArray(v) ? "[" + v.join(",") + "]" : v}`);
    }
    Grip.log(`  ${key} controls: ${parts.join(" · ")}`);
  };

  /** Add an effect to several clips as one undo step (falls back to one clip at a time). */
  Grip.attachAll = async function (project, items, matchName, label) {
    const pairs = [];
    for (const item of items) {
      pairs.push({ item, chain: await item.getComponentChain(), comp: await ppro.VideoFilterFactory.createComponent(matchName) });
    }
    if (!pairs.length) return [];
    try {
      Grip.tx(project, label, ca => pairs.forEach(p => ca.addAction(p.chain.createAppendComponentAction(p.comp))));
    } catch (e) {
      Grip.log(`  adding ${label} in one go failed (${e.message}); adding clip by clip`);
      for (const p of pairs) {
        if (await Grip.findComponent(p.item, matchName)) continue;
        try {
          const comp = await ppro.VideoFilterFactory.createComponent(matchName);
          Grip.tx(project, label, ca => ca.addAction(p.chain.createAppendComponentAction(comp)));
        } catch (x) { Grip.log(`  ${await p.item.getName()}: ${x.message}`); }
      }
    }
    const failed = [];
    for (const p of pairs) if (!(await Grip.findComponent(p.item, matchName))) failed.push(p.item);
    return failed;
  };

  /**
   * Set controls on one clip's effect and check they took. Premiere can ignore a write
   * (for instance while an effect is just starting an analysis), so anything that didn't
   * stick is tried again: on its own, with its animation switched off, after a pause.
   * want = [{ name: "Smoothness", value: 10 }, ...]. Returns true when everything matches.
   */
  Grip.writeParams = async function (project, item, matchName, want, label) {
    want = want.map(w => ({ name: w.name, value: w.value }));
    let comp = null;
    const check = async () => {
      comp = await Grip.findComponent(item, matchName);
      if (!comp) throw new Error("the effect isn't on the clip");
      const bad = [];
      for (const w of want) {
        const p = Grip.findParam(comp, w.name);
        if (!p) { if (!w.missing) { w.missing = true; Grip.log(`  ${label}: no "${w.name}" control`); } continue; }
        const v = await Grip.readVal(p);
        if (!sameVal(v, w.value)) bad.push(Object.assign(w, { p, was: v }));
      }
      return bad;
    };

    let bad = await check();
    if (!bad.length) return true;
    try {
      Grip.tx(project, label, ca => bad.forEach(w => ca.addAction(Grip.setValueAction(w.p, w.value))));
    } catch (e) { Grip.log(`  ${label}: ${e.message}`); }
    bad = await check();

    for (let attempt = 1; attempt <= 3 && bad.length; attempt++) {
      Grip.log(`  ${label}: ${bad.map(w => `${w.name} is ${w.was}, not ${w.value}`).join("; ")}; trying again (${attempt})`);
      if (attempt === 2) await Grip.sleep(1500);
      for (const w of bad) {
        try {
          let animated = false;
          try { animated = !!w.p.isTimeVarying(); } catch (e) { /* ignore */ }
          if (animated) Grip.tx(project, `${label}: ${w.name}`, ca => ca.addAction(w.p.createSetTimeVaryingAction(false)));
          const kf = w.p.createKeyframe(w.value);
          Grip.tx(project, `${label}: ${w.name}`, ca => ca.addAction(w.p.createSetValueAction(kf, attempt !== 3)));
        } catch (e) { Grip.log(`  ${label}: ${w.name}: ${e.message}`); }
      }
      bad = await check();
    }
    if (bad.length) {
      Grip.log(`  ${label}: ${bad.map(w => `${w.name} stayed at ${w.was}`).join("; ")}`);
      return false;
    }
    return true;
  };

  /**
   * The same values on many clips: one undo step for all of them, then a check of each
   * clip with retries where needed. targets = [{ item, name }]. Returns the names that failed.
   */
  Grip.writeMany = async function (project, targets, matchName, want, label) {
    const actions = [];
    for (const t of targets) {
      const comp = await Grip.findComponent(t.item, matchName);
      if (!comp) continue;
      await Grip.dumpControls(comp, label);
      for (const w of want) {
        const p = Grip.findParam(comp, w.name);
        if (!p) continue;
        if (sameVal(await Grip.readVal(p), w.value)) continue;
        try { actions.push(Grip.setValueAction(p, w.value)); } catch (e) { Grip.log(`  ${t.name}: ${e.message}`); }
      }
    }
    if (actions.length) {
      try { Grip.tx(project, label, ca => actions.forEach(a => ca.addAction(a))); } catch (e) { Grip.log(`  ${label}: ${e.message}`); }
    }
    const failed = [];
    for (const t of targets) {
      let ok = false;
      try { ok = await Grip.writeParams(project, t.item, matchName, want, t.name); } catch (e) { Grip.log(`  ${t.name}: ${e.message}`); }
      if (!ok) failed.push(t.name);
    }
    return failed;
  };

  /* -------------------------------------------------------------- store */

  Grip.store = {
    get(key, defaults) {
      const out = Object.assign({}, defaults || {});
      try {
        const raw = localStorage.getItem("grip." + key);
        if (raw) Object.assign(out, JSON.parse(raw));
      } catch (e) { /* first run */ }
      return out;
    },
    set(key, value) {
      try { localStorage.setItem("grip." + key, JSON.stringify(value)); } catch (e) { /* ignore */ }
    }
  };

  /* ------------------------------------------------------------ actions */

  /**
   * Register an action. Fields:
   *   id, title, blurb             what it is
   *   settings: [ { key, label, type: "presets" | "choice", ... } ]
   *   button(sel, settings)        label for the button; sel = { video }
   *   enabled(sel, settings)       whether the button can be pressed
   *   run(ctx)                     does the work; returns { head, lines }
   */
  Grip.define = function (def) {
    if (Grip.actions.some(a => a.id === def.id)) throw new Error(`duplicate action ${def.id}`);
    const defaults = {};
    (def.settings || []).forEach(s => { defaults[s.key] = s.default; });
    def.values = Grip.store.get("action." + def.id, defaults);
    Grip.actions.push(def);
  };

  root.Grip = Grip;
})(typeof globalThis !== "undefined" ? globalThis : this);
