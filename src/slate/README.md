# Slate — one-click audio sync for Premiere Pro

Select every clip you want synced, from all your cameras and recorders, with as many clips on each
track as you like. Click **Sync**. Each clip slides into place on the track it's already on.

Premiere's own Synchronize only takes one clip per track, and plugins can't run it for you, so Slate
works out the sync itself. Slate has two parts:

- **Slate**: the panel in Premiere (`Slate-1.0.0.ccx`).
- **Slate Helper**: a small menu-bar app (a waveform icon) that listens to the audio. It reads each
  clip's sound with macOS's own decoders, so MP4, MOV, M4A, WAV, AIFF and MP3 all work. Everything
  stays on your Mac.

## Install

1. Quit Premiere. Double-click `Slate-1.0.0.ccx`. Creative Cloud installs it.
2. Unzip `SlateHelper.zip` and drag **Slate Helper** into Applications. On the first launch,
   right-click it and choose **Open**. (It's signed only for this Mac, not notarised yet, so macOS asks once.)
   In its menu, tick **Open at Login** so it's always there.
3. In Premiere, open **Window → UXP Plugins → Slate**. The dot turns white when the helper is connected.
   If the helper isn't running, **Open** in the panel starts it.

## Use

1. Put each camera on its own track, as you do now (V1/A1, V2/A2…), with the recorder on its own
   audio track. You can drop all the clips one after another. Order and gaps don't matter.
2. Select everything you want synced, for example with Cmd+A.
3. Check the **Reference track**. **Auto** picks the audio-only track with the most recorded time, which
   is normally your recorder. That track stays where it is, and everything else moves to match it.
4. Click **Sync N clips to A3**.

What happens to each clip:

- **✓ synced**: it moves along its own track to the right spot, with its linked audio. Positions snap
  to whole frames.
- A camera clip that doesn't overlap the recorder can still sync through another camera that does.
- **No match found**: it stays where it is. If it's in the way of a synced clip, it's moved after the
  synced clips on its track instead.
- **Would land on top of…**: the spot is taken by a clip you didn't select, so it stays put and you're told.
- **Skipped**: clips with a speed change, nests, multicam and merged clips aren't moved, and nothing
  lands on top of them.

One click is one or two undo steps (two or three if clips have to swap places). The panel shows exactly
how many times to press Cmd+Z.

## Good to know

- Sync works on sound, so a clip needs some recorded sound that the reference also heard. Camera clips
  with silent or wind-only audio may come back as "no match".
- MXF files (Canon Cinema EOS and some Sony cameras) can't be read by macOS, so they aren't supported yet.
- The helper first finds each clip roughly from the rhythm of the sound, then lines up the actual
  waveforms to the sample where it can.

## For development

- `plan.js`: the planning maths (grouping linked pieces, picking the reference, checking nothing gets
  overwritten). `main.js`: the panel and the Premiere calls.
- `dev/panel-tests.js`: runs the real panel against a stand-in Premiere and helper (`node dev/panel-tests.js`).
  It covers both ways Premiere might treat linked audio when a clip moves.
- The helper's source is in `src/slate-helper`. GitHub builds it and tests it on a Mac with real
  decoded AAC and WAV files on every push (`.github/workflows/slate-helper.yml`).
