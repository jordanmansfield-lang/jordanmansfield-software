// Slate Helper — does the listening for the Slate panel in Premiere Pro.
//
// Premiere plugins can't decode audio or run heavy maths, and Premiere's own
// Synchronize command can't be triggered from a plugin, so this small menu-bar
// app does the work: it reads the audio of each selected clip (with Apple's own
// decoders, so MP4, MOV, M4A, WAV, AIFF and MP3 all work), finds where each clip
// sits against the reference recording, and sends the positions back to Slate,
// which moves the clips. Everything stays on this Mac (127.0.0.1 only).
//
// Messages (JSON text frames):
//   Helper → Slate  {"t":"hello","app":"Slate Helper","version":"1.0.0"}
//                   {"t":"progress","id":"job1","done":3,"total":12,"label":"Listening to C0012.MP4"}
//                   {"t":"result","id":"job1","clips":[{"id":"c1","placed":true,"start":12.34,"ratio":3.1,"z":22.0,"via":"c0"}],
//                    "errors":[{"id":"c5","message":"No audio in this file"}]}
//   Slate → Helper  {"t":"sync","id":"job1","clips":[{"id":"c0","path":"/…/ZOOM0001.WAV","in":0,"out":3600,"start":0,"ref":true}, …]}
//                   {"t":"cancel","id":"job1"}
//
// Command line (used by the automatic build checks):
//   SlateHelper --selftest                  maths checks
//   SlateHelper --match REF CLIP            prints where CLIP starts inside REF
//   SlateHelper --solve job.json            runs a sync job and prints the result JSON

import Foundation
import Accelerate
import AVFoundation
#if canImport(AppKit)
import AppKit
import Network
import ServiceManagement
#endif

let VERSION = "1.0.0"
let PORT: UInt16 = 51851

// MARK: - Settings shared with the prototype (proto/sync.py)

let SR: Double = 8000          // decode rate
let HOP = 40                   // 5 ms feature hop
let WIN = 160                  // 20 ms window
let FPS: Double = SR / Double(HOP)
let MIN_RATIO = 1.25           // best match must beat the next best by 25 %
let MIN_Z = 9.0                // and stand well clear of the noise floor

struct SyncError: Error, CustomStringConvertible {
    let description: String
    init(_ s: String) { description = s }
}

// MARK: - Decoding

/// Mono 8 kHz Float samples of `path` between `from` and `to` seconds (file time).
func decodeAudio(path: String, from: Double, to: Double?) throws -> [Float] {
    let url = URL(fileURLWithPath: path)
    guard FileManager.default.fileExists(atPath: path) else { throw SyncError("File not found (offline?)") }
    let asset = AVURLAsset(url: url)
    let tracks = asset.tracks(withMediaType: .audio)
    if tracks.isEmpty {
        let ext = url.pathExtension.lowercased()
        if ext == "mxf" { throw SyncError("MXF files can't be read by macOS — not supported yet") }
        throw SyncError("No audio in this file")
    }
    let reader: AVAssetReader
    do { reader = try AVAssetReader(asset: asset) } catch { throw SyncError("Can't open file: \(error.localizedDescription)") }
    let settings: [String: Any] = [
        AVFormatIDKey: kAudioFormatLinearPCM,
        AVSampleRateKey: SR,
        AVNumberOfChannelsKey: 1,
        AVLinearPCMBitDepthKey: 32,
        AVLinearPCMIsFloatKey: true,
        AVLinearPCMIsBigEndianKey: false,
        AVLinearPCMIsNonInterleaved: false,
    ]
    let output = AVAssetReaderAudioMixOutput(audioTracks: tracks, audioSettings: settings)   // mixes every audio track to mono
    output.alwaysCopiesSampleData = false
    guard reader.canAdd(output) else { throw SyncError("Can't read this file's audio") }
    reader.add(output)
    let start = CMTime(seconds: max(0, from), preferredTimescale: 48000)
    if let to = to, to > from {
        reader.timeRange = CMTimeRange(start: start, duration: CMTime(seconds: to - max(0, from), preferredTimescale: 48000))
    } else if from > 0 {
        reader.timeRange = CMTimeRange(start: start, duration: .positiveInfinity)
    }
    guard reader.startReading() else { throw SyncError("Can't read this file: \(reader.error?.localizedDescription ?? "unknown error")") }
    var out: [Float] = []
    if let to = to { out.reserveCapacity(Int((to - from) * SR) + 1024) }
    while let buf = output.copyNextSampleBuffer() {
        guard let block = CMSampleBufferGetDataBuffer(buf) else { continue }
        let len = CMBlockBufferGetDataLength(block)
        var chunk = [Float](repeating: 0, count: len / 4)
        chunk.withUnsafeMutableBytes { raw in
            _ = CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: len, destination: raw.baseAddress!)
        }
        out.append(contentsOf: chunk)
    }
    if reader.status == .failed { throw SyncError("Couldn't finish reading: \(reader.error?.localizedDescription ?? "unknown error")") }
    return out
}

// MARK: - Features (onset envelope, 5 ms steps)

func features(_ samples: [Float]) -> [Double] {
    let n0 = samples.count
    if n0 < WIN + HOP { return [] }
    var x = [Double](repeating: 0, count: n0)
    x[0] = Double(samples[0])
    for i in 1..<n0 { x[i] = Double(samples[i]) - 0.97 * Double(samples[i - 1]) }   // pre-emphasis
    let n = (n0 - WIN) / HOP + 1
    var sq = [Double](repeating: 0, count: n0 + 1)
    for i in 0..<n0 { sq[i + 1] = sq[i] + x[i] * x[i] }
    var le = [Double](repeating: 0, count: n)
    for k in 0..<n {
        let s = k * HOP
        le[k] = log((sq[s + WIN] - sq[s]) / Double(WIN) + 1e-9)
    }
    var d = [Double](repeating: 0, count: n)
    for k in 1..<n { d[k] = max(0, le[k] - le[k - 1]) }
    // clip at the 99.5th percentile (numpy's linear interpolation)
    let sorted = d.sorted()
    let pos = 0.995 * Double(n - 1)
    let lo = Int(pos.rounded(.down)), hi = min(lo + 1, n - 1)
    let cap = sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - Double(lo)) + 1e-9
    var mean = 0.0
    for k in 0..<n { d[k] = min(d[k], cap); mean += d[k] }
    mean /= Double(n)
    var varSum = 0.0
    for k in 0..<n { d[k] -= mean; varSum += d[k] * d[k] }
    let sd = (varSum / Double(n)).squareRoot()
    if sd > 0 { for k in 0..<n { d[k] /= sd } }
    return d
}

// MARK: - FFT correlation (Accelerate)

final class FFT {
    let log2n: vDSP_Length
    let n: Int
    let setup: FFTSetupD
    init(size: Int) {
        var l: vDSP_Length = 1
        while (1 << l) < size { l += 1 }
        log2n = l
        n = 1 << Int(l)
        setup = vDSP_create_fftsetupD(l, FFTRadix(kFFTRadix2))!
    }
    deinit { vDSP_destroy_fftsetupD(setup) }

    /// Packed real FFT (vDSP format, scaled ×2).
    func forward(_ x: [Double]) -> (re: [Double], im: [Double]) {
        var buf = [Double](repeating: 0, count: n)
        for i in 0..<min(x.count, n) { buf[i] = x[i] }
        var re = [Double](repeating: 0, count: n / 2), im = [Double](repeating: 0, count: n / 2)
        re.withUnsafeMutableBufferPointer { rp in
            im.withUnsafeMutableBufferPointer { ip in
                var split = DSPDoubleSplitComplex(realp: rp.baseAddress!, imagp: ip.baseAddress!)
                buf.withUnsafeBufferPointer { bp in
                    bp.baseAddress!.withMemoryRebound(to: DSPDoubleComplex.self, capacity: n / 2) {
                        vDSP_ctozD($0, 2, &split, 1, vDSP_Length(n / 2))
                    }
                }
                vDSP_fft_zripD(setup, &split, 1, log2n, FFTDirection(FFT_FORWARD))
            }
        }
        return (re, im)
    }

    /// Linear convolution of two signals given their packed spectra (true scale).
    func convolve(_ a: (re: [Double], im: [Double]), _ b: (re: [Double], im: [Double])) -> [Double] {
        let h = n / 2
        var re = [Double](repeating: 0, count: h), im = [Double](repeating: 0, count: h)
        re[0] = a.re[0] * b.re[0]          // DC
        im[0] = a.im[0] * b.im[0]          // Nyquist
        for k in 1..<h {
            re[k] = a.re[k] * b.re[k] - a.im[k] * b.im[k]
            im[k] = a.re[k] * b.im[k] + a.im[k] * b.re[k]
        }
        var out = [Double](repeating: 0, count: n)
        re.withUnsafeMutableBufferPointer { rp in
            im.withUnsafeMutableBufferPointer { ip in
                var split = DSPDoubleSplitComplex(realp: rp.baseAddress!, imagp: ip.baseAddress!)
                vDSP_fft_zripD(setup, &split, 1, log2n, FFTDirection(FFT_INVERSE))
                out.withUnsafeMutableBufferPointer { op in
                    op.baseAddress!.withMemoryRebound(to: DSPDoubleComplex.self, capacity: h) {
                        vDSP_ztocD(&split, 1, $0, 2, vDSP_Length(h))
                    }
                }
            }
        }
        var scale = 1.0 / Double(4 * n)
        vDSP_vsmulD(out, 1, &scale, &out, 1, vDSP_Length(n))
        return out
    }
}

extension FFT {
    /// Phase-only cross-correlation: out[k] peaks where b matches a shifted right by k samples.
    func crossPhat(_ a: (re: [Double], im: [Double]), _ b: (re: [Double], im: [Double])) -> [Double] {
        let h = n / 2
        var re = [Double](repeating: 0, count: h), im = [Double](repeating: 0, count: h)
        re[0] = a.re[0] * b.re[0] >= 0 ? 1 : -1      // DC (real only)
        im[0] = a.im[0] * b.im[0] >= 0 ? 1 : -1      // Nyquist (real only)
        for k in 1..<h {
            let r = a.re[k] * b.re[k] + a.im[k] * b.im[k]          // conj(a) · b
            let i = a.re[k] * b.im[k] - a.im[k] * b.re[k]
            let m = (r * r + i * i).squareRoot() + 1e-12
            re[k] = r / m; im[k] = i / m
        }
        var out = [Double](repeating: 0, count: n)
        re.withUnsafeMutableBufferPointer { rp in
            im.withUnsafeMutableBufferPointer { ip in
                var split = DSPDoubleSplitComplex(realp: rp.baseAddress!, imagp: ip.baseAddress!)
                vDSP_fft_zripD(setup, &split, 1, log2n, FFTDirection(FFT_INVERSE))
                out.withUnsafeMutableBufferPointer { op in
                    op.baseAddress!.withMemoryRebound(to: DSPDoubleComplex.self, capacity: h) {
                        vDSP_ztocD(&split, 1, $0, 2, vDSP_Length(h))
                    }
                }
            }
        }
        return out
    }
}

/// Sample-accurate shift of `clip` inside `segment` (which starts `pad` seconds before
/// the clip's rough position). Returns (shift seconds relative to the rough position, sharpness).
func fineShift(clip: [Float], segment: [Float], pad: Double) -> (Double, Double)? {
    let maxShift = Int(pad * SR)
    if clip.count < Int(SR) || segment.count < clip.count + maxShift { return nil }
    let f = FFT(size: clip.count + segment.count)
    let c = f.crossPhat(f.forward(clip.map { Double($0) }), f.forward(segment.map { Double($0) }))
    let span = min(2 * maxShift, segment.count - clip.count)
    var best = 0
    for k in 0...span where c[k] > c[best] { best = k }
    var absVals = (0...span).map { abs(c[$0]) }
    absVals.sort()
    let noise = absVals[absVals.count / 2] * 1.4826 + 1e-12
    var frac = 0.0
    if best > 0 && best < span {
        let y0 = c[best - 1], y1 = c[best], y2 = c[best + 1]
        let d = y0 - 2 * y1 + y2
        if d < 0 { frac = 0.5 * (y0 - y2) / d }
    }
    return ((Double(best) + frac) / SR - pad, c[best] / noise)
}

let FINE_PAD = 0.1          // search ±100 ms around the rough match
let FINE_WINDOW = 20.0      // seconds of audio compared
let FINE_MIN_SHARPNESS = 15.0

struct Match { let lag: Double; let peak: Double; let ratio: Double; let z: Double
    var confident: Bool { ratio >= MIN_RATIO && z >= MIN_Z }
}

/// A long signal (the reference timeline) prepared once, then matched against many clips.
final class Reference {
    let b: [Double]
    let cb: [Double]
    private var cache: [Int: (FFT, (re: [Double], im: [Double]))] = [:]
    init(_ b: [Double]) {
        self.b = b
        var c = [Double](repeating: 0, count: b.count + 1)
        for i in 0..<b.count { c[i + 1] = c[i] + b[i] * b[i] }
        cb = c
    }
    private func prepared(for la: Int) -> (FFT, (re: [Double], im: [Double])) {
        var size = 1
        while size < la + b.count - 1 { size <<= 1 }
        if let p = cache[size] { return p }
        let f = FFT(size: size)
        let p = (f, f.forward(b))
        cache[size] = p
        return p
    }

    /// Where does clip `a` sit inside this reference? lag = reference frame of a[0].
    func match(_ a: [Double], minOverlapSeconds: Double = 8) -> Match? {
        let la = a.count, lb = b.count
        if la < 2 || lb < 2 { return nil }
        let (fft, B) = prepared(for: la)
        let A = fft.forward(Array(a.reversed()))
        let c = fft.convolve(A, B)
        var ca = [Double](repeating: 0, count: la + 1)
        for i in 0..<la { ca[i + 1] = ca[i] + a[i] * a[i] }
        let total = la + lb - 1
        let minOv = max(min(Int(minOverlapSeconds * FPS), Int(0.6 * Double(la))), 2)
        var ncc = [Double](repeating: -1, count: total)
        var ok = [Bool](repeating: false, count: total)
        for k in 0..<total {
            let lag = k - (la - 1)
            let i0 = max(0, -lag), i1 = min(la, lb - lag)
            let ov = i1 - i0
            if ov < minOv { continue }
            let ea = ca[i1] - ca[i0]
            let eb = cb[i1 + lag] - cb[i0 + lag]
            let den = max(ea * eb, 1e-12).squareRoot()
            ncc[k] = (c[k] / den) * pow(Double(ov) / Double(la), 0.25)
            ok[k] = true
        }
        var best = 0, peak = -Double.infinity
        for k in 0..<total where ok[k] && ncc[k] > peak { peak = ncc[k]; best = k }
        if !(peak > 0) { return nil }
        let guardFrames = Int(0.5 * FPS)
        var second = 0.0
        var absVals: [Double] = []
        absVals.reserveCapacity(total)
        for k in 0..<total where ok[k] && abs(k - best) > guardFrames {
            second = max(second, ncc[k])
            absVals.append(abs(ncc[k]))
        }
        var noise = 1e-9
        if !absVals.isEmpty {
            absVals.sort()
            let m = absVals.count
            let med = m % 2 == 1 ? absVals[m / 2] : 0.5 * (absVals[m / 2 - 1] + absVals[m / 2])
            noise = med * 1.4826 + 1e-9
        }
        var frac = 0.0
        if best > 0 && best < total - 1 && ok[best - 1] && ok[best + 1] {
            let y0 = ncc[best - 1], y1 = ncc[best], y2 = ncc[best + 1]
            let dd = y0 - 2 * y1 + y2
            if dd < 0 { frac = 0.5 * (y0 - y2) / dd }
        }
        let lagFrames = Double(best - (la - 1)) + frac
        return Match(lag: lagFrames / FPS, peak: peak, ratio: peak / max(second, 1e-9), z: peak / noise)
    }
}

// MARK: - Solving a whole selection

struct ClipJob {
    let id: String
    let path: String
    let inPoint: Double      // seconds into the file
    let outPoint: Double     // seconds into the file
    let start: Double        // current timeline position (seconds)
    let isRef: Bool
}

struct ClipResult { let id: String; let placed: Bool; let start: Double; let ratio: Double; let z: Double; let via: String }

final class Solver {
    var progress: (Int, Int, String) -> Void = { _, _, _ in }
    var cancelled: () -> Bool = { false }
    private var featureCache: [String: [Double]] = [:]

    private func key(_ c: ClipJob) -> String {
        let mtime = (try? FileManager.default.attributesOfItem(atPath: c.path)[.modificationDate] as? Date)?.timeIntervalSince1970 ?? 0
        return "\(c.path)|\(mtime)|\(String(format: "%.4f", c.inPoint))|\(String(format: "%.4f", c.outPoint))"
    }

    func solve(_ clips: [ClipJob]) -> (results: [ClipResult], errors: [(String, String)]) {
        var feats: [String: [Double]] = [:]
        var errors: [(String, String)] = []
        let total = clips.count + 1
        for (i, c) in clips.enumerated() {
            if cancelled() { return ([], [("", "Cancelled")]) }
            progress(i, total, "Listening to " + (c.path as NSString).lastPathComponent)
            let k = key(c)
            if let f = featureCache[k] { feats[c.id] = f; continue }
            do {
                let s = try decodeAudio(path: c.path, from: c.inPoint, to: c.outPoint > c.inPoint ? c.outPoint : nil)
                let f = features(s)
                if f.count < Int(2 * FPS) { errors.append((c.id, "Too short or silent to sync")); continue }
                featureCache[k] = f
                feats[c.id] = f
            } catch {
                errors.append((c.id, "\(error)"))
            }
        }

        // Placed clips: the reference clips, where they already sit.
        var placed: [String: (start: Double, via: String, ratio: Double, z: Double)] = [:]
        for c in clips where c.isRef && feats[c.id] != nil { placed[c.id] = (c.start, "", 0, 0) }
        if placed.isEmpty {
            return ([], errors + [("", "The reference clips have no usable audio")])
        }
        var pending = clips.filter { !$0.isRef && feats[$0.id] != nil }
        var pass = 0
        while !pending.isEmpty && pass < 6 {
            pass += 1
            if cancelled() { return ([], [("", "Cancelled")]) }
            // Build one timeline-long signal from every placed clip (averaged where they overlap).
            let starts = placed.map { $0.value.start }
            let origin = starts.min()!
            var end = origin
            for (id, p) in placed { end = max(end, p.start + Double(feats[id]!.count) / FPS) }
            let len = Int(((end - origin) * FPS).rounded(.up)) + 1
            var sum = [Double](repeating: 0, count: len), cnt = [Double](repeating: 0, count: len)
            for (id, p) in placed {
                let f = feats[id]!
                let o = Int(((p.start - origin) * FPS).rounded())
                for j in 0..<f.count where o + j >= 0 && o + j < len { sum[o + j] += f[j]; cnt[o + j] += 1 }
            }
            for j in 0..<len where cnt[j] > 1 { sum[j] /= cnt[j] }
            let ref = Reference(sum)
            var newly: [ClipJob] = []
            for (i, c) in pending.enumerated() {
                if cancelled() { return ([], [("", "Cancelled")]) }
                progress(clips.count, total, "Matching \(i + 1) of \(pending.count)" + (pass > 1 ? " (pass \(pass))" : ""))
                guard let m = ref.match(feats[c.id]!), m.confident else { continue }
                let t = origin + m.lag
                // which placed clip does it overlap most? (reported back as "via")
                var via = "", bestOv = 0.0
                let cEnd = t + Double(feats[c.id]!.count) / FPS
                for (id, p) in placed {
                    let ov = min(cEnd, p.start + Double(feats[id]!.count) / FPS) - max(t, p.start)
                    if ov > bestOv { bestOv = ov; via = id }
                }
                var tFinal = t
                if let v = clips.first(where: { $0.id == via }), let pv = placed[via],
                   let shift = refine(c, at: t, via: v, viaAt: pv.start, feats: feats[c.id]!) {
                    tFinal = t + shift
                }
                placed[c.id] = (tFinal, via, m.ratio, m.z)
                newly.append(c)
            }
            if newly.isEmpty { break }
            let done = Set(newly.map { $0.id })
            pending.removeAll { done.contains($0.id) }
        }
        progress(total, total, "Done")
        var results: [ClipResult] = []
        for c in clips where !c.isRef {
            if let p = placed[c.id] { results.append(ClipResult(id: c.id, placed: true, start: p.start, ratio: p.ratio, z: p.z, via: p.via)) }
            else if feats[c.id] != nil { results.append(ClipResult(id: c.id, placed: false, start: c.start, ratio: 0, z: 0, via: "")) }
        }
        return (results, errors)
    }
}

extension Solver {
    /// Lines up the real waveforms around the rough match. Returns the correction in seconds,
    /// or nil when the waveforms don't agree clearly enough (then the rough match stands).
    func refine(_ c: ClipJob, at t: Double, via v: ClipJob, viaAt tv: Double, feats f: [Double]) -> Double? {
        let cDur = Double(f.count) / FPS
        let vDur = max(0, v.outPoint - v.inPoint)
        let o0 = max(t, tv) + FINE_PAD, o1 = min(t + cDur, tv + (vDur > 0 ? vDur : cDur)) - FINE_PAD
        if o1 - o0 < 2 { return nil }
        let w = min(FINE_WINDOW, o1 - o0)
        // the busiest stretch of the overlap (most onsets), in 1 s steps
        var bestStart = o0, bestScore = -Double.infinity
        var s = o0
        while s + w <= o1 + 1e-9 {
            let a = Int((s - t) * FPS), b = min(f.count, Int((s + w - t) * FPS))
            var score = 0.0
            if a < b { for k in a..<b { score += max(0, f[k]) } }
            if score > bestScore { bestScore = score; bestStart = s }
            s += 1
        }
        let cFrom = c.inPoint + (bestStart - t)
        let vFrom = v.inPoint + (bestStart - tv) - FINE_PAD
        guard let clipAudio = try? decodeAudio(path: c.path, from: cFrom, to: cFrom + w),
              let segment = try? decodeAudio(path: v.path, from: max(0, vFrom), to: vFrom + w + 2 * FINE_PAD),
              vFrom >= 0 else { return nil }
        guard let r = fineShift(clip: clipAudio, segment: segment, pad: FINE_PAD) else { return nil }
        if r.1 < FINE_MIN_SHARPNESS || abs(r.0) > 0.05 { return nil }
        return r.0
    }
}

func parseJob(_ obj: [String: Any]) -> [ClipJob] {
    let list = obj["clips"] as? [[String: Any]] ?? []
    return list.compactMap { d in
        guard let id = d["id"] as? String, let path = d["path"] as? String else { return nil }
        func num(_ k: String) -> Double { (d[k] as? NSNumber)?.doubleValue ?? 0 }
        return ClipJob(id: id, path: path, inPoint: num("in"), outPoint: num("out"), start: num("start"), isRef: (d["ref"] as? Bool) ?? false)
    }
}

func resultJSON(id: String, _ r: (results: [ClipResult], errors: [(String, String)])) -> [String: Any] {
    return [
        "t": "result", "id": id,
        "clips": r.results.map { ["id": $0.id, "placed": $0.placed, "start": $0.start, "ratio": $0.ratio, "z": $0.z, "via": $0.via] as [String: Any] },
        "errors": r.errors.map { ["id": $0.0, "message": $0.1] },
    ]
}

// MARK: - Command line

func selfTest() -> Bool {
    var ok = true
    // 1. FFT convolution matches the direct sum.
    var rng = SystemRandomNumberGenerator()
    let a = (0..<37).map { _ in Double.random(in: -1...1, using: &rng) }
    let b = (0..<101).map { _ in Double.random(in: -1...1, using: &rng) }
    let f = FFT(size: a.count + b.count - 1)
    let c = f.convolve(f.forward(a), f.forward(b))
    var worst = 0.0
    for k in 0..<(a.count + b.count - 1) {
        var s = 0.0
        for i in 0..<a.count { let j = k - i; if j >= 0 && j < b.count { s += a[i] * b[j] } }
        worst = max(worst, abs(s - c[k]))
    }
    print("fft convolution max error \(worst)")
    if worst > 1e-9 { ok = false; print("FAIL fft") }
    // 2. A noisy, filtered excerpt is found at the right place; an unrelated clip is not.
    func burst(_ n: Int, _ seed: UInt64) -> [Float] {
        var s = seed
        func rnd() -> Double { s = s &* 6364136223846793005 &+ 1442695040888963407; return Double(s >> 11) / Double(1 << 53) }
        var out = [Float](repeating: 0, count: n)
        var t = 0
        while t < n {
            let dur = Int((0.08 + rnd() * 0.27) * SR)
            if rnd() < 0.25 { t += Int((0.2 + rnd()) * SR); continue }
            let amp = 0.2 + rnd() * 0.8
            for i in 0..<dur where t + i < n {
                let w = 0.5 - 0.5 * cos(2 * Double.pi * Double(i) / Double(dur))
                out[t + i] += Float((rnd() * 2 - 1) * w * amp)
            }
            t += Int(Double(dur) * (0.7 + rnd() * 0.4))
        }
        return out
    }
    let ref = burst(Int(600 * SR), 1)
    let trueStart = 123.456
    let s0 = Int(trueStart * SR)
    var clip = Array(ref[s0..<(s0 + Int(40 * SR))])
    var s: UInt64 = 9
    for i in 0..<clip.count {
        s = s &* 6364136223846793005 &+ 1442695040888963407
        clip[i] = clip[i] * 0.3 + Float(Double(s >> 11) / Double(1 << 53) - 0.5) * 0.08
        if i > 0 { clip[i] = 0.6 * clip[i] + 0.4 * clip[i - 1] }      // dull it like a camera mic
    }
    let R = Reference(features(ref))
    if let m = R.match(features(clip)) {
        print(String(format: "excerpt rough: lag %.4f (true %.4f) ratio %.2f z %.1f", m.lag, trueStart, m.ratio, m.z))
        if !m.confident || abs(m.lag - trueStart) > 0.05 { ok = false; print("FAIL excerpt rough") }
        let from = Int((m.lag - FINE_PAD) * SR)
        let w = Int(FINE_WINDOW * SR)
        if let r = fineShift(clip: Array(clip[0..<w]), segment: Array(ref[from..<(from + w + Int(2 * FINE_PAD * SR))]), pad: FINE_PAD) {
            let fine = m.lag + r.0
            print(String(format: "excerpt fine: lag %.5f sharpness %.1f", fine, r.1))
            if r.1 < FINE_MIN_SHARPNESS || abs(fine - trueStart) > 0.002 { ok = false; print("FAIL excerpt fine") }
        } else { ok = false; print("FAIL excerpt fine: none") }
    } else { ok = false; print("FAIL excerpt: no match") }
    let other = burst(Int(40 * SR), 77)
    if let m = R.match(features(other)) {
        print(String(format: "unrelated: ratio %.2f z %.1f", m.ratio, m.z))
        if m.confident { ok = false; print("FAIL unrelated matched") }
    }
    print(ok ? "SELFTEST PASS" : "SELFTEST FAIL")
    return ok
}

func runCommandLine(_ args: [String]) -> Int32? {
    guard args.count > 1 else { return nil }
    switch args[1] {
    case "--selftest":
        return selfTest() ? 0 : 1
    case "--match" where args.count >= 4:
        do {
            let r = Reference(features(try decodeAudio(path: args[2], from: 0, to: nil)))
            if let m = r.match(features(try decodeAudio(path: args[3], from: 0, to: nil))) {
                print(String(format: "lag %.4f ratio %.3f z %.2f %@", m.lag, m.ratio, m.z, m.confident ? "CONFIDENT" : "WEAK"))
            } else { print("no match") }
            return 0
        } catch { print("error: \(error)"); return 2 }
    case "--solve" where args.count >= 3:
        guard let data = FileManager.default.contents(atPath: args[2]),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { print("bad job file"); return 2 }
        let solver = Solver()
        solver.progress = { d, t, l in FileHandle.standardError.write("[\(d)/\(t)] \(l)\n".data(using: .utf8)!) }
        let r = solver.solve(parseJob(obj))
        let out = try! JSONSerialization.data(withJSONObject: resultJSON(id: "cli", r), options: [.prettyPrinted, .sortedKeys])
        print(String(data: out, encoding: .utf8)!)
        return 0
    default:
        return nil
    }
}

// MARK: - WebSocket server + menu bar

#if canImport(AppKit)
final class Server {
    private var listener: NWListener?
    private var clients: [ObjectIdentifier: NWConnection] = [:]
    private let work = DispatchQueue(label: "slate.work")
    private let solver = Solver()
    private var cancelledJobs = Set<String>()
    private(set) var serverError: String?
    private(set) var status = "Waiting for Slate in Premiere"
    var connected: Bool { !clients.isEmpty }
    var onChange: (() -> Void)?

    func start() {
        do {
            let params = NWParameters.tcp
            params.allowLocalEndpointReuse = true
            params.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: NWEndpoint.Port(rawValue: PORT)!)
            let ws = NWProtocolWebSocket.Options()
            ws.autoReplyPing = true
            ws.maximumMessageSize = 64 * 1024 * 1024
            params.defaultProtocolStack.applicationProtocols.insert(ws, at: 0)
            let listener = try NWListener(using: params)
            listener.stateUpdateHandler = { [weak self] state in
                guard let self = self else { return }
                if case .failed(let err) = state {
                    self.serverError = "Can't open port \(PORT): \(err.localizedDescription)"
                    self.onChange?()
                }
            }
            listener.newConnectionHandler = { [weak self] conn in self?.accept(conn) }
            listener.start(queue: .main)
            self.listener = listener
        } catch {
            serverError = "Can't start: \(error.localizedDescription)"
        }
    }

    private func accept(_ conn: NWConnection) {
        let id = ObjectIdentifier(conn)
        conn.stateUpdateHandler = { [weak self] state in
            guard let self = self else { return }
            switch state {
            case .ready:
                self.clients[id] = conn
                self.send(["t": "hello", "app": "Slate Helper", "version": VERSION], to: conn)
                self.status = "Connected to Slate"
                self.onChange?()
            case .failed, .cancelled:
                self.clients.removeValue(forKey: id)
                if self.clients.isEmpty { self.status = "Waiting for Slate in Premiere" }
                self.onChange?()
            default: break
            }
        }
        conn.start(queue: .main)
        receive(on: conn)
    }

    private func receive(on conn: NWConnection) {
        conn.receiveMessage { [weak self] data, context, _, error in
            guard let self = self else { return }
            if let data = data, !data.isEmpty,
               let meta = context?.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata {
                if meta.opcode == .text { self.handle(data, from: conn) }
                if meta.opcode == .close { conn.cancel(); return }
            }
            if error == nil { self.receive(on: conn) } else { conn.cancel() }
        }
    }

    private func handle(_ data: Data, from conn: NWConnection) {
        guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let t = obj["t"] as? String else { return }
        let jobId = obj["id"] as? String ?? "job"
        switch t {
        case "ping":
            send(["t": "pong", "version": VERSION], to: conn)
        case "cancel":
            work.async { self.cancelledJobs.insert(jobId) }
        case "sync":
            let clips = parseJob(obj)
            status = "Syncing \(clips.count) clips…"
            onChange?()
            work.async {
                self.cancelledJobs.remove(jobId)
                self.solver.cancelled = { [weak self] in self?.cancelledJobs.contains(jobId) ?? true }
                var last = Date.distantPast
                self.solver.progress = { [weak self] done, total, label in
                    let now = Date()
                    if now.timeIntervalSince(last) < 0.15 && done < total { return }
                    last = now
                    DispatchQueue.main.async { self?.send(["t": "progress", "id": jobId, "done": done, "total": total, "label": label], to: conn) }
                }
                let r = self.solver.solve(clips)
                DispatchQueue.main.async {
                    self.send(resultJSON(id: jobId, r), to: conn)
                    self.status = "Connected to Slate"
                    self.onChange?()
                }
            }
        default: break
        }
    }

    private func send(_ obj: [String: Any], to conn: NWConnection) {
        guard let data = try? JSONSerialization.data(withJSONObject: obj) else { return }
        let meta = NWProtocolWebSocket.Metadata(opcode: .text)
        let context = NWConnection.ContentContext(identifier: "slate", metadata: [meta])
        conn.send(content: data, contentContext: context, isComplete: true, completion: .contentProcessed { _ in })
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    private var item: NSStatusItem!
    private let server = Server()

    func applicationDidFinishLaunching(_ notification: Notification) {
        item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let image = NSImage(systemSymbolName: "waveform", accessibilityDescription: "Slate Helper") {
            image.isTemplate = true
            item.button?.image = image
        } else {
            item.button?.title = "Slate"
        }
        server.onChange = { [weak self] in self?.rebuildMenu() }
        server.start()
        rebuildMenu()
    }

    // Slate opens slatehelper://open to start the app; nothing else to do once it's running.
    func application(_ application: NSApplication, open urls: [URL]) {}

    private func rebuildMenu() {
        let menu = NSMenu()
        menu.addItem(disabled("Slate Helper \(VERSION)"))
        menu.addItem(.separator())
        menu.addItem(disabled(server.serverError ?? server.status))
        menu.addItem(.separator())
        if #available(macOS 13.0, *) {
            let login = NSMenuItem(title: "Open at Login", action: #selector(toggleLogin), keyEquivalent: "")
            login.target = self
            login.state = SMAppService.mainApp.status == .enabled ? .on : .off
            menu.addItem(login)
        }
        menu.addItem(NSMenuItem(title: "Quit Slate Helper", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))
        item.menu = menu
    }

    private func disabled(_ title: String) -> NSMenuItem {
        let it = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        it.isEnabled = false
        return it
    }

    @objc private func toggleLogin() {
        if #available(macOS 13.0, *) {
            do {
                if SMAppService.mainApp.status == .enabled { try SMAppService.mainApp.unregister() }
                else { try SMAppService.mainApp.register() }
            } catch {
                let alert = NSAlert()
                alert.messageText = "Couldn't change Open at Login"
                alert.informativeText = "Add Slate Helper in System Settings → General → Login Items instead.\n\n\(error.localizedDescription)"
                alert.runModal()
            }
            rebuildMenu()
        }
    }
}
#endif

if let code = runCommandLine(CommandLine.arguments) { exit(code) }
#if canImport(AppKit)
let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
#endif
