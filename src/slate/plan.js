/*
 * Slate — the planning maths, kept apart from Premiere so it can be tested on its own.
 *
 *   groupClips(items)          → linked video/audio pieces of the same shot, grouped as one "clip"
 *   lanesOf(groups)            → the tracks in the selection, with the auto-picked reference
 *   planMoves(groups, …)       → which clips move where, checking nothing gets overwritten
 *
 * All times are Premiere ticks (254016000000 a second) unless the name says seconds.
 */

/* global module */
(function (root) {
  const TPS = 254016000000;

  /*
   * items: [{ item, kind: "video"|"audio", track, start, end, inPt, outPt, speed, path, name }]
   * Pieces of one shot share a media file, a start and an In point, so that's the key.
   */
  function groupClips(items) {
    const byKey = new Map();
    const skipped = [];
    for (const it of items) {
      if (!it.path) { skipped.push({ name: it.name, why: "not a plain clip (nest, multicam, merged clip or graphic)", pieces: [it] }); continue; }
      const key = it.path + "|" + Math.round(it.start / 1000) + "|" + Math.round(it.inPt / 1000);
      let g = byKey.get(key);
      if (!g) {
        g = { id: "c" + byKey.size, path: it.path, name: it.name, start: it.start, end: it.end, inPt: it.inPt, outPt: it.outPt, speed: it.speed, video: [], audio: [] };
        byKey.set(key, g);
      }
      g.end = Math.max(g.end, it.end);
      g.outPt = Math.max(g.outPt, it.outPt);
      if (it.speed !== 1) g.speed = it.speed;
      (it.kind === "video" ? g.video : g.audio).push(it);
      if (it.kind === "video") g.name = it.name;
    }
    const groups = [];
    for (const g of byKey.values()) {
      if (Math.abs((g.speed || 1) - 1) > 1e-6) { skipped.push({ name: g.name, why: "speed changed (" + Math.round(g.speed * 100) + "%)", pieces: g.video.concat(g.audio) }); continue; }
      g.lane = g.video.length ? "V" + (Math.min(...g.video.map((v) => v.track)) + 1) : "A" + (Math.min(...g.audio.map((a) => a.track)) + 1);
      groups.push(g);
    }
    return { groups, skipped };
  }

  /* Tracks in the selection. Auto reference = the audio-only track holding the most
     recorded time (your recorder); if every clip has video, the busiest track. */
  function lanesOf(groups) {
    const lanes = new Map();
    for (const g of groups) {
      let l = lanes.get(g.lane);
      if (!l) { l = { id: g.lane, audioOnly: true, count: 0, ticks: 0, names: [] }; lanes.set(g.lane, l); }
      l.count++;
      l.ticks += g.end - g.start;
      if (g.video.length) l.audioOnly = false;
      if (l.names.length < 3) l.names.push(g.name);
    }
    const list = [...lanes.values()].sort((a, b) => (a.id[0] === b.id[0] ? parseInt(a.id.slice(1), 10) - parseInt(b.id.slice(1), 10) : a.id[0] === "V" ? -1 : 1));
    const pool = list.filter((l) => l.audioOnly).length ? list.filter((l) => l.audioOnly) : list;
    let auto = null;
    for (const l of pool) if (!auto || l.ticks > auto.ticks) auto = l;
    return { lanes: list, auto: auto ? auto.id : null };
  }

  function overlaps(a0, a1, b0, b1, slack) { return a0 < b1 - slack && b0 < a1 - slack; }

  /*
   * groups: grouped clips; results: { id → { placed, start (seconds), ratio, z } } from the helper
   * others: every clip on the affected tracks that isn't selected: [{ kind, track, start, end, name }]
   * frameTicks: one sequence frame
   * Returns { moves: [{ group, delta }], inSync: [...], noMatch: [...], blocked: [{ group, why }] }
   */
  /*
   * groups: grouped clips; results: { id → { placed, start (seconds), ratio, z } } from the helper
   * others: clips on the affected tracks that won't move: [{ kind, track, start, end, name }]
   * frameTicks: one sequence frame
   * Returns { moves: [{ group, delta, parked? }], inSync, noMatch, blocked: [{ group, why }] }
   *
   * Clips with no match normally stay put. If one is sitting where a synced clip needs to
   * go, it's moved after the end of everything on its tracks instead, so it can't block.
   */
  function planMoves(groups, results, others, frameTicks) {
    const half = frameTicks / 2;
    const tracksOf = (g) => g.video.map((v) => "v" + v.track).concat(g.audio.map((a) => "a" + a.track));
    const label = (k) => (k[0] === "v" ? "V" : "A") + (parseInt(k.slice(1), 10) + 1);
    const base = [];
    for (const o of others) base.push({ k: (o.kind === "video" ? "v" : "a") + o.track, s: o.start, e: o.end, name: o.name });

    const stays = [];            // groups that keep their spot
    const noMatch = [];
    const inSync = [];
    const candidates = [];
    for (const g of groups) {
      const r = results[g.id];
      if (!r) { stays.push(g); continue; }                               // reference, or the helper couldn't read it
      if (!r.placed) { noMatch.push(g); continue; }
      const target = Math.round((r.start * TPS) / frameTicks) * frameTicks;
      const delta = target - g.start;
      if (Math.abs(delta) < half) { inSync.push(g); stays.push(g); continue; }
      candidates.push({ group: g, delta, score: r.ratio * r.z });
    }
    candidates.sort((a, b) => b.score - a.score);                        // most certain matches claim their spot first

    const parked = new Set();
    for (let attempt = 0; attempt < 3; attempt++) {
      const fixedBase = base.slice();
      const spot = (g, s, e) => { for (const k of tracksOf(g)) fixedBase.push({ k, s, e, name: g.name, g }); };
      stays.forEach((g) => spot(g, g.start, g.end));
      noMatch.filter((g) => !parked.has(g)).forEach((g) => spot(g, g.start, g.end));

      // A clip that can't move keeps its current spot, which may block others: repeat until settled.
      const blocked = new Map();
      let accepted = [], fixed = [];
      for (;;) {
        fixed = fixedBase.slice();
        for (const [c] of blocked) for (const k of tracksOf(c.group)) fixed.push({ k, s: c.group.start, e: c.group.end, name: c.group.name, g: c.group });
        accepted = [];
        let more = false;
        for (const c of candidates) {
          if (blocked.has(c)) continue;
          const g = c.group, s = g.start + c.delta, e = g.end + c.delta;
          let why = "", by = null;
          if (s < 0) why = "would start before the beginning of the sequence";
          else for (const k of tracksOf(g)) {
            const hit = fixed.find((f) => f.k === k && overlaps(s, e, f.s, f.e, half));
            if (hit) { why = "would land on top of " + hit.name + " on " + label(k); by = hit.g; break; }
          }
          if (why) { blocked.set(c, { why, by }); more = true; continue; }
          for (const k of tracksOf(g)) fixed.push({ k, s, e, name: g.name, g });
          accepted.push(c);
        }
        if (!more) break;
      }
      // Is an unmatched clip in the way? Move it out and plan again.
      const culprits = [...blocked.values()].map((b) => b.by).filter((g) => g && noMatch.includes(g) && !parked.has(g));
      if (culprits.length && attempt < 2) { culprits.forEach((g) => parked.add(g)); continue; }

      // Unmatched clips that were in the way go after the end of everything on their tracks, in their current order.
      const parkMoves = [];
      const ends = {};
      for (const f of fixed) ends[f.k] = Math.max(ends[f.k] || 0, f.e);
      for (const g of [...parked].sort((a, b) => a.start - b.start)) {
        const keys = tracksOf(g);
        let s = Math.max(...keys.map((k) => ends[k] || 0)) + 10 * TPS;
        s = Math.ceil(s / frameTicks) * frameTicks;
        const e = s + (g.end - g.start);
        keys.forEach((k) => { ends[k] = e; });
        parkMoves.push({ group: g, delta: s - g.start, parked: true });
      }
      return {
        moves: accepted.concat(parkMoves),
        inSync,
        noMatch: noMatch.filter((g) => !parked.has(g)),
        blocked: [...blocked].map(([c, b]) => ({ group: c.group, why: b.why })),
      };
    }
  }

  const api = { TPS, groupClips, lanesOf, planMoves };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.SlatePlan = api;
})(typeof window !== "undefined" ? window : this);
