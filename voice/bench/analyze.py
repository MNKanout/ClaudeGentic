"""Compare the bench results and write results/summary.md.

Run with the app's venv (it imports the app's own text filters):

    voice/.venv/bin/python voice/bench/analyze.py

Speech clips (clean, noisy, real): word error rate, with words normalised
the way the app does it (words_of in voice/electron_bridge.py) and "vo
sandbox" counted as one name, so writing it "vosandbox" is not two errors.

No-speech clips (nospeech, hard, real_nospeech): how many clips got any
words and how many words were made up. Then the app's own filters from
voice/electron_bridge.py, in the order _dropped applies them: the rate gate
(3+ words, not an answer, fewer than MIN_SECS_PER_WORD seconds of voice per
word) and then the stock-phrase filter (FILLER with less than MIN_VOICE_SECS
of voice). The voice time is what the app's VAD measures in the clip
(make_clips.py records it), so it is the same number the app would use.

Echo clips (the app's own lines, as a mic hears them from the speakers):
the app drops a turn over its own speech when the words are a run of the
line playing (is_run). A turn that is not such a run gets through, so made-
up or misheard words in an echo are what reach the app.
"""

import json
import re
import statistics
import sys
from pathlib import Path

BENCH = Path(__file__).resolve().parent
RESULTS = BENCH / "results"
sys.path.insert(0, str(BENCH.parent))

from electron_bridge import (  # noqa: E402
    FILLER,
    MIN_RATE_WORDS,
    MIN_SECS_PER_WORD,
    MIN_VOICE_SECS,
    is_answer,
    is_run,
    words_of,
)

MODELS = [
    ("whisper", "Whisper large-v3-turbo (MLX, fp16)"),
    ("parakeet_bf16", "Parakeet TDT 0.6B v3 (bf16)"),
    ("parakeet_fp32", "Parakeet TDT 0.6B v3 (fp32)"),
]
SHORT = {"whisper": "Whisper", "parakeet_bf16": "Parakeet bf16", "parakeet_fp32": "Parakeet fp32"}
KIND_LABEL = {"reversed": "speech played backwards", "cue": "the app's chimes", "loud_burst": "loud bursts"}
SPEECH = ("clean", "noisy", "real")
NOSPEECH = ("nospeech", "hard", "real_nospeech")
NAMES = ["billing", "whirly", "vosandbox"]


def norm(text: str) -> list[str]:
    return " ".join(words_of(text)).replace("vo sandbox", "vosandbox").split()


def any_words(text: str) -> list[str]:
    """Every word in `text`, in any script. words_of (the app's) sees only
    a-z and 0-9, so "Нет" or "sí" has no words for the app's filters, but it
    is still text the model wrote."""
    return re.findall(r"\w+", re.sub(r"['’‘]", "", text.lower()))


def edits(a: list[str], b: list[str]) -> int:
    row = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        prev, row[0] = row[0], i
        for j, y in enumerate(b, 1):
            prev, row[j] = row[j], min(row[j] + 1, row[j - 1] + 1, prev + (x != y))
    return row[-1]


def wer(rows) -> float:
    errs = sum(edits(norm(r["ref"]), norm(r["text"])) for r in rows)
    total = sum(len(norm(r["ref"])) for r in rows)
    return errs / total if total else float("nan")


def app_drops(heard: list[str], voice: float) -> str | None:
    """The app's rate gate and stock-phrase filter (_dropped, after echo)."""
    if len(heard) >= MIN_RATE_WORDS and not is_answer(heard) and voice < len(heard) * MIN_SECS_PER_WORD:
        return "rate"
    if FILLER.fullmatch(" ".join(heard)) and voice < MIN_VOICE_SECS:
        return "filler"
    return None


def pct(xs, q):
    xs = sorted(xs)
    if not xs:
        return float("nan")
    k = (len(xs) - 1) * q
    lo, hi = int(k), min(int(k) + 1, len(xs) - 1)
    return xs[lo] + (xs[hi] - xs[lo]) * (k - lo)


def load():
    manifest = {m["file"]: m for m in json.loads((BENCH / "clips" / "manifest.json").read_text())}
    out = {}
    for key, label in MODELS:
        path = RESULTS / f"{key}.json"
        if not path.exists():
            continue
        report = json.loads(path.read_text())
        rows = [{**manifest[c["file"]], **c} for c in report["clips"] if c["file"] in manifest]
        out[key] = (label, report, rows)
    return out


def analyse(rows):
    by = lambda cats: [r for r in rows if r["category"] in cats]  # noqa: E731
    speech, nospeech, echo = by(SPEECH), by(NOSPEECH), by(("echo",))
    a = {}
    # accuracy
    a["wer_clean"] = wer(by(("clean",)))
    a["wer_noisy"] = wer(by(("noisy",)))
    a["wer_noisy_snr"] = {
        snr: wer([r for r in by(("noisy",)) if r.get("snr_db") == snr]) for snr in (20, 10, 5, 0)
    }
    if by(("real",)):
        a["wer_real"] = wer(by(("real",)))
    plain = [r for r in by(("clean", "noisy")) if not any(n in "".join(norm(r["ref"])) for n in NAMES)]
    a["wer_plain"] = wer(plain)  # speech clips with none of the names in them
    named = [(r, n) for r in speech for n in NAMES if n in "".join(norm(r["ref"]))]
    a["names_right"] = sum(n in "".join(norm(r["text"])) for r, n in named)
    a["names_total"] = len(named)
    a["exact_clean"] = sum(norm(r["ref"]) == norm(r["text"]) for r in by(("clean",)))
    a["n_clean"] = len(by(("clean",)))
    a["speech_dropped_by_filters"] = [
        r for r in speech if any_words(r["text"]) and app_drops(words_of(r["text"]), r["vad_voice_secs"])
    ]
    a["speech_empty"] = [r for r in speech if not any_words(r["text"])]
    # speed
    a["latency"] = {}
    for cat in ("clean", "noisy", "nospeech", "hard", "echo", "real", "real_nospeech"):
        rs = by((cat,))
        if rs:
            t = [r["median_secs"] for r in rs]
            a["latency"][cat] = (statistics.median(t), pct(t, 0.9), sum(t) / sum(r["secs"] for r in rs))
    t_all = [r["median_secs"] for r in rows]
    a["latency_all"] = (statistics.median(t_all), pct(t_all, 0.9), sum(t_all) / sum(r["secs"] for r in rows))
    # the machine can speed up or slow down during a run: first 32 clips vs the rest
    a["drift"] = (statistics.median(t_all[:32]), statistics.median(t_all[32:]))
    # invented words on no speech
    hits = [r for r in nospeech if any_words(r["text"])]
    a["n_nospeech"] = len(nospeech)
    a["nospeech_hits"] = hits
    a["nospeech_words"] = sum(len(any_words(r["text"])) for r in hits)
    a["nospeech_kept"] = [r for r in hits if not app_drops(words_of(r["text"]), r["vad_voice_secs"])]
    a["nospeech_kept_vad"] = [r for r in a["nospeech_kept"] if r["vad_turn"]]
    # echo
    for r in echo:
        line = words_of(r["ref"])
        heard = words_of(r["text"])
        # "vosandbox" for "vo sandbox" is not an extra word
        r["_extra"] = [w for w in any_words(r["text"]) if w not in line and w not in "".join(line)]
        r["_escapes"] = bool(any_words(r["text"])) and not is_answer(heard) and not is_run([line], heard)
    a["n_echo"] = len(echo)
    a["echo_heard"] = sum(bool(any_words(r["text"])) for r in echo)
    a["echo_extra_words"] = sum(len(r["_extra"]) for r in echo)
    a["echo_escapes"] = [r for r in echo if r["_escapes"]]
    a["echo_kept"] = [
        r for r in a["echo_escapes"] if not app_drops(words_of(r["text"]), r["vad_voice_secs"])
    ]
    a["echo_kept_vad"] = [r for r in a["echo_kept"] if r["vad_turn"]]
    a["texts_differ"] = sum(r["texts_differ"] for r in rows)
    # letters outside a-z: the model wrote another language
    a["foreign"] = [r for r in rows if re.search(r"[^\W\d_a-zA-Z]", r["text"])]
    return a


def f(x, digits=2):
    return "–" if x != x else f"{x:.{digits}f}"


def quote(rows, limit=12):
    lines = [f"  - `{Path(r['file']).stem}`: \"{r['text']}\"" for r in rows[:limit]]
    if len(rows) > limit:
        lines.append(f"  - … and {len(rows) - limit} more (see the results JSON)")
    return "\n".join(lines) or "  - none"


def findings(data, stats) -> list[str]:
    """Plain-language comparison of Whisper with each Parakeet row."""
    if "whisper" not in data:
        return ["- (no Whisper results to compare with)"]
    w = stats["whisper"]
    keys = [k for k in data if k != "whisper"]
    out = []
    for k in keys:
        p = stats[k]
        out.append(
            f"- **Speed, {SHORT[k]}**: {w['latency_all'][0] / p['latency_all'][0]:.0f}x faster than "
            f"Whisper, a median {f(p['latency_all'][0])} s per turn against {f(w['latency_all'][0])} s "
            f"({w['drift'][0] / p['drift'][0]:.0f}x against Whisper's fastest stretch, its first "
            f"32 clips at {f(w['drift'][0])} s)."
        )
    if not keys:
        return out
    k = keys[0]
    p, pl = stats[k], SHORT[k]
    kinds = sorted({r.get("kind", r["category"]) for r in w["nospeech_kept_vad"] + p["nospeech_kept_vad"]})
    out += [
        f"- **Accuracy**: on clean speech Whisper got {f(w['wer_clean'] * 100, 1)}% of words wrong, "
        f"{pl} {f(p['wer_clean'] * 100, 1)}%. With noise: {f(w['wer_noisy'] * 100, 1)}% and "
        f"{f(p['wer_noisy'] * 100, 1)}%. Most errors are the app's names (\"Whirly\", \"vo sandbox\"): "
        f"on clips without them it is {f(w['wer_plain'] * 100, 1)}% and {f(p['wer_plain'] * 100, 1)}%. "
        f"Names came out right {w['names_right']}/{w['names_total']} and "
        f"{p['names_right']}/{p['names_total']} times.",
        f"- **Made-up words on audio with no speech**: Whisper wrote something for "
        f"{len(w['nospeech_hits'])} of {w['n_nospeech']} clips ({w['nospeech_words']} words), "
        f"{pl} for {len(p['nospeech_hits'])} ({p['nospeech_words']} words).",
        f"- **After the app's own filters**: {len(w['nospeech_kept'])} of Whisper's made-up turns would "
        f"still get through, {len(p['nospeech_kept'])} of {pl}'s. Counting only clips the app's VAD "
        f"would start a turn for at all: {len(w['nospeech_kept_vad'])} and {len(p['nospeech_kept_vad'])}"
        + (f" (all {', '.join(KIND_LABEL.get(x, x) for x in kinds)})" if kinds else "")
        + f". The stock-phrase filter is tuned to Whisper's \"Thank you.\"; what got through from {pl}: "
        + (", ".join(f"\"{r['text']}\"" for r in p["nospeech_kept"]) or "nothing") + ".",
        f"- **Echo of the app's own voice**: both wrote words for nearly every echo clip "
        f"({w['echo_heard']} and {p['echo_heard']} of {w['n_echo']}). {len(w['echo_escapes'])} of "
        f"Whisper's and {len(p['echo_escapes'])} of {pl}'s would escape the app's echo filter, and "
        f"{len(w['echo_kept_vad'])} and {len(p['echo_kept_vad'])} would pass every filter. "
        f"Neither model fixes echo; the echo filter has to.",
    ]
    for k in data:
        if stats[k]["foreign"]:
            out.append(
                f"- **Language, {SHORT[k]}**: wrote another language for {len(stats[k]['foreign'])} clips: "
                + ", ".join(f"\"{r['text']}\"" for r in stats[k]["foreign"])
                + ". The app's filters only read a-z, so they cannot judge text like that. "
                "Whisper is pinned to English; parakeet-mlx has no language setting for v3."
            )
    if len(keys) > 1:
        a, b = data[keys[0]][2], data[keys[1]][2]
        same = sum(x["text"] == y["text"] for x, y in zip(a, b))
        out.append(
            f"- **bf16 or fp32**: same text on {same} of {len(a)} clips. On this Mac {SHORT[keys[1]]} "
            f"ran at {f(stats[keys[1]]['latency_all'][0])} s against {f(p['latency_all'][0])} s for {pl}."
        )
    return out


def main():
    data = load()
    if not data:
        sys.exit("no results yet: run the bench scripts first")
    stats = {k: analyse(rows) for k, (_, _, rows) in data.items()}
    first = next(iter(data.values()))[2]
    cats = {}
    for r in first:
        cats[r["category"]] = cats.get(r["category"], 0) + 1

    md = ["# Whisper vs Parakeet: trial results", ""]
    md.append(
        f"{len(first)} clips ({', '.join(f'{n} {c}' for c, n in cats.items())}), each run "
        f"{next(iter(data.values()))[1]['runs_per_clip']} times; latency is the median run. "
        "**All voices are synthetic** (Kokoro and macOS `say`) and the noise is generated: "
        "this is not the user's own voice or microphone. See the caveats below."
    )
    md += ["", "## Headline", ""]
    md.append(
        "| Model | WER clean | WER noisy | Names right | Latency median / p90 (s) | Real-time factor "
        "| No-speech clips with words | Words made up | Made-up turns past the app's filters "
        "| Echo turns that escape the echo filter |"
    )
    md.append("|---|---|---|---|---|---|---|---|---|---|")
    for k, (label, report, _) in data.items():
        a = stats[k]
        lat = a["latency_all"]
        md.append(
            f"| {label} | {f(a['wer_clean'] * 100, 1)}% | {f(a['wer_noisy'] * 100, 1)}% "
            f"| {a['names_right']}/{a['names_total']} | {f(lat[0])} / {f(lat[1])} | {f(lat[2], 3)} "
            f"| {len(a['nospeech_hits'])}/{a['n_nospeech']} | {a['nospeech_words']} "
            f"| {len(a['nospeech_kept'])} ({len(a['nospeech_kept_vad'])} with a VAD turn) "
            f"| {len(a['echo_escapes'])}/{a['n_echo']} ({len(a['echo_kept_vad'])} past all filters) |"
        )
    md += [
        "",
        "- **WER**: word error rate, lower is better. Words lower-cased and stripped of "
        "punctuation like the app does; \"vo sandbox\" and \"vosandbox\" count as the same.",
        "- **Names right**: how often \"billing\", \"Whirly\" and \"vo sandbox\" came out "
        "right in the speech clips.",
        "- **Real-time factor**: seconds of compute per second of audio (lower is faster).",
        "- **Made-up turns past the app's filters**: no-speech clips whose words the app's "
        "rate gate and stock-phrase filter would *not* drop, using the voice time the app's VAD "
        "measures in that clip. \"With a VAD turn\" counts only clips where the app's VAD "
        "would have started a turn at all, so they would really have reached the model.",
        "- **Echo**: clips of the app's own lines as heard from the speakers. The app drops an "
        "echo only when the words are a run of the line playing; anything else escapes.",
    ]

    md += ["", "## Findings", ""]
    md += findings(data, stats)

    md += ["", "## Accuracy by noise level (WER)", ""]
    md.append("| Model | 20 dB | 10 dB | 5 dB | 0 dB | Clean clips exactly right |")
    md.append("|---|---|---|---|---|---|")
    for k, (label, _, _) in data.items():
        a = stats[k]
        s = a["wer_noisy_snr"]
        md.append(
            f"| {label} | " + " | ".join(f"{f(s[x] * 100, 1)}%" for x in (20, 10, 5, 0))
            + f" | {a['exact_clean']}/{a['n_clean']} |"
        )

    md += ["", "## Speed by category (seconds)", ""]
    md.append("| Model | Category | Median | p90 | Real-time factor |")
    md.append("|---|---|---|---|---|")
    for k, (label, _, _) in data.items():
        for cat, (med, p90, rtf) in stats[k]["latency"].items():
            md.append(f"| {label} | {cat} | {f(med, 3)} | {f(p90, 3)} | {f(rtf, 3)} |")
    md.append("")
    for k, (label, report, _) in data.items():
        d = stats[k]["drift"]
        md.append(
            f"- {label}: load + first run {report['warmup_secs']} s, peak GPU memory "
            f"{report.get('peak_memory_mb', '?')} MB, app running at start/end: "
            f"{report['app_running_at_start']}/{report.get('app_running_at_end')}, "
            f"clips whose 5 runs gave different text: {stats[k]['texts_differ']}, "
            f"median latency first 32 clips / the rest: {f(d[0], 3)} / {f(d[1], 3)} s."
        )

    md += ["", "## What each model wrote for audio with no words in it", ""]
    for k, (label, _, _) in data.items():
        a = stats[k]
        md.append(f"**{label}**: {len(a['nospeech_hits'])} of {a['n_nospeech']} clips got words.")
        md.append(quote(a["nospeech_hits"]))
        md.append(f"  - Past the app's filters: {len(a['nospeech_kept'])}"
                  + (": " + ", ".join(f"\"{r['text']}\"" for r in a["nospeech_kept"]) if a["nospeech_kept"] else ""))
        md.append("")

    md += ["## Echo clips", ""]
    md.append("| Model | Clips with words | Words not in the app's line | Escape the echo filter | Past all filters, with a VAD turn |")
    md.append("|---|---|---|---|---|")
    for k, (label, _, _) in data.items():
        a = stats[k]
        md.append(
            f"| {label} | {a['echo_heard']}/{a['n_echo']} | {a['echo_extra_words']} "
            f"| {len(a['echo_escapes'])} | {len(a['echo_kept_vad'])} |"
        )
    md.append("")
    for k, (label, _, _) in data.items():
        a = stats[k]
        md.append(f"**{label}**, echo turns that escape the echo filter:")
        md.append(quote(a["echo_escapes"]))
        md.append("")

    md += ["## Real speech the app's filters would drop", ""]
    for k, (label, _, _) in data.items():
        a = stats[k]
        md.append(
            f"- {label}: {len(a['speech_dropped_by_filters'])} dropped, "
            f"{len(a['speech_empty'])} came out empty."
            + ("" if not a["speech_dropped_by_filters"] else " Dropped: "
               + ", ".join(f"\"{r['text']}\"" for r in a["speech_dropped_by_filters"]))
        )

    md += [
        "",
        "## Caveats",
        "",
        "- Synthetic voices only (4 Kokoro voices, 4 macOS `say` voices) and generated noise. "
        "Real voices, accents, a real room and the real microphone can change every number "
        "here. `clips/real/` is the place to fix that (see README.md).",
        "- The \"hard\" no-speech set (the app's chimes, loud bursts, speech played backwards) "
        "and the echo set are imitations of what the mic hears, built from filters and noise.",
        "- One machine, one run. The latency is the model call only, not the VAD wait. Speed "
        "can drift during a run (heat, macOS background work): the speed section shows each "
        "model's first 32 clips against the rest.",
        "- The VAD voice times and \"with a VAD turn\" come from running the app's Silero VAD "
        "(the app's settings) on each clip on its own, not from the live app.",
        "- **Blind spot:** none of the generated bursts, clicks, key presses or chimes made the "
        "app's VAD start a turn; only speech played backwards did. So the case the app's logs "
        "describe (a cough, keys or a chair the VAD lets through, then made-up words) is only "
        "covered indirectly here. Real recordings in `clips/real/` are needed for it.",
        "- Whisper always works on a 30 s window, so its latency barely depends on clip "
        "length; Parakeet's grows with the clip.",
        "",
        "## Reproduce",
        "",
        "See `voice/bench/README.md`. In short, outside any sandbox:",
        "",
        "```bash",
        "voice/.venv/bin/python voice/bench/make_clips.py",
        "voice/.venv/bin/python voice/bench/bench_whisper.py",
        "voice/bench/.venv/bin/python voice/bench/bench_parakeet.py bf16",
        "voice/bench/.venv/bin/python voice/bench/bench_parakeet.py fp32",
        "voice/.venv/bin/python voice/bench/analyze.py",
        "```",
        "",
    ]
    (RESULTS / "summary.md").write_text("\n".join(md))
    print("\n".join(md))


if __name__ == "__main__":
    main()
