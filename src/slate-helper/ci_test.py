"""End-to-end check of Slate Helper on a real Mac (run by the build workflow).

Makes a 10-minute "recorder" WAV and some "camera" clips (dull, noisy, AAC-encoded
.m4a and PCM .wav) cut from it at known times, plus one unrelated clip, then asks the
built helper to sync them and checks every answer. Standard library only.
"""
import json, math, os, random, struct, subprocess, sys, tempfile, wave

SR = 48000
BIN = sys.argv[1]
tmp = tempfile.mkdtemp()


def event(seconds, seed):
    r = random.Random(seed)
    n = int(seconds * SR)
    out = [0.0] * n
    t = 0
    while t < n:
        dur = int(r.uniform(0.08, 0.35) * SR)
        if r.random() < 0.25:
            t += int(r.uniform(0.2, 1.2) * SR)
            continue
        amp = r.uniform(0.05, 0.3)
        prev = 0.0
        for i in range(dur):
            if t + i >= n:
                break
            w = 0.5 - 0.5 * math.cos(2 * math.pi * i / dur)
            prev = 0.5 * prev + 0.5 * r.uniform(-1, 1)       # a little colour
            out[t + i] += prev * w * amp
        t += int(dur * r.uniform(0.7, 1.1))
    return out


def camera(x, seed):
    r = random.Random(seed)
    y = [0.0] * len(x)
    prev = 0.0
    for i, v in enumerate(x):
        prev = 0.7 * prev + 0.3 * v                          # dull camera mic
        y[i] = prev * 0.8 + r.gauss(0, 0.01)
    return y


def write_wav(path, x):
    with wave.open(path, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(SR)
        w.writeframes(b"".join(struct.pack("<h", max(-32767, min(32767, int(v * 32767)))) for v in x))


print("making test audio…", flush=True)
ref = event(600, 1)
ref_path = os.path.join(tmp, "ZOOM0001.WAV")
write_wav(ref_path, ref)

cases = [  # (name, true start in the recording, length, format, in point used in Premiere)
    ("A001.m4a", 37.25, 45, "m4a", 0.0),
    ("A002.m4a", 212.6, 90, "m4a", 3.0),
    ("B001.wav", 401.04, 30, "wav", 0.0),
    ("B002.m4a", 555.5, 70, "m4a", 0.0),     # runs past the end of the recording
]
jobs = [{"id": "ref", "path": ref_path, "in": 0, "out": 600, "start": 10.0, "ref": True}]
expect = {}
for i, (name, start, length, fmt, inp) in enumerate(cases):
    s0 = int(start * SR)
    seg = ref[s0: s0 + int(length * SR)]
    seg = seg + [0.0] * (int(length * SR) - len(seg))
    cam = camera(seg, 100 + i)
    wav = os.path.join(tmp, name.rsplit(".", 1)[0] + "_src.wav")
    write_wav(wav, cam)
    path = os.path.join(tmp, name)
    if fmt == "m4a":
        subprocess.run(["afconvert", "-f", "m4af", "-d", "aac", "-b", "128000", wav, path], check=True)
    else:
        os.rename(wav, path)
    # Premiere uses the clip from `inp` seconds in, so it should land at ref start + true start + inp
    jobs.append({"id": f"c{i}", "path": path, "in": inp, "out": length, "start": 1000.0 + i * 100, "ref": False})
    expect[f"c{i}"] = 10.0 + start + inp
other = camera(event(40, 99), 7)
other_path = os.path.join(tmp, "UNRELATED.wav")
write_wav(other_path, other)
jobs.append({"id": "x", "path": other_path, "in": 0, "out": 40, "start": 2000.0, "ref": False})
jobs.append({"id": "gone", "path": os.path.join(tmp, "missing.mp4"), "in": 0, "out": 10, "start": 0, "ref": False})

ok = subprocess.run([BIN, "--selftest"]).returncode == 0
r = subprocess.run([BIN, "--match", ref_path, jobs[1]["path"]], capture_output=True, text=True)
print("match:", r.stdout.strip(), r.stderr.strip())

job_path = os.path.join(tmp, "job.json")
json.dump({"clips": jobs}, open(job_path, "w"))
r = subprocess.run([BIN, "--solve", job_path], capture_output=True, text=True)
print(r.stderr[-2000:])
res = json.loads(r.stdout)
by_id = {c["id"]: c for c in res["clips"]}
errs = {e["id"]: e["message"] for e in res["errors"]}
for cid, want in expect.items():
    c = by_id.get(cid)
    got = c and c["placed"] and c["start"]
    good = bool(got) and abs(got - want) < 0.005
    print(f"{cid}: want {want:.3f} got {got} ratio {c and round(c['ratio'], 2)} z {c and round(c['z'], 1)} {'OK' if good else 'FAIL'}")
    ok &= good
xp = by_id.get("x", {}).get("placed")
print("unrelated placed:", xp, "OK" if not xp else "FAIL"); ok &= not xp
print("missing file error:", errs.get("gone"), "OK" if "gone" in errs else "FAIL"); ok &= "gone" in errs
print("ALL PASS" if ok else "SOME CHECKS FAILED")
sys.exit(0 if ok else 1)
