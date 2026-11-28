# Whisper vs Parakeet on a Mac: a first look for a local voice app

_Draft for review. All numbers come from one run on one Mac with synthetic
voices; see "What this does not show" before quoting them._

ClaudeGentic is a voice app that runs its speech models on your Mac. Its
speech-to-text today is OpenAI's Whisper large-v3-turbo, through MLX. It
works well, but it has one habit that hurts a voice app: given a burst of
noise, a click or the app's own voice coming back through the speakers,
Whisper sometimes writes words nobody said. We call these hiccups.

NVIDIA's Parakeet TDT 0.6B v3 is built differently. Whisper reads the audio
and then writes text freely, a bit like a language model. Parakeet is a
transducer: it walks through the audio frame by frame and only emits a word
when the sound supports it. So in theory it should make up less. It is also
said to be fast on Apple Silicon. We tested both.

## How we tested

- 192 short clips, about 1 to 4 seconds each, the size of one spoken turn.
- Speech: 22 real commands and replies from the app ("start an agent in
  billing", "stop billing", "yes", "no"), spoken by 8 synthetic voices
  (Kokoro and macOS `say`), clean and with noise at 20, 10, 5 and 0 dB.
- No speech: silence, room tone, white and pink noise, short bursts, clicks,
  key presses, the app's own chimes, and speech played backwards (it sounds
  like talking but has no words).
- Echo: the app's own lines as a microphone would hear them from the
  speakers: quieter, muffled, with reverb.
- Whisper ran exactly as the app runs it, filters included. Parakeet ran
  with parakeet-mlx, in bfloat16 (its default) and float32.
- Each clip ran 5 times; we report the median. Mac with an Apple M4 and
  16 GB.

## Results

|                                          | Whisper large-v3-turbo | Parakeet (bf16) | Parakeet (fp32) |
| ---------------------------------------- | ---------------------- | --------------- | --------------- |
| Time per turn (median)                   | 1.27 s                 | 0.11 s          | 0.06 s          |
| Word error rate, clean speech            | 4.8%                   | 7.4%            | 7.4%            |
| Word error rate, noisy speech            | 13.7%                  | 13.7%           | 13.7%           |
| Word error rate, clips without app names | 0.8%                   | 1.7%            | 1.7%            |
| No-speech clips that got words           | 57 of 58               | 11 of 58        | 11 of 58        |
| Words made up on those clips             | 120                    | 36              | 36              |
| Peak GPU memory                          | 2.0 GB                 | 1.8 GB          | 2.5 GB          |

**Speed.** Parakeet was 11 times faster in bf16 and 20 times faster in
fp32. Whisper also slowed down during its run, from 0.93 s per turn at the
start to about 1.3 s; even against its best stretch, Parakeet fp32 was 17
times faster. To our surprise fp32 beat bf16 on this M4, with the same text
on 189 of 192 clips.

**Accuracy.** Whisper was a little better on clean speech. Almost all
errors, for both, were the app's own names: "Whirly" came out as "Worley",
"vo sandbox" as "Vaux Sandbox" or "Vow Sandbox". Without the names, both got
over 98% of words right.

**Made-up words.** This is the big difference. Whisper wrote "Thank you."
for one second of pure digital silence, for room tone and for typing, and
"BANG!" or "BOOM!" for noise bursts. Parakeet left 47 of the 58 no-speech
clips empty. On noise and chimes it wrote at most one word ("Yeah.",
"Okay.", "Oh"). On speech played backwards it made up nonsense for 6 of 8
clips ("Scott May soov me right now."), where Whisper did for all 8.

**What would reach the app.** Most of these clips never get to the speech
model in the app: its voice detector does not start a turn for silence,
noise, clicks or chimes. Only the backwards speech did, and there Whisper
sent made-up words on 8 of 8 clips, Parakeet on 6 of 8. The app's word
filters (one for stock phrases like "Thank you.", one for sentences too
long for the sound behind them) do not catch those. Counting every
no-speech clip, the word filters alone would let 22 of Whisper's made-up
turns through and 11 of Parakeet's: Parakeet's "Yeah." and "Okay." are not
on a list written for Whisper.

**Language.** Whisper is pinned to English. Parakeet v3 picks the
language itself, and on two backwards clips it wrote Cyrillic. The app's
filters only read a to z, so they cannot judge text like that.

**Echo.** Neither model helps here. Both transcribed the app's own voice
from the speakers on every echo clip, and in both cases 4 of 28 would get
past every filter the app has. That is a job for the echo filter, not the
speech model.

## What this does not show

- Every voice here is synthetic, and all the noise is generated. It is
  not a real person's voice, accent, room or microphone. Real audio can
  change every number above.
- One machine, one run. Whisper's speed changed during its run, perhaps
  from heat or background work on the Mac.
- The no-speech and echo sets are imitations of real noise and real echo,
  built with filters. None of our generated bursts, clicks or key presses
  got past the app's voice detector, so the real hiccup case (a cough or a
  chair the detector lets through) is only covered indirectly.

## Next

The next step is the same test on recordings from a real microphone,
including a few with the Mac's speakers playing at the same time. If the
picture holds, Parakeet looks like the better fit for a voice app: much
faster, and far quieter when nobody is talking. The app's filters would
need an update for its stock words and for text that isn't English, and
both models need help with unusual names.

The test harness lives in the project repository under `voice/bench`.
