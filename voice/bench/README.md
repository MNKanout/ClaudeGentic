# Speech-to-text trial: Whisper vs Parakeet

A side-by-side test of two local speech-to-text models for the voice app:

- **Whisper large-v3-turbo** (MLX), what the app uses today.
- **NVIDIA Parakeet TDT 0.6B v3** (parakeet-mlx), in bf16 and fp32.

Why: Whisper sometimes writes whole sentences for a noise burst or for the
app's own voice coming back through the mic (the "hiccups"). Parakeet is a
transducer: it emits text only as it steps through the audio, so it should
make up less. This trial measures speed, accuracy, and words made up on
audio with no speech in it.

Results: [`results/summary.md`](results/summary.md).

> **Caveat:** every voice here is synthetic (Kokoro and macOS `say`) and all
> noise is generated. It is **not** your own voice, accent, room or
> microphone. Treat the numbers as a first look, and rerun with your own
> recordings (below) before deciding anything.

## What is in here

| File                | What it does                                                                                                                         |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `make_clips.py`     | Makes the test clips (16 kHz mono WAV) and `clips/manifest.json`. Also records, per clip, the voice time the app's own VAD measures. |
| `bench_whisper.py`  | Runs Whisper exactly as the app does (pipecat's `WhisperSTTServiceMLX` settings and segment filter).                                 |
| `bench_parakeet.py` | Runs Parakeet, `bf16` or `fp32`.                                                                                                     |
| `common.py`         | Shared timing loop: load and warm up once, then each clip 5 times; the median is the latency.                                        |
| `analyze.py`        | Word error rate, latency, made-up words, and the app's own filters; writes `results/summary.md`.                                     |
| `drafts/`           | Draft blog and LinkedIn posts about the trial, for review. Not posted.                                                               |

Clip categories: **clean** speech (app commands and turns, 8 voices),
**noisy** speech (pink, white or room noise at 20, 10, 5 and 0 dB SNR),
**nospeech** (silence, room tone, white and pink noise, short bursts,
clicks, key presses), **hard** (no words either, but things a VAD may let
through: the app's own chimes, loud bursts, speech played backwards) and
**echo** (the app's own lines low-passed, quieter, with reverb and room
noise, whole and as short fragments).

## How to run it

Run everything **outside any sandbox**: MLX needs the Metal GPU, and `say`
and `uv` need normal macOS access. From the repo root:

```bash
# 1. Bench venv for Parakeet (once). The app's own venv stays untouched.
cd voice/bench && uv venv --python 3.12 && uv pip install parakeet-mlx==0.7.0 mlx==0.32.4 soundfile && cd ../..
```

```bash
# 2. The Parakeet model (about 2.5 GB, into ~/.cache/huggingface)
HF_HUB_DISABLE_TELEMETRY=1 voice/bench/.venv/bin/python -c "from huggingface_hub import snapshot_download; snapshot_download('mlx-community/parakeet-tdt-0.6b-v3', revision='ed2b7e8c15f9aaa0b5772e2efb986255eaef7e15', allow_patterns=['config.json','model.safetensors','tokenizer.*','vocab.txt'])"
```

```bash
# 3. Clips (the app's venv: Kokoro, Silero VAD and the app's own code)
voice/.venv/bin/python voice/bench/make_clips.py
```

```bash
# 4. One model per process, one after another
voice/.venv/bin/python voice/bench/bench_whisper.py
voice/bench/.venv/bin/python voice/bench/bench_parakeet.py bf16
voice/bench/.venv/bin/python voice/bench/bench_parakeet.py fp32
```

```bash
# 5. Compare
voice/.venv/bin/python voice/bench/analyze.py
```

Quit the app first if you can: it keeps its own Whisper on the same GPU.
Each results file records whether the app was running.

### Your own voice

Drop recordings in `voice/bench/clips/real/`: any format ffmpeg reads (an
iPhone voice memo is fine), one sentence each, **file name = what you
said** (e.g. `start an agent in billing.m4a`). A name starting with `_`
means no speech in it (e.g. `_typing.m4a`). Then rerun steps 3 to 5.
`clips/real/` and its converted copies are gitignored, so your voice is
never pushed, but `manifest.json` and the results files list their file
names and transcripts: check before committing those.

## Pinned versions

| What                 | Version                                                                                                      |
| -------------------- | ------------------------------------------------------------------------------------------------------------ |
| Whisper model        | `mlx-community/whisper-large-v3-turbo` @ `a4aaeec0636e6fef84abdcbe3544cb2bf7e9f6fb` (from `voice/models.py`) |
| Parakeet model       | `mlx-community/parakeet-tdt-0.6b-v3` @ `ed2b7e8c15f9aaa0b5772e2efb986255eaef7e15`                            |
| Kokoro (clip voices) | `fastrtc/kokoro-onnx` @ `8d07950c9b6c87ce6809e9bba7bd494336217c2a` (from `voice/models.py`)                  |
| App venv             | pipecat-ai 1.16.0, mlx 0.32.4, mlx-whisper 0.4.3, kokoro-onnx 0.6.1                                          |
| Bench venv           | parakeet-mlx 0.7.0, mlx 0.32.4 (same as the app), soundfile 0.14.0                                           |
| Tools                | Python 3.12, uv 0.8.22, ffmpeg 8.1.2, macOS 27.0                                                             |

The clips are seeded (`20261127`), so `make_clips.py` makes the same audio
every time on the same machine.
