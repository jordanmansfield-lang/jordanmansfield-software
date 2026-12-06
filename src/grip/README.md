# Grip 1.1.1

One Premiere panel for all the small jobs that take too many clicks. Each job is an action with its own button.

## Install

1. Quit Premiere Pro.
2. Download `Grip-1.1.1.ccx` from jordanmansfield.dev/grip.html, then double-click it. Creative Cloud installs it, the same way as Gimbal, Tonal and Dolly.
3. Open Premiere, then **Window → UXP Plugins → Grip**, and dock it wherever suits you.

When a new version comes with extra actions, install it the same way. It replaces the old one and keeps your settings.

## Actions

### Warp Stabilizer

Adds Warp Stabilizer to the selected clips with the settings you pick.

- **Result:** Smooth motion or No motion, the same as Warp's own Result menu.
- **Smoothness:** 1, 5, 10, 30 or 50%, or type any value in the box. It's only shown for Smooth motion, because Premiere ignores it for No motion.
- Clips that already have Warp Stabilizer just get the new settings. Changing them doesn't need a new analysis.
- It skips clips with a speed change, because Premiere won't allow Warp on those. Use Gimbal for slow-motion clips.
- It also skips adjustment layers. Any audio in the selection is ignored.
- Grip checks that each clip actually took the settings. If Premiere kept its own values, Grip tries again and checks again once the analysis has finished. If a clip still won't take them, the panel tells you.
- One click is two undo steps: Cmd+Z twice undoes the whole thing.

## What's new

- **1.1.1:** the panel tells you when a new version is on jordanmansfield.dev. **Download** opens the Grip page, and **Later** hides the notice until the next version.
- **1.1.0:** Result (Smooth motion / No motion) on the Warp Stabilizer action.
- **1.0.0:** first version, with the Warp Stabilizer action.

## Using the panel

- The line under the title shows how many clips are selected. Each button tells you what it's about to do, e.g. **Stabilise 3 clips at 10%**.
- Click an action's title to fold it away when you're not using it.
- Each action remembers its own settings.
- If something goes wrong, click **i** at the top, then **Copy**, and paste me the log.

## Adding actions

Tell me the task, click by click, and I'll add it as another action in this panel. Grip's code lives in the jordanmansfield-software repo (`src/grip`), so I build on the current version from there. You don't need to send me anything. Each new version goes on jordanmansfield.dev, and the panel tells you when it's there.

## Tested so far

This version has only run against a stand-in for Premiere's plugin interface, not in Premiere itself. On a couple of clips, check that Result and Smoothness in Effect Controls match the panel and that the analysis starts by itself.
