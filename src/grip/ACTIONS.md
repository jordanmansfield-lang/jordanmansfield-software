# Grip: how the plugin is put together (notes for adding actions)

## Files

- `manifest.json`: UXP manifest. Bump `version` with every release.
- `index.html`: the panel. Loads `core.js`, then every file in `actions/`, then `main.js`, in that order, with plain `<script>` tags that share one global, `Grip`.
- `core.js`: shared helpers. `Grip.VERSION` must match the manifest.
- `actions/*.js`: one file per action. Each calls `Grip.define({...})`.
- `main.js`: draws a card per action, tracks the selection, runs actions one at a time and runs their follow-up checks.
- `styles.css`: monochrome and minimal. UXP CSS subset only (flexbox, px, no grid or gap). Classes are prefixed `gr-`.
- `dev/` (not in the .ccx): `mock-ppro.js`, a stand-in for Premiere's API, and `grip-tests.js`. Run `node src/grip/dev/grip-tests.js`.
- The source lives in jordanmansfield-lang/jordanmansfield-software under `src/grip`. Releases go out through `GRIP` in `build.py` (see below).

## Adding an action

1. Create `actions/<name>.js`:

```js
(function () {
  Grip.define({
    id: "unique-id",
    title: "Shown on the card",
    blurb: "One sentence on what it does.",
    settings: [
      // presets: numbers with a custom box; choice: segmented options
      { key: "amount", label: "Amount", type: "presets", presets: [1, 5, 10], unit: "%", min: 0, max: 100, default: 5 },
      { key: "mode", label: "Mode", type: "choice", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }], default: "a" }
    ],
    // any setting can have showIf: values => boolean, to hide it when it doesn't apply
    button: (sel, s) => sel.video ? `Do it to ${Grip.plural(sel.video, "clip")}` : "Select clips",
    enabled: sel => sel.video > 0,
    async run(ctx) {
      // ctx: ppro, project, sequence, settings, log(msg), status(text), watch(asyncFn, everyMs)
      // watch: called until it returns true (for things like waiting on analysis)
      return { head: "Summary line", lines: ["detail", "skipped X: why"] };
    }
  });
})();
```

2. Add `<script src="actions/<name>.js"></script>` to `index.html`, before `main.js`.
3. Bump the version in `manifest.json` and `core.js`.
4. Add scenarios to `dev/grip-tests.js`, then run them.
5. Package the .ccx: `cd src/grip && zip -r ../../public/downloads/grip/Grip-<version>.ccx manifest.json index.html core.js main.js styles.css actions icons`. Delete the old .ccx.
6. Update the `GRIP` block in `build.py` (version and a one-line `summary` for the panel's update notice), run `python3 build.py`, and commit `public/` too. Every installed copy of Grip reads `public/downloads/grip/version.json` and offers the update.
7. Add a row for the new action to Grip's "Actions" list in `content/site.json`.

## Rules the actions follow

- Write through `Grip.tx` (one `lockedAccess` + `executeTransaction`), with as few undo steps per click as possible.
- After writing effect values, check them: `Grip.writeParams` / `Grip.writeMany` read back and retry. Premiere sometimes ignores a write (seen with Warp Stabilizer's Smoothness in Gimbal 1.0.0).
- Look up effect controls with `Grip.findParam`. It's guarded, because buttons and group headers can throw when read.
- Never guess silently: skip anything that can't be done, and add a line saying why.
- Premiere's UXP API can't change clip speed. Speed-changed clips report In/Out in "stretched" time (source time ÷ speed).

## Actions so far

- `warp`: Warp Stabilizer (1.0.0). Result: Smooth/No Motion added in 1.1.0. Warp's menu values may count from 0 or 1; the action works this out from a fresh effect's defaults (Result 0, Method 3, Framing 2) and stores it as `grip.warp.menuBase`.
