# Notes for working on this repo

- Site copy, links and image paths live in `content/site.json`, which Jordan edits through /admin. Change words there,
  not in `build.py`. `build.py` only holds templates and the plugin release blocks (`TONAL`, `BRIDGE`, `DOLLY`, `GIMBAL`, `GRIP`, `SPLICE`).
- Lightdesk's release data comes from the app's own repo (jordanmansfield-lang/sift): its CI writes
  `content/releases/lightdesk.json`, `public/downloads/lightdesk/Lightdesk-<version>.zip` (what the app's updater
  downloads), `Lightdesk-<version>.dmg` (the download people get, from 0.4.2) and
  `public/downloads/lightdesk/appcast.xml` (the feed the app's updater reads). It also writes `public/downloads/lightdesk/changelog.json`, every stable version's notes, which
  lightdesk.co's What's new page and new-version email read. Beta versions (from 0.5.3) also write
  `content/releases/lightdesk-beta.json`, `public/downloads/lightdesk/beta/Lightdesk-<version>.zip` and `.dmg`, and
  `public/downloads/lightdesk/appcast-beta.xml`, which lightdesk.co serves to licences ticked Beta (sift:
  `scripts/site-release.py`). Don't hand-edit them.
- Copy refers to release numbers through placeholders (`{tonal.version}`, `{tonal.file}`, `{dolly.version}` and so on,
  listed in `TOKENS` in `build.py`). Add a new placeholder there when a new plugin ships.
- After changing `build.py` or `content/site.json`, run `python3 build.py` and commit `public/` too. The *Build site*
  Action also does this on push, so a forgotten rebuild still gets fixed.
- `content/site.json` is written by the admin as `JSON.stringify(content, null, 2)` plus a newline. Keep that format
  (UTF-8, two-space indent) so edits from both sides diff cleanly.
- Never commit `.dev.vars`. The Worker's secrets (`ADMIN_PASSWORD`, `GITHUB_TOKEN`) live in Cloudflare only.
- Grip (`src/grip`) is Jordan's one panel of Premiere actions: when he asks for a new Premiere chore to be automated,
  add it to Grip as an action (see `src/grip/ACTIONS.md`) rather than making a new plugin.
- Splice (`src/splice`) is its own plugin because Jordan asked for it that way (Dec 2026): it needs a whole panel. Two things
  learned from running it in real Premiere, which hold for any plugin that edits the timeline: create edit actions *inside*
  `executeTransaction` (outside it Premiere throws "Requires locked access"), and treat every trim or move in one transaction
  as measured from the clip's position *before* the transaction, not from where earlier actions leave it (see `Plan.ops` in
  `src/splice/plan.js`). `src/splice/dev/mock-ppro.js` behaves the same way.
