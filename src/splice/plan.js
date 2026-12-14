/*
 * Splice plan: the arithmetic, with no Premiere in it.
 *
 * Everything here counts in whole frames of the sequence. Given a run of clips
 * and a target length, it works out how many frames come off (or go on) each
 * clip, at which end, where every clip sits afterwards, and the order to make
 * the edits in so no clip ever lands on another one part-way through.
 */

(function (root) {
  const Plan = {};

  /**
   * Share `total` frames between clips as evenly as their limits allow.
   * caps[i] is the most clip i can take (0 = leave it alone).
   * Returns { give: [frames per clip], left: frames nobody could take }.
   */
  Plan.spread = function (total, caps) {
    const give = caps.map(() => 0);
    let left = Math.max(0, Math.round(total));
    let active = [];
    caps.forEach((c, i) => { if (c > 0) active.push(i); });
    while (left > 0 && active.length) {
      const share = Math.floor(left / active.length);
      if (share === 0) {
        // Fewer frames than clips: one each, spaced along the run rather than bunched at the front.
        const m = active.length;
        const k = left;
        for (let j = 0; j < k; j++) give[active[Math.floor((j + 0.5) * m / k)]]++;
        left = 0;
        break;
      }
      const next = [];
      for (const i of active) {
        const g = Math.min(share, caps[i] - give[i]);
        give[i] += g;
        left -= g;
        if (give[i] < caps[i]) next.push(i);
      }
      active = next;
    }
    return { give, left };
  };

  /** Split one clip's frames between its start and end. Rooms limit each side (Infinity = no limit). */
  Plan.split = function (amount, from, headRoom, tailRoom) {
    let head = 0;
    let tail = 0;
    if (from === "start") head = amount;
    else if (from === "end") tail = amount;
    else { tail = Math.ceil(amount / 2); head = amount - tail; }   // the odd frame comes off the end
    if (tail > tailRoom) { head += tail - tailRoom; tail = tailRoom; }
    if (head > headRoom) { tail += head - headRoom; head = headRoom; }
    if (tail > tailRoom) tail = tailRoom;
    return { head, tail };
  };

  /**
   * Work out the whole edit.
   *
   * input = {
   *   clips: [{ start, end, headRoom, tailRoom, locked }]   in timeline order; rooms = spare source frames
   *   target      wanted length of the run
   *   from        "start" | "end" | "both": which end of each clip the frames come from
   *   anchor      "start" | "end": which end of the run stays put
   *   minLen      no clip is trimmed below this
   *   roomAfter   free frames after the run before something else is in the way (Infinity = none)
   *   roomBefore  the same, before the run
   * }
   */
  Plan.build = function (input) {
    const clips = input.clips;
    const n = clips.length;
    const from = input.from || "both";
    const anchor = input.anchor === "end" ? "end" : "start";
    const minLen = Math.max(1, Math.round(input.minLen || 1));
    const runStart = clips[0].start;
    const runEnd = clips[n - 1].end;
    const span = runEnd - runStart;
    const lens = clips.map(c => c.end - c.start);
    const sum = lens.reduce((a, b) => a + b, 0);
    const gaps = span - sum;
    const want = Math.max(0, Math.round(input.target));

    const room = anchor === "start" ? input.roomAfter : input.roomBefore;
    const maxLen = span + (room == null ? Infinity : room);
    const goal = Math.min(want, maxLen);
    const noRoom = want > maxLen ? want - maxLen : 0;

    const delta = goal - sum;
    const out = clips.map((c, i) => ({ len: lens[i], cutHead: 0, cutTail: 0 }));
    let stuck = 0;       // frames still to remove when every clip is at its minimum or locked
    let noMedia = 0;     // frames still to add when the spare source media ran out

    if (delta < 0) {
      const caps = clips.map((c, i) => (c.locked ? 0 : Math.max(0, lens[i] - minLen)));
      const r = Plan.spread(-delta, caps);
      stuck = r.left;
      r.give.forEach((g, i) => {
        const s = Plan.split(g, from, Infinity, Infinity);
        out[i].cutHead = s.head;
        out[i].cutTail = s.tail;
      });
    } else if (delta > 0) {
      const roomOf = c => ({
        head: from === "end" ? 0 : Math.max(0, Math.floor(c.headRoom || 0)),
        tail: from === "start" ? 0 : Math.max(0, Math.floor(c.tailRoom || 0))
      });
      const caps = clips.map(c => { if (c.locked) return 0; const r = roomOf(c); return r.head + r.tail; });
      const r = Plan.spread(delta, caps);
      noMedia = r.left;
      r.give.forEach((g, i) => {
        const rm = roomOf(clips[i]);
        const s = Plan.split(g, from, rm.head, rm.tail);
        out[i].cutHead = -s.head;
        out[i].cutTail = -s.tail;
      });
    }

    let total = 0;
    out.forEach(o => { o.newLen = o.len - o.cutHead - o.cutTail; total += o.newLen; });
    if (anchor === "start") {
      let pos = runStart;
      out.forEach(o => { o.newStart = pos; o.newEnd = pos + o.newLen; pos = o.newEnd; });
    } else {
      let pos = runEnd;
      for (let i = n - 1; i >= 0; i--) { out[i].newEnd = pos; out[i].newStart = pos - out[i].newLen; pos = out[i].newStart; }
    }
    out.forEach((o, i) => {
      o.start = clips[i].start;
      o.end = clips[i].end;
      o.locked = !!clips[i].locked;
      o.changed = o.cutHead !== 0 || o.cutTail !== 0 || o.newStart !== o.start;
    });

    return {
      clips: out,
      count: n,
      current: span,          // the run as it is now, gaps included
      clipTotal: sum,         // just the clips
      gaps,                   // frames of gap that get closed
      target: want,
      total,                  // what the run will be
      miss: total - want,     // 0 = lands exactly; + = still too long; - = falls short
      stuck, noMedia, noRoom,
      anchor, from, minLen,
      runStart, runEnd,
      newStart: out[0].newStart,
      newEnd: out[n - 1].newEnd,
      changed: out.some(o => o.changed)
    };
  };

  /**
   * The edits, in a safe order. Each op is { i, op: "start" | "end" | "move", by } in frames:
   * "start" and "end" move that edge of the clip by `by` frames (so +2 on a start is a 2-frame
   * trim, -2 lets 2 frames back out); "move" slides the whole clip.
   *
   * They're all relative on purpose. Premiere works out every edit in a transaction from where
   * the clip was before the transaction began, not from where the earlier edits leave it, so an
   * edit written as "put this edge at frame N" lands in the wrong place once the clip has moved.
   * (Found on a real sequence: lengthening left gaps until this was changed.)
   *
   *   A. everything that shrinks, shrinks where it stands
   *   B. clips slide to their new places: left-movers from the left, then right-movers from the right
   *   C. everything that grows, grows into the room that's now free
   */
  Plan.ops = function (plan) {
    const ops = [];
    const cs = plan.clips;
    const core = cs.map(c => {
      const sh = Math.max(c.cutHead, 0);
      const st = Math.max(c.cutTail, 0);
      const gh = Math.max(-c.cutHead, 0);
      const gt = Math.max(-c.cutTail, 0);
      return { sh, st, gh, gt, by: (c.newStart + gh) - (c.start + sh) };
    });
    cs.forEach((c, i) => {
      if (core[i].sh) ops.push({ i, op: "start", by: core[i].sh });
      if (core[i].st) ops.push({ i, op: "end", by: -core[i].st });
    });
    for (let i = 0; i < cs.length; i++) if (core[i].by < 0) ops.push({ i, op: "move", by: core[i].by });
    for (let i = cs.length - 1; i >= 0; i--) if (core[i].by > 0) ops.push({ i, op: "move", by: core[i].by });
    cs.forEach((c, i) => {
      if (core[i].gh) ops.push({ i, op: "start", by: -core[i].gh });
      if (core[i].gt) ops.push({ i, op: "end", by: core[i].gt });
    });
    return ops;
  };

  /* ------------------------------------------------------- time as text */

  /** frames -> "m:ss:ff" (or "h:mm:ss:ff"), counted at the sequence's whole frame rate. */
  Plan.tc = function (frames, fps) {
    fps = Math.max(1, Math.round(fps || 25));
    const neg = frames < 0;
    let f = Math.abs(Math.round(frames));
    const ff = f % fps; f = (f - ff) / fps;
    const ss = f % 60; f = (f - ss) / 60;
    const mm = f % 60; const hh = (f - mm) / 60;
    const p = v => String(v).padStart(2, "0");
    return (neg ? "-" : "") + (hh ? hh + ":" + p(mm) : String(mm)) + ":" + p(ss) + ":" + p(ff);
  };

  /** A short signed length: "+1:02" / "-0:14" (seconds:frames), or "12f" style for under a second. */
  Plan.short = function (frames, fps) {
    fps = Math.max(1, Math.round(fps || 25));
    const a = Math.abs(Math.round(frames));
    const sign = frames < 0 ? "-" : "+";
    if (a < fps) return sign + a + "f";
    if (a >= 60 * fps) return sign + Plan.tc(a, fps);
    return sign + Math.floor(a / fps) + ":" + String(a % fps).padStart(2, "0");
  };

  /**
   * Read a typed length. Returns frames, or null if it can't be read.
   *   "45"  "45s"  "45.5"      seconds
   *   "1080f"                  frames
   *   "45:12"                  seconds:frames
   *   "1:02:10"  "0:01:02:10"  minutes:seconds:frames, hours:minutes:seconds:frames
   */
  Plan.parse = function (text, fps) {
    fps = Math.max(1, Math.round(fps || 25));
    const t = String(text || "").trim().toLowerCase().replace(/;/g, ":").replace(",", ".");
    if (!t) return null;
    let m = t.match(/^(\d+)\s*(f|fr|frames?)$/);
    if (m) return parseInt(m[1], 10);
    m = t.match(/^(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?)?$/);
    if (m) return Math.round(parseFloat(m[1]) * fps);
    if (/^\d+(:\d+){1,3}$/.test(t)) {
      const p = t.split(":").map(x => parseInt(x, 10));
      const ff = p.pop();
      let secs = 0;
      p.forEach(v => { secs = secs * 60 + v; });
      return secs * fps + ff;
    }
    return null;
  };

  root.SplicePlan = Plan;
  if (typeof module !== "undefined" && module.exports) module.exports = Plan;
})(typeof globalThis !== "undefined" ? globalThis : this);
