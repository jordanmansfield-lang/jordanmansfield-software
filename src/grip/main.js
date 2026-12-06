/*
 * Grip panel: draws one card per registered action (see actions/), keeps track of
 * the selection, runs actions one at a time, and runs any follow-up checks they ask for.
 */

/* global Grip, document, navigator, setInterval, setTimeout, fetch, localStorage */

(function () {
  const ppro = Grip.ppro;
  const state = {
    sel: { video: 0 },
    busy: false,          // an action or a follow-up check is talking to Premiere
    running: null,        // id of the action currently running
    cards: {},            // per-action UI bits and last result
    watches: []           // follow-up checks: { id, fn, every, next }
  };
  Grip.state = state;

  const $ = id => document.getElementById(id);
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };
  const hasUI = () => typeof document !== "undefined" && !!document.getElementById("grActions");

  async function waitIdle() {
    for (let i = 0; i < 100 && state.busy; i++) await Grip.sleep(100);
    return !state.busy;
  }

  /* ----------------------------------------------------------- running */

  async function runAction(action) {
    if (state.running || !(await waitIdle())) return;
    await pollSelection();   // the selection may have changed since the last check
    if (action.enabled && !action.enabled(state.sel, action.values)) return;
    state.busy = true;
    state.running = action.id;
    const card = state.cards[action.id] || (state.cards[action.id] = {});
    card.result = null;
    card.statusText = "";
    paint();
    try {
      const project = await ppro.Project.getActiveProject();
      const sequence = project && await project.getActiveSequence();
      if (!sequence) throw new Error("Open a sequence first.");
      const ctx = {
        ppro, project, sequence,
        settings: Object.assign({}, action.values),
        log: Grip.log,
        status: text => { card.statusText = text; paint(); },
        watch: (fn, every) => { state.watches.push({ id: action.id, fn, every: every || 3000, next: Date.now() + (every || 3000) }); }
      };
      card.result = (await action.run(ctx)) || null;
    } catch (e) {
      Grip.log(`${action.title}: ${e.message}`);
      card.result = { head: "Didn't run", lines: [e.message] };
    } finally {
      state.busy = false;
      state.running = null;
      paint();
    }
  }

  async function runWatches() {
    if (state.busy || !state.watches.length) return;
    const now = Date.now();
    const due = state.watches.filter(w => w.next <= now);
    if (!due.length) return;
    state.busy = true;
    try {
      for (const w of due) {
        let finished = true;
        try { finished = !!(await w.fn()); } catch (e) { Grip.log(`check failed: ${e.message}`); }
        if (finished) state.watches = state.watches.filter(x => x !== w);
        else w.next = Date.now() + w.every;
      }
    } finally {
      state.busy = false;
      paint();
    }
  }

  async function pollSelection() {
    if (state.busy) return;
    let video = 0;
    try {
      const project = await ppro.Project.getActiveProject();
      const sequence = project && await project.getActiveSequence();
      if (sequence) video = (await Grip.selectedVideo(sequence)).length;
    } catch (e) { video = 0; }
    if (video !== state.sel.video) { state.sel = { video }; paint(); }
  }

  /* ---------------------------------------------------------------- UI */

  function saveValues(action) { Grip.store.set("action." + action.id, action.values); }

  function buildSetting(action, s, box) {
    const wrap = el("div", "gr-setting");
    wrap.appendChild(el("div", "gr-label", s.label));
    const row = el("div", "gr-row");
    const seg = el("div", "gr-seg gr-grow");
    const opts = (s.type === "presets" ? s.presets.map(v => ({ id: v, label: String(v) })) : s.options).map(o => {
      const d = el("div", "gr-opt", o.label);
      d.addEventListener("click", () => { action.values[s.key] = o.id; saveValues(action); paint(); });
      seg.appendChild(d);
      return { o, d };
    });
    row.appendChild(seg);
    let input = null;
    if (s.type === "presets") {
      const custom = el("div", "gr-custom");
      input = el("input", "gr-input");
      input.type = "text";
      const commit = () => {
        const v = parseFloat(String(input.value).replace(",", "."));
        if (isFinite(v) && v >= (s.min != null ? s.min : -Infinity) && v <= (s.max != null ? s.max : Infinity)) {
          action.values[s.key] = Math.round(v * 10) / 10;
          saveValues(action);
        }
        paint();
      };
      input.addEventListener("change", commit);
      input.addEventListener("blur", commit);
      input.addEventListener("keydown", e => { if (e.key === "Enter") { commit(); try { input.blur(); } catch (x) { /* ignore */ } } });
      custom.appendChild(input);
      if (s.unit) custom.appendChild(el("span", "gr-unit", s.unit));
      row.appendChild(custom);
    }
    wrap.appendChild(row);
    box.appendChild(wrap);
    return { s, opts, input, wrap };
  }

  function buildCards() {
    const list = $("grActions");
    list.innerHTML = "";
    Grip.actions.forEach(action => {
      const card = state.cards[action.id] || (state.cards[action.id] = {});
      card.open = Grip.store.get("open." + action.id, { open: true }).open;
      const root = el("div", "gr-card");
      const head = el("div", "gr-card-head");
      const title = el("div", "gr-card-title", action.title);
      const toggle = el("div", "gr-card-toggle");
      head.appendChild(title);
      head.appendChild(toggle);
      head.addEventListener("click", () => { card.open = !card.open; Grip.store.set("open." + action.id, { open: card.open }); paint(); });
      root.appendChild(head);

      const body = el("div", "gr-card-body");
      if (action.blurb) body.appendChild(el("div", "gr-blurb", action.blurb));
      card.settings = (action.settings || []).map(s => buildSetting(action, s, body));
      const btn = el("div", "gr-go");
      btn.addEventListener("click", () => runAction(action));
      body.appendChild(btn);
      const status = el("div", "gr-status gr-hidden");
      body.appendChild(status);
      const resultEl = el("div", "gr-result gr-hidden");
      body.appendChild(resultEl);
      root.appendChild(body);
      list.appendChild(root);
      Object.assign(card, { root, toggle, body, btn, status, resultEl });
    });
  }

  function paint() {
    if (!hasUI()) return;
    const n = state.sel.video;
    $("grSelection").textContent = n ? `${Grip.plural(n, "clip")} selected` : "No clips selected";

    Grip.actions.forEach(action => {
      const card = state.cards[action.id];
      if (!card || !card.root) return;
      card.toggle.textContent = card.open ? "–" : "+";
      card.body.className = card.open ? "gr-card-body" : "gr-card-body gr-hidden";
      (card.settings || []).forEach(({ s, opts, input, wrap }) => {
        wrap.className = !s.showIf || s.showIf(action.values) ? "gr-setting" : "gr-setting gr-hidden";
        const v = action.values[s.key];
        opts.forEach(({ o, d }) => { d.className = "gr-opt" + (String(o.id) === String(v) ? " gr-opt-on" : ""); });
        if (input && document.activeElement !== input) input.value = String(v);
      });
      const running = state.running === action.id;
      const ok = !state.running && (!action.enabled || action.enabled(state.sel, action.values));
      card.btn.className = "gr-go" + (ok || running ? "" : " gr-go-off");
      card.btn.textContent = running ? "Working…" : action.button(state.sel, action.values);
      card.status.className = card.statusText ? "gr-status" : "gr-status gr-hidden";
      card.status.textContent = card.statusText || "";
      const r = card.result;
      const out = card.resultEl;
      out.innerHTML = "";
      if (r && !running) {
        out.className = "gr-result";
        out.appendChild(el("div", "gr-result-head", r.head));
        (r.lines || []).slice(0, 20).forEach(line => out.appendChild(el("div", "gr-result-line", line)));
        if ((r.lines || []).length > 20) out.appendChild(el("div", "gr-result-line", `…and ${r.lines.length - 20} more (see the log under i).`));
      } else {
        out.className = "gr-result gr-hidden";
      }
    });
    paintDiag();
  }

  function paintDiag() {
    if (!hasUI()) return;
    const box = $("grDiagText");
    if ($("grDiag").className.indexOf("gr-hidden") >= 0) return;
    box.value = Grip.logLines.join("\n");
    try { box.scrollTop = box.scrollHeight; } catch (e) { /* ignore */ }
  }

  function wireChrome() {
    $("grDiagToggle").addEventListener("click", () => {
      const d = $("grDiag");
      const open = d.className.indexOf("gr-hidden") >= 0;
      d.className = open ? "gr-diag" : "gr-diag gr-hidden";
      $("grDiagToggle").className = open ? "gr-icon gr-icon-on" : "gr-icon";
      paintDiag();
    });
    $("grDiagCopy").addEventListener("click", async () => {
      const text = Grip.logLines.join("\n");
      const link = $("grDiagCopy");
      try { await navigator.clipboard.writeText(text); link.textContent = "Copied"; } catch (e) {
        try { await navigator.clipboard.setContent({ "text/plain": text }); link.textContent = "Copied"; } catch (x) {
          const box = $("grDiagText");
          box.focus();
          box.select();
          link.textContent = "Press Cmd+C";
        }
      }
      setTimeout(() => { link.textContent = "Copy"; }, 1800);
    });
    $("grFoot").textContent = `Grip ${Grip.VERSION} · ${Grip.plural(Grip.actions.length, "action")}`;
  }

  /* ----------------------------------------------------------- update check */

  /*
   * Once at launch and then every few hours, Grip reads a small version file from
   * jordanmansfield.dev. If a newer version exists it shows a quiet notice with a
   * Download button (opens the download page in the browser). Nothing is installed
   * automatically, and if the site can't be reached nothing happens.
   */
  const UPDATE_URL = "https://jordanmansfield.dev/downloads/grip/version.json";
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
      if (!info || !info.version || !newerThan(info.version, Grip.VERSION)) return;
      let dismissed = null;
      try { dismissed = localStorage.getItem("grip.dismissed"); } catch (e) { /* ignore */ }
      if (dismissed === info.version) return;
      updateInfo = info;
      document.getElementById("grNoticeText").textContent = "Grip " + info.version + " is available" + (info.summary ? " · " + info.summary : "");
      document.getElementById("grNotice").className = "gr-notice";
    } catch (e) {
      // offline or the site can't be reached: stay quiet
    }
  }

  function wireUpdateNotice() {
    document.getElementById("grNoticeGet").addEventListener("click", async () => {
      const url = (updateInfo && updateInfo.page) || "https://jordanmansfield.dev/grip.html";
      try { await require("uxp").shell.openExternal(url, "Opens the Grip download page"); } catch (e) { /* ignore */ }
    });
    document.getElementById("grNoticeLater").addEventListener("click", () => {
      try { if (updateInfo) localStorage.setItem("grip.dismissed", updateInfo.version); } catch (e) { /* ignore */ }
      document.getElementById("grNotice").className = "gr-notice gr-hidden";
    });
    checkForUpdate();
    setInterval(checkForUpdate, UPDATE_EVERY_MS);
  }

  // For tests: run an action without the panel.
  Grip.runAction = id => runAction(Grip.actions.find(a => a.id === id));
  Grip.runWatches = runWatches;
  Grip.pollSelection = pollSelection;
  Grip.paint = paint;

  if (hasUI()) {
    Grip.onLog = paintDiag;
    try {
      const { entrypoints } = require("uxp");
      entrypoints.setup({ panels: { grip: { show() { pollSelection(); }, hide() {} } } });
    } catch (e) { /* older hosts */ }
    buildCards();
    wireChrome();
    wireUpdateNotice();
    paint();
    Grip.log(`Grip ${Grip.VERSION} ready: ${Grip.actions.map(a => a.title).join(", ")}`);
    pollSelection();
    setInterval(pollSelection, 1000);
    setInterval(runWatches, 1000);
  }
})();
