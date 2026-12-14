/* A stand-in for Premiere's UXP API, just detailed enough to exercise Splice (grown from Gimbal's). */
const TPS = 254016000000;

function makeMock(cfg = {}) {
  cfg = Object.assign({
    respectMarks: true,        // createSequenceFromMedia takes only the marked range
    overwriteMarks: true,      // overwrite edits use the source clip's marks
    outInclusive: false,       // marks treat Out as the last frame (adds a frame)
    nestMode: "nest",          // or "individual"
    menuBase: 0,               // Warp menu values count from 0 or 1
    removeTakesLinked: false,  // removing a video clip also removes its linked audio
    nestBringsAudio: false,    // an audio-less nest still lands with an (empty) audio clip
    analysisMs: 30000,
    activatesNew: true,
    trimMode: "trim",          // createSetStartAction: "trim" or "move"
    buttonParams: false,       // Warp's Analyze/Cancel buttons throw when read
    ignoreSets: 0,             // Premiere ignores the first N writes to a freshly added Warp
    resetOnAnalysis: false,    // Warp's Smoothness goes back to 50 when analysis finishes
    neverSets: false,          // writes to Warp never take
    detachedUnreadable: false, // an effect not yet on a clip can't be read
    linkFollows: false,        // editing a video clip also edits its linked audio
    noMediaLength: false       // Premiere won't say how long a source is
  }, cfg);

  const undo = [];
  let idc = 0;
  const now = () => Date.now();

  class TickTime {
    constructor(t) { this.ticksNumber = Math.round(t); }
    get ticks() { return String(this.ticksNumber); }
    get seconds() { return this.ticksNumber / TPS; }
    static createWithTicks(s) { return new TickTime(Number(s)); }
  }
  TickTime.TIME_ZERO = new TickTime(0);
  class Guid { constructor(s) { this.s = s; } toString() { return this.s; } static fromString(s) { return new Guid(s); } }
  class RectF { constructor() { this.width = 0; this.height = 0; } }
  class PointF { constructor(x, y) { this.x = x; this.y = y; } }
  const FrameRate = { createWithValue: v => ({ value: v }) };
  const Constants = {
    MediaType: { ANY: 0, DATA: 1, VIDEO: 2, AUDIO: 3 },
    TrackItemType: { EMPTY: 0, CLIP: 1 },
    ProjectItemType: { BIN: 0, CLIP: 1, COMPOUND: 2, FILE: 3, ROOT: 4 }
  };

  class Param {
    constructor(name, value, opts = {}) { this.displayName = name; this.value = value; this.varying = !!opts.varying; this.kind = Array.isArray(value) ? "point" : typeof value; }
    isTimeVarying() { return this.varying; }
    async getStartValue() { return this.kind === "point" ? { value: { value: this.value.slice() } } : { value: { value: this.value } }; }
    createKeyframe(v) {
      if (this.kind === "point") { if (!(v instanceof PointF)) throw new Error("Position needs a PointF"); return { v: [v.x, v.y] }; }
      if (typeof v !== this.kind) throw new Error(`${this.displayName} wants ${this.kind}, got ${typeof v}`);
      return { v };
    }
    createSetValueAction(kf) {
      return () => {
        const c = this.comp;
        if (c && c.isWarp && (cfg.neverSets || c.ignore > 0)) { if (c.ignore > 0) c.ignore--; return; }
        this.value = kf.v; this.varying = false;
      };
    }
    createSetTimeVaryingAction(on) { return () => { this.varying = on; }; }
  }
  class Component {
    constructor(mn, dn, params) { this.mn = mn; this.dn = dn; this.params = params; params.forEach(p => { p.comp = this; }); }
    async getMatchName() { return this.mn; }
    async getDisplayName() { return this.dn; }
    getParamCount() { return this.params.length; }
    getParam(i) {
      if (this.isWarp && cfg.detachedUnreadable && !this.attached) throw new Error("not attached");
      const p = this.params[i]; if (p.throws) throw new Error("can't read a button"); return p;
    }
    p(name) { return this.params.find(x => x.displayName === name); }
  }
  const motion = (o = {}) => new Component("AE.ADBE Motion", "Motion", [
    new Param("Position", o.position || [0.5, 0.5], { varying: o.posVarying }),
    new Param("Scale", o.scale == null ? 100 : o.scale, { varying: o.scaleVarying }),
    new Param("Scale Width", 100), new Param("Uniform Scale", true),
    new Param("Rotation", o.rotation || 0), new Param("Anchor Point", [0.5, 0.5]),
    new Param("Anti-flicker Filter", 0),
    new Param("Crop Left", o.cropLeft || 0), new Param("Crop Top", 0), new Param("Crop Right", 0), new Param("Crop Bottom", 0)
  ]);
  const opacity = (v = 100, varying = false) => new Component("AE.ADBE Opacity", "Opacity", [new Param("Opacity", v, { varying }), new Param("Blend Mode", 0)]);
  const warp = () => {
    const buttons = cfg.buttonParams ? [Object.assign(new Param("Analyze", 0), { throws: true }), Object.assign(new Param("Cancel", 0), { throws: true })] : [];
    const c = new Component("AE.ADBE SubspaceStabilizer", "Warp Stabilizer", buttons.concat([
      new Param("Result", cfg.menuBase + 0), new Param("Smoothness", 50), new Param("Method", cfg.menuBase + 3),
      new Param("Preserve Scale", false), new Param("Framing", cfg.menuBase + 2), new Param("Detailed Analysis", false)
    ]));
    c.isWarp = true;
    c.ignore = cfg.ignoreSets;
    return c;
  };
  const generic = (mn, dn) => new Component(mn, dn, [new Param("Amount", 0)]);

  class ProjectItem {
    constructor(o) { Object.assign(this, { id: "pi" + (++idc), type: Constants.ProjectItemType.CLIP }, o); }
    getId() { return this.id; }
    createSetNameAction(n) { return () => { this.name = n; if (this.seq) this.seq.name = n; }; }
  }
  class ClipItem extends ProjectItem {
    async isSequence() { return !!this.seq; }
    async isMulticamClip() { return !!this.multicam; }
    async isMergedClip() { return false; }
    async isOffline() { return false; }
    getVideoFrameRect() { return this.seq ? { width: this.seq.w, height: this.seq.h } : { width: this.w, height: this.h }; }
    async getFootageInterpretation() { const f = this.fps; return { getFrameRate: () => f }; }
    frame() { return TPS / (this.fps || 25); }
    snap(t) { const f = this.frame(); return Math.round(t / f) * f; }
    async getInPoint() { return new TickTime(this.marks ? this.marks.in : 0); }
    async getOutPoint() { return new TickTime(this.marks ? this.marks.out : this.duration); }
    createSetInOutPointsAction(i, o) {
      return () => { this.marks = { in: this.snap(i.ticksNumber), out: this.snap(o.ticksNumber) + (cfg.outInclusive ? this.frame() : 0) }; };
    }
    createClearInOutPointsAction() { return () => { this.marks = null; }; }
    async getSequence() { return this.seq || null; }
    async getMedia() { if (cfg.noMediaLength) throw new Error('no media'); const d = this.duration; return { getDuration: () => new TickTime(d) }; }
    range(useMarks) { return useMarks && this.marks ? [this.marks.in, this.marks.out] : [0, this.duration]; }
  }

  class TrackItem {
    constructor(o) {
      Object.assign(this, { speed: 1, reversed: false, selected: false, adj: false }, o);
      if (!this.components) this.components = this.kind === "video" ? [opacity(), motion()] : [];
    }
    async getName() { return this.name || this.pi.name; }
    async getStartTime() { this.alive(); return new TickTime(this.start); }
    async getEndTime() { this.alive(); return new TickTime(this.end); }
    // speed-changed clips report In/Out in "stretched" time
    async getInPoint() { return new TickTime(this.srcIn / this.speed); }
    async getOutPoint() { return new TickTime((this.srcIn + (this.end - this.start) * this.speed) / this.speed); }
    async getSpeed() { return this.speed; }
    async isSpeedReversed() { return this.reversed ? 1 : 0; }
    async isAdjustmentLayer() { return this.adj; }
    async getProjectItem() { return this.pi; }
    async getTrackIndex() { return this.track.index; }
    async getIsSelected() { return this.selected; }
    alive() { if (this.dead) throw new Error("stale track item"); }
    async getComponentChain() {
      const it = this;
      return {
        getComponentCount: () => it.components.length,
        getComponentAtIndex: i => it.components[i],
        createAppendComponentAction: comp => () => {
          if (comp.isWarp && Math.abs(it.speed - 1) > 1e-6) throw new Error("Warp and speed can't share a clip");
          if (comp.isWarp) { comp.addedAt = now(); comp.attached = true; }
          it.components.push(comp);
        },
        createRemoveComponentAction: comp => () => { it.components = it.components.filter(c => c !== comp); }
      };
    }
    mates() {   // with linkFollows, an edit to the picture carries its linked audio
      if (!cfg.linkFollows || this.kind !== "video") return [this];
      const out = [this];
      for (const tr of this.track.seq.audio) for (const it of tr.items) if (it.linkId === this.linkId) out.push(it);
      return out;
    }
    // Like the real thing: an edit is worked out from where the clip is when the edit is created
    // (before the transaction runs), then applied as that much of a change.
    createSetEndAction(t) { needLock(); const d = cfg.absoluteEdits ? null : t.ticksNumber - this.end; return () => { this.mates().forEach(m => { m.end = d == null ? t.ticksNumber : m.end + d; }); }; }
    createSetStartAction(t) {
      needLock();
      const d0 = cfg.absoluteEdits ? null : t.ticksNumber - this.start;
      return () => {
        this.mates().forEach(m => {
          const d = d0 == null ? t.ticksNumber - m.start : d0;
          if (cfg.trimMode === "trim") { m.start += d; m.srcIn += d * m.speed; } else { m.start += d; m.end += d; }
        });
      };
    }
    createMoveAction(t) { needLock(); return () => { this.mates().forEach(m => { m.start += t.ticksNumber; m.end += t.ticksNumber; }); }; }
  }
  class VideoClipTrackItem extends TrackItem {}
  class AudioClipTrackItem extends TrackItem {}

  class Track {
    constructor(seq, kind, index) { this.seq = seq; this.kind = kind; this.index = index; this.items = []; }
    getTrackItems() { return this.items.slice().sort((a, b) => a.start - b.start); }
    add(o) {
      const it = new (this.kind === "video" ? VideoClipTrackItem : AudioClipTrackItem)(Object.assign({ kind: this.kind, track: this }, o));
      this.items.push(it);
      return it;
    }
    remove(it) { this.items = this.items.filter(x => x !== it); it.dead = true; }
    clear(a, b) {   // what an overwrite does to whatever sits in [a, b)
      for (const it of this.items.slice()) {
        if (it.end <= a || it.start >= b) continue;
        if (it.start >= a && it.end <= b) { this.remove(it); continue; }
        if (it.start < a && it.end > b) {   // split
          const tail = this.add(Object.assign({}, it, { components: it.components, start: b, srcIn: it.srcIn + (b - it.start) * it.speed, dead: false }));
          tail.linkId = it.linkId;
          it.end = a;
          continue;
        }
        if (it.start < a) it.end = a;
        else { it.srcIn += (b - it.start) * it.speed; it.start = b; }
      }
    }
  }

  class Sequence {
    constructor(project, name, o) {
      this.project = project;
      this.name = name;
      this.guid = new Guid("seq-" + (++idc));
      Object.assign(this, { w: 1920, h: 1080, fps: 25 }, o);
      this.video = [0, 1, 2].map(i => new Track(this, "video", i));
      this.audio = [0, 1, 2].map(i => new Track(this, "audio", i));
      this.pi = new ClipItem({ name, seq: this });
    }
    frame() { return TPS / this.fps; }
    async getVideoTrackCount() { return this.video.length; }
    async getAudioTrackCount() { return this.audio.length; }
    async getVideoTrack(i) { return this.video[i]; }
    async getAudioTrack(i) { return this.audio[i]; }
    async getTimebase() { return String(TPS / this.fps); }
    async getInPoint() { return new TickTime(this.inT || 0); }
    async getOutPoint() { return new TickTime(this.outT || 0); }
    async getProjectItem() { return this.pi; }
    async getEndTime() { const ends = this.video.concat(this.audio).flatMap(t => t.items.map(i => i.end)); return new TickTime(ends.length ? Math.max(...ends) : 0); }
    async getFrameSize() { return { width: this.w, height: this.h }; }
    async getSelection() {
      const sel = this.video.concat(this.audio).flatMap(t => t.items.filter(i => i.selected));
      return { getTrackItems: async () => sel };
    }
    async getSettings() {
      const seq = this;
      const st = { w: seq.w, h: seq.h, fps: seq.fps };
      return {
        st,
        getVideoFrameRect: async () => Object.assign(new RectF(), { width: st.w, height: st.h }),
        setVideoFrameRect: async r => { st.w = r.width; st.h = r.height; return true; },
        setPreviewFrameRect: async () => true,
        getVideoFrameRate: () => ({ value: st.fps }),
        setVideoFrameRate: fr => { st.fps = fr.value; return true; }
      };
    }
    createSetSettingsAction(s) { return () => { this.w = s.st.w; this.h = s.st.h; this.fps = s.st.fps; }; }
    async isDoneAnalyzingForVideoEffects() {
      for (const t of this.video) for (const it of t.items) for (const c of it.components) {
        if (c.isWarp && now() - c.addedAt < cfg.analysisMs) return false;
        if (c.isWarp && cfg.resetOnAnalysis && !c.resetDone) { c.resetDone = true; c.p("Smoothness").value = 50; }
      }
      return true;
    }
    lenOf(len) { const f = this.frame(); return Math.ceil(len / f - 1e-6) * f; }   // timeline clips are whole frames
    place(pi, time, vIdx, aIdx) {
      while (this.video.length <= vIdx) this.video.push(new Track(this, "video", this.video.length));
      while (this.audio.length <= aIdx) this.audio.push(new Track(this, "audio", this.audio.length));
      const link = "L" + (++idc);
      if (pi.seq && cfg.nestMode === "nest") {
        const len = this.lenOf(Number(pi.seq.endTicks()));
        this.video[vIdx].clear(time, time + len);
        this.video[vIdx].add({ pi, start: time, end: time + len, srcIn: 0, linkId: link });
        const hasAudio = pi.seq.audio.some(t => t.items.length);
        if (hasAudio || cfg.nestBringsAudio) {
          this.audio[aIdx].clear(time, time + len);
          this.audio[aIdx].add({ pi, start: time, end: time + len, srcIn: 0, linkId: link });
        }
        return;
      }
      if (pi.seq) {   // "individual clips": the clips inside come through instead
        for (const it of pi.seq.video[0].items) {
          this.video[vIdx].clear(time + it.start, time + it.end);
          this.video[vIdx].add({ pi: it.pi, start: time + it.start, end: time + it.end, srcIn: it.srcIn, linkId: link });
        }
        return;
      }
      const [i, o] = pi.range(cfg.overwriteMarks);
      const len = this.lenOf(o - i);
      this.video[vIdx].clear(time, time + len);
      this.video[vIdx].add({ pi, start: time, end: time + len, srcIn: i, linkId: link });
      if (pi.hasAudio) {
        this.audio[aIdx].clear(time, time + len);
        this.audio[aIdx].add({ pi, start: time, end: time + len, srcIn: i, linkId: link, components: [] });
      }
    }
    endTicks() { const ends = this.video.concat(this.audio).flatMap(t => t.items.map(i => i.end)); return ends.length ? Math.max(...ends) : 0; }
    removeItems(items) {
      const all = new Set(items);
      if (cfg.removeTakesLinked) {
        for (const it of items) for (const t of this.video.concat(this.audio)) for (const x of t.items) if (x.linkId && x.linkId === it.linkId) all.add(x);
      }
      for (const it of all) it.track.remove(it);
    }
  }

  const editor = seq => ({
    createOverwriteItemAction: (pi, time, v, a) => () => seq.place(pi, time.ticksNumber, v, a),
    createRemoveItemsAction: (sel, ripple) => () => { if (ripple) throw new Error("ripple not mocked"); seq.removeItems(sel.items); }
  });

  class Bin extends ProjectItem {
    constructor(name) { super({ name, type: Constants.ProjectItemType.BIN }); this.items = []; }
    async getItems() { return this.items.slice(); }
    createBinAction(name) { return () => { this.items.push(new Bin(name)); }; }
  }

  class Project {
    constructor() {
      this.guid = new Guid("project-1");
      this.root = new Bin("root");
      this.root.type = Constants.ProjectItemType.ROOT;
      this.sequences = [];
      this.open = new Set();
      this.active = null;
      this.txCount = 0;
    }
    async getActiveSequence() { return this.active; }
    async setActiveSequence(s) { this.active = s; this.open.add(s); return true; }
    async getRootItem() { return this.root; }
    async getSequence(g) { return this.sequences.find(s => s.guid.toString() === g.toString()) || null; }
    async closeSequence(s) { return this.open.delete(s); }
    async deleteSequence(s) {
      this.sequences = this.sequences.filter(x => x !== s);
      const drop = b => { b.items = b.items.filter(i => i !== s.pi); b.items.forEach(i => i.items && drop(i)); };
      drop(this.root);
      for (const q of this.sequences) for (const t of q.video.concat(q.audio)) for (const it of t.items.slice()) if (it.pi === s.pi) t.remove(it);
      this.open.delete(s);
      return true;
    }
    async createSequenceFromMedia(name, clips, bin) {
      const c = clips[0];
      const seq = new Sequence(this, name, { w: c.w, h: c.h, fps: c.fps });
      const [i, o] = c.range(cfg.respectMarks);
      const link = "L" + (++idc);
      seq.video[0].add({ pi: c, start: 0, end: o - i, srcIn: i, linkId: link });
      if (c.hasAudio) seq.audio[0].add({ pi: c, start: 0, end: o - i, srcIn: i, linkId: link, components: [] });
      this.sequences.push(seq);
      (bin || this.root).items.push(seq.pi);
      this.open.add(seq);
      if (cfg.activatesNew) this.active = seq;
      return seq;
    }
    lockedAccess(cb) { this.locked = true; try { cb(); } finally { this.locked = false; } }
    executeTransaction(cb, label) {
      const acts = [];
      cb({ addAction: a => { acts.push(a); return true; } });
      acts.forEach(a => { a(); audit(this); });
      undo.push(label);
      this.txCount++;
      return true;
    }
  }

  const faults = [];
  const needLock = () => { if (!project.locked) throw new Error("Requires locked access"); };
  function audit(project) {
    for (const q of project.sequences) for (const tr of q.video.concat(q.audio)) {
      const items = tr.items.slice().sort((a, b) => a.start - b.start);
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (it.end <= it.start) faults.push(`${it.pi.name} has no length`);
        if (it.start < 0) faults.push(`${it.pi.name} starts before zero`);
        if (i && items[i - 1].end > it.start + 1) faults.push(`${items[i - 1].pi.name} overlaps ${it.pi.name} on ${tr.kind[0].toUpperCase()}${tr.index + 1}`);
        if (!it.pi.seq && (it.srcIn < -1 || it.srcIn + (it.end - it.start) * it.speed > it.pi.duration + 1)) faults.push(`${it.pi.name} plays past its source`);
      }
    }
  }

  const project = new Project();
  const ppro = {
    TickTime, Guid, RectF, PointF, FrameRate, Constants,
    VideoClipTrackItem, AudioClipTrackItem,
    Project: { getActiveProject: async () => project },
    ClipProjectItem: { cast: pi => (pi instanceof ClipItem ? pi : null) },
    FolderItem: { cast: pi => pi },
    SequenceEditor: { getEditor: editor },
    TrackItemSelection: {
      createEmptySelection(cb) { const sel = { items: [], addItem(i) { this.items.push(i); return true; } }; cb(sel); return true; }
    },
    Markers: { getMarkers: async seq => ({ getMarkers: () => (seq.markers || []).map(m => ({ getStart: () => new TickTime(m.t), getName: () => m.name || "" })) }) },
    VideoFilterFactory: {
      getMatchNames: async () => ["AE.ADBE Lumetri", "AE.ADBE SubspaceStabilizer", "PR.ADBE Gamma Correction"],
      getDisplayNames: async () => ["Lumetri Color", "Warp Stabilizer", "Gamma Correction"],
      createComponent: async mn => (mn === "AE.ADBE SubspaceStabilizer" ? warp() : generic(mn, mn))
    }
  };

  // helpers for building a scene
  const sec = s => Math.round(s * TPS);
  const scene = {
    project, ppro, undo, cfg, sec, TPS, faults,
    clip(o) { return new ClipItem(Object.assign({ w: 3840, h: 2160, fps: 50, duration: sec(20), hasAudio: true }, o)); },
    sequence(name, o) { const s = new Sequence(project, name, o); project.sequences.push(s); project.root.items.push(s.pi); project.active = s; project.open.add(s); return s; },
    put(seq, clip, track, start, len, inSec, o = {}) {
      const link = "L" + (++idc);
      const speed = o.speed || 1;
      const v = seq.video[track].add({ pi: clip, start: sec(start), end: sec(start + len), srcIn: sec(inSec), speed, linkId: link, selected: !!o.select,
        components: [opacity(o.opacity, o.opacityVarying), motion(o)].concat(o.effects || []) });
      if (clip.hasAudio && !o.noAudio) seq.audio[track].add({ pi: clip, start: sec(start), end: sec(start + len), srcIn: sec(inSec), speed, linkId: link, components: [] });
      return v;
    },
    lumetri: () => generic("AE.ADBE Lumetri", "Lumetri Color"),
    warpComp: warp
  };
  return scene;
}

module.exports = { makeMock, TPS };
