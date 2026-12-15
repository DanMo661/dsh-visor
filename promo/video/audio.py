#!/usr/bin/env python3
"""
Procedural minimalist tech-aurora soundtrack + synced UI micro-SFX for DSH Visor v1.0 launch video.
Outputs a 48kHz 16-bit stereo WAV of exact duration (28.0s). Zero external downloads, 100% original.
"""
import math
import os
import struct
import sys
import wave

SR = 48000
DUR = 28.0
N = int(SR * DUR)

# Warm modern electronic progression (120 BPM, 1 bar = 2.0s)
# Cm9 -> Abmaj7 -> Ebmaj9 -> Bb6/9 (loops gently with bright resolution on finale)
CHORDS = [
    (0.0,  3.5,  [130.81, 155.56, 196.00, 233.08, 293.66]),  # Cm9
    (3.5,  8.0,  [103.83, 155.56, 196.00, 261.63, 311.13]),  # Abmaj7
    (8.0,  13.0, [155.56, 196.00, 233.08, 293.66, 349.23]),  # Ebmaj9
    (13.0, 16.8, [116.54, 174.61, 233.08, 261.63, 293.66]),  # Bb6/9
    (16.8, 20.4, [130.81, 155.56, 196.00, 233.08, 293.66]),  # Cm9
    (20.4, 24.0, [103.83, 155.56, 196.00, 261.63, 311.13]),  # Abmaj7
    (24.0, 28.0, [155.56, 233.08, 293.66, 311.13, 392.00]),  # Ebmaj9 bright resolve
]

# Soft plucked glass arpeggio notes (pentatonic Eb major / C minor)
ARP_SCALE = [311.13, 349.23, 392.00, 466.16, 523.25, 622.25, 783.99]

# Scene cut whoosh timestamps
CUTS = [3.5, 8.0, 13.0, 16.8, 20.4, 24.0]


def env_ad(t, a, d):
    if t < 0.0 or t >= a + d:
        return 0.0
    if t < a:
        return t / a
    return math.exp(-4.5 * (t - a) / max(d, 1e-6))


def main():
    out_path = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(__file__), "soundtrack.wav")
    left = [0.0] * N
    right = [0.0] * N

    # 1. Warm lush stereo pad chords with gentle rhythmic breathing
    two_pi = 2.0 * math.pi
    for start, end, freqs in CHORDS:
        i0 = max(0, int((start - 0.15) * SR))
        i1 = min(N, int((end + 0.45) * SR))
        span = end - start
        for idx in range(i0, i1):
            t = idx / SR
            rel = t - start
            # Smooth attack & release crossfade
            if rel < 0.0:
                amp = 0.0
            elif rel < 0.45:
                amp = 0.5 * (1.0 - math.cos(math.pi * rel / 0.45))
            elif t > end:
                amp = math.exp(-5.0 * (t - end))
            else:
                amp = 1.0
            # Gentle 120 BPM pulse breathing (depth 18%)
            beat_phase = (t * 2.0) % 1.0
            breath = 0.84 + 0.16 * (0.5 - 0.5 * math.cos(two_pi * beat_phase))
            val_l = 0.0
            val_r = 0.0
            for k, f in enumerate(freqs):
                # Subtle stereo detune & warm 2nd harmonic
                fl = f * (1.0 - 0.0018 * ((k % 2) * 2 - 1))
                fr = f * (1.0 + 0.0018 * ((k % 2) * 2 - 1))
                w = 0.055 if k == 0 else 0.036
                val_l += w * (math.sin(two_pi * fl * t) + 0.22 * math.sin(two_pi * fl * 2.0 * t))
                val_r += w * (math.sin(two_pi * fr * t) + 0.22 * math.sin(two_pi * fr * 2.0 * t))
            g = amp * breath
            left[idx] += val_l * g
            right[idx] += val_r * g

    # 2. Subtle deep sub-bass pulse on every half-bar (1.0s)
    bass_notes = [(0.0, 65.41), (3.5, 51.91), (8.0, 77.78), (13.0, 58.27), (16.8, 65.41), (20.4, 51.91), (24.0, 77.78)]
    def bass_freq_at(t):
        f = 65.41
        for st, bf in bass_notes:
            if t >= st:
                f = bf
        return f

    for step in range(int(DUR * 2)):  # every 0.5s (120 BPM beat)
        t0 = step * 0.5
        if t0 < 0.5 or t0 > 26.5:
            continue
        bf = bass_freq_at(t0)
        is_down = (step % 2 == 0)
        gain = 0.13 if is_down else 0.055
        i0 = int(t0 * SR)
        i1 = min(N, int((t0 + 0.42) * SR))
        for idx in range(i0, i1):
            dt = idx / SR - t0
            e = env_ad(dt, 0.012, 0.36)
            s = gain * e * math.sin(two_pi * bf * dt)
            left[idx] += s
            right[idx] += s

    # 3. Delicate crystalline glass arpeggio (every 0.25s = 16th/8th feel)
    pattern = [0, 2, 4, 3, 5, 4, 2, 1, 0, 3, 4, 6, 5, 4, 2, 3]
    for step in range(int(DUR * 4)):
        t0 = step * 0.25
        if t0 < 0.75 or t0 > 26.2:
            continue
        # Leave tiny micro-breaths on select steps so it sounds musical, not robotic
        if step % 8 in (3, 7):
            continue
        f = ARP_SCALE[pattern[step % len(pattern)]]
        pan = 0.35 + 0.30 * math.sin(step * 0.9)
        i0 = int(t0 * SR)
        i1 = min(N, int((t0 + 0.35) * SR))
        for idx in range(i0, i1):
            dt = idx / SR - t0
            e = env_ad(dt, 0.006, 0.30)
            tone = 0.052 * e * (math.sin(two_pi * f * dt) + 0.30 * math.sin(two_pi * f * 2.0 * dt) * math.exp(-12.0 * dt))
            left[idx] += tone * (1.0 - pan)
            right[idx] += tone * pan

    # 4. Soft airy swoosh / click micro-SFX on each scene transition
    for tc in CUTS:
        i0 = max(0, int((tc - 0.12) * SR))
        i1 = min(N, int((tc + 0.24) * SR))
        for idx in range(i0, i1):
            dt = idx / SR - tc
            # Rising soft sine sweep + gentle glass chime
            env = math.exp(-((dt / 0.09) ** 2))
            f_sweep = 260.0 + 480.0 * max(0.0, dt + 0.12) / 0.36
            sw = 0.06 * env * math.sin(two_pi * f_sweep * (dt + 0.12))
            chime = 0.0
            if dt >= 0.0:
                chime = 0.055 * env_ad(dt, 0.004, 0.20) * math.sin(two_pi * 783.99 * dt)
            left[idx] += sw * 0.9 + chime * 0.7
            right[idx] += sw * 1.1 + chime * 1.1

    # 5. Signature Aurora Shimmer Chime when TPS crosses 300 tok/s (around t = 5.45s)
    aurora_notes = [(5.40, 523.25), (5.52, 659.25), (5.64, 783.99), (5.76, 1046.50), (5.88, 1318.51)]
    for t0, f in aurora_notes:
        i0 = int(t0 * SR)
        i1 = min(N, int((t0 + 0.65) * SR))
        for idx in range(i0, i1):
            dt = idx / SR - t0
            e = env_ad(dt, 0.008, 0.58)
            val = 0.065 * e * (math.sin(two_pi * f * dt) + 0.25 * math.sin(two_pi * f * 2.0 * dt))
            left[idx] += val * 0.85
            right[idx] += val * 1.15

    # 6. Warm intro bloom (t = 0.15s) & finale resolve shimmer (t = 24.15s)
    for base_t, chord in [(0.12, [311.13, 392.00, 523.25]), (24.15, [311.13, 466.16, 622.25, 783.99])]:
        for k, f in enumerate(chord):
            t0 = base_t + k * 0.07
            i0 = int(t0 * SR)
            i1 = min(N, int((t0 + 1.1) * SR))
            for idx in range(i0, i1):
                dt = idx / SR - t0
                e = env_ad(dt, 0.015, 0.95)
                val = 0.058 * e * math.sin(two_pi * f * dt)
                left[idx] += val * (0.85 if k % 2 == 0 else 1.15)
                right[idx] += val * (1.15 if k % 2 == 0 else 0.85)

    # 7. Master gentle fade-in (0.3s), fade-out (1.2s), soft tanh limiter, write 16-bit PCM WAV
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    frames = bytearray(N * 4)
    fade_in = int(0.30 * SR)
    fade_out = int(1.20 * SR)
    for idx in range(N):
        g = 1.0
        if idx < fade_in:
            g = idx / fade_in
        elif idx > N - fade_out:
            g = (N - idx) / fade_out
        l = math.tanh(left[idx] * g * 1.35) * 0.86
        r = math.tanh(right[idx] * g * 1.35) * 0.86
        struct.pack_into("<hh", frames, idx * 4, int(l * 32767), int(r * 32767))

    with wave.open(out_path, "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(SR)
        wf.writeframes(frames)

    print(f"Wrote {out_path} ({os.path.getsize(out_path) // 1024} KB, {DUR:.1f}s @ {SR}Hz stereo)")


if __name__ == "__main__":
    main()
