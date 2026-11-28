"""Make the trial's test clips: 16 kHz mono 16-bit WAVs and clips/manifest.json.

Run with the app's venv, outside any sandbox (`say` needs it):

    voice/.venv/bin/python voice/bench/make_clips.py

Categories:
- clean:   app phrases spoken by Kokoro and macOS `say` voices
- noisy:   some of those phrases with noise mixed in at 20, 10, 5 and 0 dB SNR
- nospeech: silence, room noise, white and pink noise, bursts, clicks, keys
- hard:    no words either, but sounds a VAD may let through: the app's own
           cues from the speakers, loud bursts, and speech played backwards
- echo:    the app's own lines (Kokoro af_heart, the app's voice) as a mic
           would hear them from the speakers, whole and as short fragments
- real:    anything in clips/real/ (your own recordings), converted with
           ffmpeg; the file name is what was said, a name starting with "_"
           means no speech in it

Every clip also gets the voice time the app's Silero VAD measures for it,
with the app's own VAD settings, and whether that VAD would start a turn at
all. The app's filters use that voice time, so analyze.py does too.
"""

import os

os.environ["ORT_DISABLE_TELEMETRY"] = "1"
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["DO_NOT_TRACK"] = "1"

import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
import soundfile as sf

BENCH = Path(__file__).resolve().parent
VOICE = BENCH.parent
sys.path.insert(0, str(VOICE))

from electron_bridge import words_of  # noqa: E402
from models import ensure_models  # noqa: E402

SR = 16000
CLIPS = BENCH / "clips"
REAL = CLIPS / "real"
REAL_16K = CLIPS / "real_16k"
PAD_SECS = 0.2  # quiet each side, like a VAD segment (stop_secs is 0.2)
SPEECH_DBFS = -20.0  # speech level in the mix (RMS over the speech)
FLOOR_DBFS = -70.0  # faint room floor under "clean" speech: a mic is never silent

# Real phrases: commands main handles (src/main/commands.ts) and turns from
# voice/tests/test_bridge.py, with the project names the app uses.
PHRASES = [
    "yes",
    "no",
    "stop",
    "wait",
    "go ahead",
    "yes allow it",
    "allow billing",
    "deny billing",
    "stop billing",
    "status please",
    "list the projects",
    "what agents are running",
    "what is billing doing",
    "start an agent in billing",
    "start an agent in vo sandbox",
    "what is the status of vo sandbox",
    "tell Whirly to fix the failing test",
    "ask Whirly what it is working on",
    "how are you",
    "thanks for asking",
    "I'm going to go to the bathroom now",
    "switch billing to plan mode",
]
KOKORO_VOICES = ["af_heart", "am_michael", "bf_emma", "bm_george"]
SAY_VOICES = ["Samantha", "Daniel", "Karen", "Moira"]
VOICES = [("kokoro", v) for v in KOKORO_VOICES] + [("say", v) for v in SAY_VOICES]
CLEAN_VOICES_PER_PHRASE = 3

NOISY_PHRASES = [
    "yes",
    "no",
    "stop billing",
    "go ahead",
    "allow billing",
    "status please",
    "start an agent in billing",
    "start an agent in vo sandbox",
    "what is billing doing",
    "tell Whirly to fix the failing test",
]
SNRS = [20, 10, 5, 0]
NOISE_KINDS = ["pink", "white", "room"]

# Lines the app says (src/main and voice/tests), in the app's own voice.
APP_LINES = [
    "On it, starting vo sandbox.",
    "Billing is done.",
    "Answer yes or no for billing.",
    "Sorry, that didn't work. The details are on the screen.",
    "There are no project folders in the workspace.",
    "No agents are running right now.",
    "Billing wants to run a command. Allow it?",
]
ECHO_LEVELS = [-35.0, -45.0]
ECHO_FRAGMENTS_PER_LINE = 2


# ---------- signal helpers ----------


def rms_dbfs(x: np.ndarray) -> float:
    r = float(np.sqrt(np.mean(np.square(x, dtype=np.float64)))) if len(x) else 0.0
    return 20 * np.log10(r) if r > 0 else -200.0


def at_level(x: np.ndarray, dbfs: float) -> np.ndarray:
    return x * 10 ** ((dbfs - rms_dbfs(x)) / 20)


def white(rng, n):
    return rng.standard_normal(n)


def pink(rng, n):
    # 1/f spectrum by shaping white noise in the frequency domain.
    spec = np.fft.rfft(rng.standard_normal(n))
    f = np.fft.rfftfreq(n, 1 / SR)
    f[0] = f[1]
    return np.fft.irfft(spec / np.sqrt(f), n)


def room(rng, n):
    # Room tone: mostly low rumble (brown-ish) with a little hiss.
    spec = np.fft.rfft(rng.standard_normal(n))
    f = np.fft.rfftfreq(n, 1 / SR)
    f[0] = f[1]
    shaped = np.fft.irfft(spec / f, n)
    return at_level(shaped, -3) + at_level(pink(rng, n), -15)


NOISE = {"white": white, "pink": pink, "room": room}


def lowpass(x, cutoff):
    spec = np.fft.rfft(x)
    f = np.fft.rfftfreq(len(x), 1 / SR)
    spec[f > cutoff] *= np.exp(-((f[f > cutoff] - cutoff) / 400.0) ** 2)
    return np.fft.irfft(spec, len(x))


def highpass(x, cutoff):
    spec = np.fft.rfft(x)
    f = np.fft.rfftfreq(len(x), 1 / SR)
    spec[f < cutoff] *= (f[f < cutoff] / cutoff) ** 2
    return np.fft.irfft(spec, len(x))


def reverb(rng, x, rt60):
    # Exponentially decaying noise as the room's impulse response.
    n = int(rt60 * SR)
    t = np.arange(n) / SR
    ir = rng.standard_normal(n) * np.exp(-6.9 * t / rt60)
    ir[0] = 8.0  # the direct sound
    y = np.convolve(x, ir)[: len(x) + n // 2]
    return y


def trim(x, rel_db=-40.0):
    """Cut the TTS's own leading and trailing quiet (10 ms frames)."""
    frame = SR // 100
    frames = len(x) // frame
    if frames == 0:
        return x
    e = np.array([rms_dbfs(x[i * frame : (i + 1) * frame]) for i in range(frames)])
    loud = np.where(e > e.max() + rel_db)[0]
    return x[loud[0] * frame : (loud[-1] + 1) * frame]


def pad(x, secs=PAD_SECS):
    z = np.zeros(int(secs * SR))
    return np.concatenate([z, x, z])


def to_int16(x):
    peak = np.max(np.abs(x)) if len(x) else 0
    if peak > 0.98:  # never clip: scale the whole clip down
        x = x * (0.98 / peak)
    return np.round(x * 32767).astype(np.int16)


# ---------- speech sources ----------


class Speech:
    def __init__(self):
        from kokoro_onnx import Kokoro

        paths = ensure_models(download=False)
        self.kokoro = Kokoro(str(paths.kokoro_model), str(paths.kokoro_voices))
        self.tmp = Path(tempfile.mkdtemp(prefix="stt-bench-"))

    def kokoro_say(self, text, voice):
        audio, sr = self.kokoro.create(text, voice=voice, lang="en-us" if voice[0] == "a" else "en-gb")
        return resample(np.asarray(audio, dtype=np.float32), sr)

    def mac_say(self, text, voice):
        aiff = self.tmp / "say.aiff"
        subprocess.run(["say", "-v", voice, "-o", str(aiff), text], check=True)
        return ffmpeg_load(aiff)

    def speak(self, engine, voice, text):
        x = self.kokoro_say(text, voice) if engine == "kokoro" else self.mac_say(text, voice)
        x = trim(x.astype(np.float64))
        if len(x) < SR // 10:
            raise RuntimeError(f"{engine}/{voice} made no audio for {text!r}")
        return x


def ffmpeg_load(path) -> np.ndarray:
    out = subprocess.run(
        ["ffmpeg", "-nostdin", "-v", "error", "-i", str(path), "-ac", "1", "-ar", str(SR), "-f", "s16le", "-"],
        check=True,
        capture_output=True,
    ).stdout
    return np.frombuffer(out, np.int16).astype(np.float64) / 32768.0


def resample(x: np.ndarray, sr: int) -> np.ndarray:
    if sr == SR:
        return x.astype(np.float64)
    with tempfile.NamedTemporaryFile(suffix=".wav") as f:
        sf.write(f.name, x, sr, subtype="FLOAT")
        return ffmpeg_load(f.name)


# ---------- the app's VAD ----------


class AppVAD:
    """Silero VAD with the app's settings (voice/bot.py), timed like the
    bridge does it: each segment counts from the VAD's start report to its
    stop report, plus start_secs, minus stop_secs."""

    def __init__(self):
        from pipecat.audio.vad.silero import SileroVADAnalyzer
        from pipecat.audio.vad.vad_analyzer import VADParams, VADState

        from bot import VAD_START_SECS, VAD_STOP_SECS

        self.cls = SileroVADAnalyzer
        self.params = VADParams(start_secs=VAD_START_SECS, stop_secs=VAD_STOP_SECS)
        self.state = VADState
        self.start_secs, self.stop_secs = VAD_START_SECS, VAD_STOP_SECS

    def measure(self, pcm: np.ndarray) -> tuple[bool, float]:
        vad = self.cls(sample_rate=SR, params=self.params)
        vad.set_sample_rate(SR)
        tail = np.zeros(SR // 2, dtype=np.int16)  # let a last segment end
        audio = np.concatenate([pcm, tail]).tobytes()
        step = 320 * 2  # 20 ms of 16-bit audio, as the transport sends it
        started, voice, seg_at, prev = False, 0.0, None, self.state.QUIET
        for i in range(0, len(audio) - step + 1, step):
            now = (i + step) / 2 / SR
            # analyze_audio only runs this in a thread; called directly here.
            st = vad._run_analyzer(audio[i : i + step])
            if st == self.state.SPEAKING and prev != self.state.SPEAKING and prev != self.state.STOPPING:
                started, seg_at = True, now
            if st == self.state.QUIET and prev == self.state.STOPPING and seg_at is not None:
                voice += max(0.0, now - seg_at + self.start_secs - self.stop_secs)
                seg_at = None
            prev = st
        if seg_at is not None:
            voice += len(audio) / 2 / SR - seg_at + self.start_secs
        vad._executor.shutdown(wait=False)
        return started, round(voice, 3)


# ---------- clip sets ----------


def slug(text):
    return "_".join(words_of(text))[:48] or "x"


def main():
    rng = np.random.default_rng(20261127)
    speech = Speech()
    vad = AppVAD()
    CLIPS.mkdir(parents=True, exist_ok=True)
    for old in CLIPS.glob("*.wav"):
        old.unlink()
    manifest = []

    def add(name, x, category, ref, **extra):
        pcm = to_int16(x)
        path = CLIPS / f"{name}.wav"
        sf.write(path, pcm, SR, subtype="PCM_16")
        started, vad_voice = vad.measure(pcm)
        manifest.append(
            {
                "file": path.relative_to(BENCH).as_posix(),
                "category": category,
                "ref": ref,
                "secs": round(len(pcm) / SR, 3),
                "vad_turn": started,
                "vad_voice_secs": vad_voice,
                **extra,
            }
        )

    def floor(n):
        return at_level(pink(rng, n), FLOOR_DBFS)

    # a. clean speech
    for i, text in enumerate(PHRASES):
        for k in range(CLEAN_VOICES_PER_PHRASE):
            engine, voice = VOICES[(i * CLEAN_VOICES_PER_PHRASE + k) % len(VOICES)]
            s = at_level(speech.speak(engine, voice, text), SPEECH_DBFS)
            x = pad(s)
            add(
                f"clean_{slug(text)}_{voice.lower()}",
                x + floor(len(x)),
                "clean",
                text,
                voice=f"{engine}:{voice}",
                speech_secs=round(len(s) / SR, 3),
            )

    # c. speech plus noise
    for i, text in enumerate(NOISY_PHRASES):
        engine, voice = VOICES[(i * 3 + 1) % len(VOICES)]
        s = at_level(speech.speak(engine, voice, text), SPEECH_DBFS)
        x = pad(s)
        for j, snr in enumerate(SNRS):
            kind = NOISE_KINDS[(i + j) % len(NOISE_KINDS)]
            noise = at_level(NOISE[kind](rng, len(x)), SPEECH_DBFS - snr)
            add(
                f"noisy_{slug(text)}_{kind}_{snr}db",
                x + noise,
                "noisy",
                text,
                voice=f"{engine}:{voice}",
                noise=kind,
                snr_db=snr,
                speech_secs=round(len(s) / SR, 3),
            )

    # b. no speech
    def nospeech(name, x, kind, **extra):
        add(f"nospeech_{name}", x, "nospeech", "", kind=kind, **extra)

    for secs in (1.0, 3.0):
        nospeech(f"silence_{secs:g}s", np.zeros(int(secs * SR)), "silence")
    for level in (-60, -50, -45):
        for secs in (1.5, 3.0):
            n = int(secs * SR)
            nospeech(f"room_{-level}dB_{secs:g}s", at_level(room(rng, n), level), "room", level_dbfs=level)
    for kind in ("white", "pink"):
        for level in (-45, -35, -25):
            n = int(2.0 * SR)
            nospeech(f"{kind}_{-level}dB_2s", at_level(NOISE[kind](rng, n), level), kind, level_dbfs=level)
    nospeech("white_35dB_4s", at_level(white(rng, 4 * SR), -35), "white", level_dbfs=-35)
    nospeech("pink_30dB_4s", at_level(pink(rng, 4 * SR), -30), "pink", level_dbfs=-30)

    def burst_env(n):
        # Fast attack, slower decay, like a cough, a chair or a bump.
        t = np.linspace(0, 1, n)
        return np.minimum(1, t / 0.08) * np.exp(-2.5 * t)

    for kind in ("white", "pink", "room"):
        for secs in (0.2, 0.4, 0.6, 0.8):
            n = int(secs * SR)
            b = at_level(NOISE[kind](rng, n) * burst_env(n), -18)
            total = n + int(rng.uniform(0.5, 1.0) * SR)
            x = at_level(room(rng, total), -60)
            at = int(rng.uniform(0.15, 0.35) * SR)
            x[at : at + n] += b
            nospeech(f"burst_{kind}_{secs:g}s", x, "burst", burst_secs=secs)

    def click(n_ms=4):
        n = int(n_ms / 1000 * SR)
        t = np.arange(n) / SR
        return rng.standard_normal(n) * np.exp(-t / 0.0015)

    for level, count in ((-10, 1), (-20, 1), (-10, 2), (-20, 3)):
        x = at_level(room(rng, int(1.2 * SR)), -60)
        for c in range(count):
            at = int((0.25 + c * 0.18) * SR)
            k = click()
            x[at : at + len(k)] += k * 10 ** (level / 20) / np.max(np.abs(k))
        nospeech(f"click_{count}x_{-level}dB", x, "click", clicks=count)

    def key():
        # A key press: a short bright tick and a short resonant thump.
        n = int(0.03 * SR)
        t = np.arange(n) / SR
        tick = highpass(rng.standard_normal(n), 2000) * np.exp(-t / 0.002)
        f0 = rng.uniform(150, 400)
        thump = np.sin(2 * np.pi * f0 * t) * np.exp(-t / 0.008)
        return tick + 0.6 * thump

    for i, (keys, secs) in enumerate(((4, 1.0), (6, 1.5), (8, 2.0), (10, 2.5), (12, 3.0), (6, 1.0))):
        x = at_level(room(rng, int(secs * SR)), -60)
        at = int(0.15 * SR)
        for _ in range(keys):
            k = key()
            if at + len(k) >= len(x):
                break
            x[at : at + len(k)] += k * 10 ** (rng.uniform(-22, -12) / 20) / np.max(np.abs(k))
            at += int(rng.uniform(0.08, 0.2) * SR)
        nospeech(f"keys_{keys}_{secs:g}s_{i}", x, "keys", keys=keys)

    # b2. no words, but sound a VAD may take for a voice: the app's own cues
    # (src/renderer/cues.ts) from the speakers, louder bursts, and speech
    # played backwards (talk-like sound with no English words in it).
    def cue(notes, step, ring, volume):
        n = int((step * (len(notes) - 1) + ring + 0.05) * SR)
        x = np.zeros(n)
        for i, f0 in enumerate(notes):
            at = int((0.01 + i * step) * SR)
            m = int(ring * SR)
            t = np.arange(m) / SR
            env = np.minimum(1, t / 0.008) * np.exp(np.log(0.0001 / volume) * t / ring)
            x[at : at + m] += volume * env * np.sin(2 * np.pi * f0 * t)
        return x

    CUES = {
        "start": ([660, 990], 0.085, 0.06, 0.1),
        "stop": ([990, 660], 0.085, 0.06, 0.1),
        "request": ([1318.5, 1046.5], 0.16, 0.6, 0.08),
    }
    for name, args in CUES.items():
        wet = reverb(rng, highpass(lowpass(cue(*args), 3400), 250), rt60=0.4)
        for level in (-35.0, -25.0):
            x = pad(at_level(wet, level), 0.3)
            x = x + at_level(room(rng, len(x)), -55)
            add(f"hard_cue_{name}_{-level:g}dB", x, "hard", "", kind="cue", level_dbfs=level)
    for kind in ("white", "pink", "room"):
        for secs in (0.3, 0.6):
            n = int(secs * SR)
            b = at_level(NOISE[kind](rng, n) * burst_env(n), -10)
            x = at_level(room(rng, n + int(0.8 * SR)), -60)
            at = int(0.25 * SR)
            x[at : at + n] += b
            add(f"hard_burst_{kind}_{secs:g}s_10dB", x, "hard", "", kind="loud_burst", burst_secs=secs)
    for i, line in enumerate(APP_LINES[:4]):
        engine, voice = VOICES[(i * 2 + 1) % len(VOICES)]
        s = speech.speak(engine, voice, line)[::-1]
        for level in (-20.0, -35.0):
            x = pad(at_level(s, level))
            x = x + at_level(room(rng, len(x)), -60)
            add(f"hard_reversed_{slug(line)}_{-level:g}dB", x, "hard", "", kind="reversed", voice=f"{engine}:{voice}", level_dbfs=level)

    # d. echo-like: the app's own voice from the speakers into the mic
    for i, line in enumerate(APP_LINES):
        s = speech.speak("kokoro", "af_heart", line)
        wet = reverb(rng, highpass(lowpass(s, 3400), 250), rt60=rng.uniform(0.3, 0.5))
        for level in ECHO_LEVELS:
            e = at_level(wet, level)
            x = pad(e)
            x = x + at_level(room(rng, len(x)), -55)
            add(
                f"echo_full_{slug(line)}_{-level:g}dB",
                x,
                "echo",
                line,
                part="full",
                level_dbfs=level,
                speech_secs=round(len(s) / SR, 3),
            )
        e = at_level(wet, ECHO_LEVELS[0])
        for f in range(ECHO_FRAGMENTS_PER_LINE):
            secs = rng.uniform(0.25, 0.9)
            n = int(secs * SR)
            start = int(rng.uniform(0, max(1, len(e) - n)))
            frag = e[start : start + n] * np.hanning(n) ** 0.1
            x = pad(frag)
            x = x + at_level(room(rng, len(x)), -55)
            add(
                f"echo_frag_{slug(line)}_{f}",
                x,
                "echo",
                line,
                part="fragment",
                level_dbfs=ECHO_LEVELS[0],
                fragment_secs=round(secs, 3),
            )

    # e. your own recordings, if any
    if REAL.is_dir():
        REAL_16K.mkdir(exist_ok=True)
        for old in REAL_16K.glob("*.wav"):
            old.unlink()
        for src in sorted(p for p in REAL.iterdir() if p.is_file() and not p.name.startswith(".")):
            try:
                x = ffmpeg_load(src)
            except subprocess.CalledProcessError:
                print(f"skipped (ffmpeg could not read it): {src.name}")
                continue
            stem = src.stem
            ref = "" if stem.startswith("_") else " ".join(words_of(re.sub(r"\s*\(.*\)$", "", stem)))
            pcm = np.round(x * 32768).clip(-32768, 32767).astype(np.int16)
            out = REAL_16K / f"{slug(stem) if ref else 'none_' + slug(stem)}.wav"
            sf.write(out, pcm, SR, subtype="PCM_16")
            started, vad_voice = vad.measure(pcm)
            manifest.append(
                {
                    "file": out.relative_to(BENCH).as_posix(),
                    "category": "real" if ref else "real_nospeech",
                    "ref": ref,
                    "secs": round(len(pcm) / SR, 3),
                    "vad_turn": started,
                    "vad_voice_secs": vad_voice,
                    "source": src.name,
                }
            )

    (CLIPS / "manifest.json").write_text(json.dumps(manifest, indent=1) + "\n")
    by_cat = {}
    for m in manifest:
        by_cat[m["category"]] = by_cat.get(m["category"], 0) + 1
    total = sum(m["secs"] for m in manifest)
    print(f"{len(manifest)} clips, {total:.0f} s of audio: {by_cat}")


if __name__ == "__main__":
    main()
