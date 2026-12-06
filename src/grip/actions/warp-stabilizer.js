/*
 * Action: Warp Stabilizer
 * Adds Warp Stabilizer to the selected clips with the chosen Result (Smooth Motion or
 * No Motion) and smoothness. Clips that already have it just get the new settings
 * (no new analysis needed).
 */

/* global Grip */

(function () {
  const warpName = () => Grip.effectMatchName("Warp Stabilizer", /warp stabili[sz]er/i, /stabili/i, "AE.ADBE SubspaceStabilizer");

  // Positions in Premiere's own menus, counting from 0, and the defaults of a fresh effect.
  const RESULT = { smooth: 0, none: 1 };
  const DEFAULTS = { Result: 0, Method: 3, Framing: 2 };   // Smooth Motion, Subspace Warp, Stabilize Crop Auto-scale

  /*
   * Premiere's menus may count from 0 or from 1, and the API doesn't say which. Work it out
   * from controls whose values we know (a fresh effect's defaults) and remember the answer.
   */
  function baseFrom(values) {
    const guesses = Object.keys(DEFAULTS)
      .filter(k => typeof values[k] === "number")
      .map(k => values[k] - DEFAULTS[k]);
    if (!guesses.length || guesses.some(g => g !== guesses[0]) || (guesses[0] !== 0 && guesses[0] !== 1)) return null;
    return guesses[0];
  }
  async function menuValues(comp, names) {
    const out = {};
    for (const n of names) {
      const p = Grip.findParam(comp, n);
      if (p) out[n] = await Grip.readVal(p);
    }
    return out;
  }
  function remember(base, how) {
    Grip.store.set("warp.menuBase", { base });
    Grip.log(`  Warp's menus count from ${base} (worked out from ${how})`);
    return base;
  }
  async function menuBase(mn, freshItems, existingItems) {
    const stored = Grip.store.get("warp.menuBase", { base: null }).base;
    if (stored === 0 || stored === 1) return stored;
    // 1. an unattached effect, straight from Premiere: nothing on the timeline changes
    try {
      const probe = await Grip.ppro.VideoFilterFactory.createComponent(mn);
      const b = baseFrom(await menuValues(probe, ["Result", "Method", "Framing"]));
      if (b != null) return remember(b, "a fresh effect");
    } catch (e) { /* can't read an unattached effect */ }
    // 2. an effect this click just added (still at its defaults)
    for (const item of freshItems) {
      const comp = await Grip.findComponent(item, mn);
      const b = comp ? baseFrom(await menuValues(comp, ["Result", "Method", "Framing"])) : null;
      if (b != null) return remember(b, "a newly added effect");
    }
    // 3. existing effects whose Method and Framing look untouched
    for (const item of existingItems) {
      const comp = await Grip.findComponent(item, mn);
      const b = comp ? baseFrom(await menuValues(comp, ["Method", "Framing"])) : null;
      if (b != null) return remember(b, "an existing effect's Method and Framing");
    }
    return null;
  }

  const isNone = s => s.result === "none";

  Grip.define({
    id: "warp",
    title: "Warp Stabilizer",
    blurb: "Adds Warp Stabilizer to the selected clips. Clips that already have it just get the new settings.",
    settings: [
      { key: "result", label: "Result", type: "choice", default: "smooth",
        options: [{ id: "smooth", label: "Smooth motion" }, { id: "none", label: "No motion" }] },
      { key: "smooth", label: "Smoothness", type: "presets", presets: [1, 5, 10, 30, 50], unit: "%", min: 0, max: 1000, default: 10,
        showIf: s => !isNone(s) }
    ],
    button: (sel, s) => {
      if (!sel.video) return "Select clips to stabilise";
      return `Stabilise ${Grip.plural(sel.video, "clip")} ${isNone(s) ? "· No motion" : "at " + s.smooth + "%"}`;
    },
    enabled: sel => sel.video > 0,

    async run(ctx) {
      const { project, sequence } = ctx;
      const s = ctx.settings;
      const smooth = Number(s.smooth);
      const at = isNone(s) ? "with No motion" : `at ${smooth}%`;
      const to = isNone(s) ? "to No motion" : `to ${smooth}%`;
      const mn = await warpName();
      const items = await Grip.selectedVideo(sequence);
      ctx.log(`— Warp Stabilizer (${isNone(s) ? "No Motion" : "Smooth Motion, " + smooth + "%"}) on ${Grip.plural(items.length, "clip")}`);

      const fresh = [];
      const existing = [];
      const lines = [];
      for (const item of items) {
        const name = await item.getName();
        const sp = await Grip.speedOf(item);
        if (sp.changed) {
          lines.push(`Skipped ${name}: it has a speed change, and Premiere won't put Warp on that. Gimbal nests it first.`);
          continue;
        }
        try { if (await item.isAdjustmentLayer()) { lines.push(`Skipped ${name}: it's an adjustment layer.`); continue; } } catch (e) { /* ignore */ }
        if (await Grip.findComponent(item, mn)) existing.push({ item, name }); else fresh.push({ item, name });
      }

      // Add the effect to every new clip in one undo step.
      const notAttached = await Grip.attachAll(project, fresh.map(f => f.item), mn, "Grip: Warp Stabilizer");
      const attached = fresh.filter(f => notAttached.indexOf(f.item) < 0);
      for (const f of fresh) if (notAttached.indexOf(f.item) >= 0) lines.push(`${f.name}: Premiere wouldn't add Warp Stabilizer.`);
      const targets = attached.concat(existing);

      // What to set. Smoothness only matters for Smooth Motion (Premiere greys it out otherwise).
      const want = [];
      const base = targets.length ? await menuBase(mn, attached.map(t => t.item), existing.map(t => t.item)) : null;
      if (base != null) want.push({ name: "Result", value: RESULT[isNone(s) ? "none" : "smooth"] + base });
      else if (targets.length) {
        ctx.log("  couldn't work out Warp's Result menu");
        if (isNone(s)) lines.unshift("Couldn't switch Warp to No Motion: Premiere's Result menu couldn't be read. Click i and send the log.");
        else if (existing.length) lines.push("Clips that already had Warp kept their own Result setting.");
      }
      if (!isNone(s)) want.push({ name: "Smoothness", value: smooth });

      // One undo step for all of them, then a check of each clip with retries where needed.
      const failed = targets.length && want.length
        ? await Grip.writeMany(project, targets, mn, want, "Grip: Warp settings")
        : [];
      if (failed.length) lines.unshift(`Premiere kept its own settings on ${failed.join(", ")}. Click i and send the log.`);
      ctx.log(`  added to ${attached.length}, updated ${existing.length}, skipped ${items.length - targets.length}`);

      // Watch the analysis, and once it's done make sure the settings are still right.
      if (attached.length && want.length) {
        const started = Date.now();
        ctx.status("Premiere is analysing in the background…");
        ctx.watch(async () => {
          if (Date.now() - started < 4000) return false;
          let done = true;
          try { done = !!(await sequence.isDoneAnalyzingForVideoEffects()); } catch (e) { /* assume done */ }
          if (!done) { ctx.status("Premiere is analysing in the background…"); return false; }
          const again = await Grip.writeMany(project, attached, mn, want, "Grip: Warp settings");
          ctx.status(again.length ? `Analysis finished, but ${again.join(", ")} lost the settings. Click i and send the log.` : "Analysis finished.");
          ctx.log(`  analysis finished${again.length ? "; settings wrong on " + again.join(", ") : ""}`);
          return true;
        }, 3000);
      }

      let head = "Nothing stabilised";
      if (attached.length && existing.length) head = `Stabilised ${Grip.plural(attached.length, "clip")} ${at}, and updated ${existing.length} that already had it`;
      else if (attached.length) head = `Stabilised ${Grip.plural(attached.length, "clip")} ${at}`;
      else if (existing.length) head = `Set ${Grip.plural(existing.length, "clip")} ${to}`;
      return { head, lines };
    }
  });
})();
