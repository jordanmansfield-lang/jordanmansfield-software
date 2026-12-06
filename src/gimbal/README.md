# Gimbal 1.0.2

Warp Stabilizer and a nest for every selected clip in one click, so you can slow the clips down straight away.

## Install

1. Quit Premiere Pro.
2. Download `Gimbal-1.0.2.ccx` from jordanmansfield.dev/gimbal.html, then double-click it. Creative Cloud installs it, the same way as Tonal and Dolly.
3. Open Premiere, then **Window → UXP Plugins → Gimbal**, and dock it wherever suits you.

If Creative Cloud won't install it, use UXP Developer Tool: **Add Plugin**, pick `manifest.json` from the `source` folder, then **••• → Load**.

## Use

1. Select the clips on the timeline. Selecting their audio as well doesn't matter.
2. Pick a **Nest size** and a **Smoothness**.
3. Click **Stabilise & nest**.
4. Set each nest's speed as usual (Cmd+R → 50%).

For each clip, Gimbal:

- makes a sequence named after the clip, e.g. `JM1_0084 · Warp 10%`, in a **Gimbal nests** bin,
- puts the part of the clip you used in it, filling the frame,
- swaps the clip on the timeline for that nest, in the same place and at the same length,
- adds Warp Stabilizer to the clip inside the nest.

## Settings

- **Nest size:** 4K UHD (3840 × 2160), HD (1920 × 1080), or Match clip (each clip's own size).
- **Frame rate:** each nest always runs at its clip's own frame rate, so a 50p clip gets a 50p nest. At 50% in a 25p edit you then get every real frame rather than repeated ones.
- **Smoothness:** 1, 5, 10, 30 or 50%, or type any value in the box.
- **More settings:**
  - **Method** and **Framing:** the same options as in Warp Stabilizer. The defaults are Premiere's own (Subspace Warp; Stabilize, Crop, Auto-scale).
  - **Clip audio:** Keep leaves the clip's audio on the timeline as it is. Remove deletes it.
  - **Analyse:** One at a time (the default) or All at once. See below.

Settings are remembered between sessions.

## Changing nests you've already made

Select nests on the timeline and a second button appears: **Set N selected nests to 10%** (or whatever smoothness is picked). It updates Warp Stabilizer inside each nest to the panel's settings and renames the nest to match, e.g. `JM1_0084 · Warp 30%`. A change of smoothness doesn't need a new analysis, so it applies straight away.

Use it to fix nests from 1.0.0 that were left at 50%, or to try a different smoothness on a shot.

## What carries over

- **Framing:** the nest is scaled so the shot looks the same as before. A 4K clip at 50% in a 1080 edit becomes a 4K nest at 50%. A punch-in to 56% stays at 56%. Position, rotation, crop and opacity carry over too.
- **Not carried over:** effects on the timeline clip, such as Lumetri Color, aren't moved into the nest. The panel lists any it left behind. Grade the nest instead, or stabilise before you grade.
- **Keyframes:** Scale, Position and Opacity keyframes aren't carried over. The panel tells you which clips had them.

## Analysis

With **One at a time**, Gimbal adds Warp Stabilizer to one nest, waits for Premiere to finish analysing it, then moves on to the next. That stops Premiere trying to analyse 100 clips at once, which tends to stall. The panel shows the progress, and each nest's tab closes when it's done.

- You can keep editing and setting speeds while it works through the list. Leave Premiere open.
- **Pause** stops it after the current clip. **Restart analysis** starts the current clip again if it looks stuck.
- If you close Premiere partway through, the panel offers to finish the rest next time you open the project.
- Premiere's Undo includes Gimbal's steps. If you press Cmd+Z just after Gimbal adds a stabiliser, it removes that stabiliser, and Gimbal skips that clip.

## What it skips

- Nests, multicam clips and adjustment layers.
- Sped-up clips. Set these to 100% first.
- Reversed clips.

Clips you've already slowed down still work. The nest holds the part of the source the clip played, so it's shorter than the slot. Set the nest to the same speed (e.g. 50%) to fill the slot again.

## If something goes wrong

- **"Insert and overwrite sequences as nests"** has to be on. It's the nest icon at the top left of the timeline and it's on by default. If it's off, Gimbal stops after the first clip and tells you.
- Click **i** at the top of the panel, then **Copy**, and paste me the log.

## Updates

When a new version is out, a notice appears at the top of the panel. **Download** opens the Gimbal page, and you double-click the new file to replace the old one. **Later** hides the notice until the next version.

## What's new in 1.0.2

- The panel tells you when a new version is on jordanmansfield.dev.

## What's new in 1.0.1

- **Fixed:** Smoothness could stay at Premiere's default of 50%. Gimbal now checks each Warp setting after writing it, tries again if Premiere didn't take it, and checks again when the analysis finishes. If a setting still won't take, the panel tells you rather than reporting success.
- **New:** you can set selected nests to the panel's settings (see above).
- The log now lists all of Warp Stabilizer's controls the first time it adds one.

## Tested so far

This version has only run against a stand-in for Premiere's plugin interface, not in Premiere itself. On a few clips, check:

- the nest is 3840 × 2160 at the clip's frame rate (right-click the nest in the bin → Sequence Settings),
- Warp Stabilizer starts analysing on its own (the blue "Analyzing in background" banner),
- the nest lines up exactly with the neighbouring clips,
- the framing in your edit looks the same as before.
