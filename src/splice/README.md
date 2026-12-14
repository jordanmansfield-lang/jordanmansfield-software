# Splice 1.0.0

Make a run of clips fit an exact length. Select the run, give Splice a target, and it takes a frame or two off every clip, closes the run up and lands it on the target to the frame.

## Install

1. Quit Premiere Pro.
2. Download `Splice-1.0.0.ccx` from jordanmansfield.dev/splice.html, then double-click it. Creative Cloud installs it, the same way as Gimbal, Dolly, Grip and Tonal.
3. Open Premiere, then **Window → UXP Plugins → Splice**, and dock it wherever suits you.

If Creative Cloud won't install it, use UXP Developer Tool: **Add Plugin**, pick `manifest.json` from the `src/splice` folder, then **Load**.

## Use

1. Select the run of clips on the timeline, all on one video track. Selecting their audio as well doesn't matter.
2. Set the target (see below). The panel shows **Now → Target** and, under **What changes**, exactly what comes off each clip.
3. Click the button, e.g. **Trim 14 clips to 0:45:00**.

Cmd+Z undoes the whole thing in one step.

## Setting the target

- **Type:** type a length. `45` or `45s` is seconds, `45:12` is seconds:frames, `1:02:10` is minutes:seconds:frames, `1080f` is frames.
- **In–Out:** the length between the sequence's In and Out points.
- **Markers:** the length between two sequence markers. Splice starts with the pair nearest the run; **‹ ›** step to the pair before or after. The panel shows which two it's using.
- **Next clip:** fills the gap up to the next clip on the same video track (or back to the clip before, with **Keep fixed: End**).
- **− 1s, − 1f, + 1f, + 1s** and the slider nudge the target from wherever it is. This is the stand-in for dragging a handle on the timeline, which Premiere doesn't let a plugin add.

In–Out, Markers and Next clip only set the *length*. The run stays where it is; the panel tells you if it doesn't start on the In point or marker.

## How it trims

- **Evenly.** Every clip gives up the same number of frames. If it doesn't divide exactly, the leftover frames go one per clip, spaced along the run.
- **Trim each clip at:** Start, End, or Both (the default: half off each end, the odd frame off the end).
- **Keep fixed:** Start (the default) keeps the run's first frame where it is and pulls the end in. End does the opposite.
- **Shortest a clip can go** (under More settings): 12 frames unless you change it. A clip at the minimum stops giving, and the others take the rest.
- **Locks:** click the square next to a clip to leave it alone.
- **Gaps** inside the run are closed first, and that time counts towards the target before any clip is trimmed.
- **Lengthening** works where clips have spare media either side of what's used. If there isn't enough, or the next clip is in the way, Splice goes as far as it can and tells you how many frames short it fell. It never overwrites a neighbouring clip.

## Audio

Premiere doesn't tell a plugin which audio is linked to which clip, so Splice works it out:

- Audio cut at the same two points as a clip is treated as that clip's audio (the camera's own sound, or a recorder track synced to it). It gets the same trim and the same move, so it stays in sync. The top line of the panel says which audio tracks are included, e.g. *6 clips on V2 · audio on A2*.
- Audio from the same source that's cut differently from its picture (a J or L cut) moves with its picture and is trimmed only at an end it shares with it.
- Everything else is left alone: music, other tracks, clips either side of the run.

Before changing anything, Splice rehearses every edit. If one would land on another clip, it stops and names the clip.

## Good to know

- **One track at a time.** A selection across two video tracks is refused. Clips stacked above the run aren't moved with it.
- **Transitions.** Premiere doesn't tell a plugin whether a clip has a transition, so Splice leaves them in place and reminds you to check them.
- **Speed changes and nests** are trimmed like any other clip, in the sequence's own frames.
- **Unselected clip in the middle of the run:** Splice stops and tells you which.
- If something goes wrong, click **i** at the top of the panel, then **Copy**, and paste me the log.

## Updates

When a new version is out, a notice appears at the top of the panel. **Download** opens the Splice page, and you double-click the new file to replace the old one. **Later** hides the notice until the next version.

## Tested so far

In Premiere Pro 2027 (27.0), on a copy of a real wedding edit at 25 fps, six clips on V2 with their audio on A2, the last with an L-cut:

- shortening by a second: every clip trimmed by 4 or 5 frames split across both ends, run closed up, audio in step, the L-cut tail kept, landing on the exact length;
- the start trims really do come off the start (the source In point moved by the same number of frames);
- one Cmd+Z put everything back;
- lengthening by a second, and filling to the next clip, stopping where the audio tail would have hit the next clip;
- In–Out, Markers and Next clip all read the real sequence; a selection across four tracks was refused.

Two bugs only showed up there and are fixed: Premiere only lets edits be created inside its locked transaction, and it measures every edit from where the clip was before the transaction started.

Not yet run in real Premiere, only against the stand-in in `dev/` (`node src/splice/dev/splice-tests.js`, 85 checks):

- speed-changed clips, nests, and sequences that aren't 25 fps;
- Keep fixed: End, Trim at Start only / End only, locks, and the minimum length;
- gaps inside the run;
- what Premiere does to a transition when the cut under it moves;
- **saving, closing and reopening the project.** There is a report of a different trim call (set In point) not surviving a reopen in Premiere 26.2. Splice doesn't use that call, but the first time you use it on a real edit, save, reopen and check the cuts held before carrying on.
