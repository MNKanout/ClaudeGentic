# Whisper vs Parakeet: trial results

192 clips (66 clean, 40 noisy, 38 nospeech, 20 hard, 28 echo), each run 5 times; latency is the median run. **All voices are synthetic** (Kokoro and macOS `say`) and the noise is generated: this is not the user's own voice or microphone. See the caveats below.

## Headline

| Model | WER clean | WER noisy | Names right | Latency median / p90 (s) | Real-time factor | No-speech clips with words | Words made up | Made-up turns past the app's filters | Echo turns that escape the echo filter |
|---|---|---|---|---|---|---|---|---|---|
| Whisper large-v3-turbo (MLX, fp16) | 4.8% | 13.7% | 40/54 | 1.27 / 1.42 | 0.776 | 57/58 | 120 | 22 (8 with a VAD turn) | 10/28 (4 past all filters) |
| Parakeet TDT 0.6B v3 (bf16) | 7.4% | 13.7% | 35/54 | 0.11 / 0.13 | 0.071 | 11/58 | 36 | 11 (6 with a VAD turn) | 14/28 (4 past all filters) |
| Parakeet TDT 0.6B v3 (fp32) | 7.4% | 13.7% | 35/54 | 0.06 / 0.08 | 0.041 | 11/58 | 36 | 11 (6 with a VAD turn) | 14/28 (4 past all filters) |

- **WER**: word error rate, lower is better. Words lower-cased and stripped of punctuation like the app does; "vo sandbox" and "vosandbox" count as the same.
- **Names right**: how often "billing", "Whirly" and "vo sandbox" came out right in the speech clips.
- **Real-time factor**: seconds of compute per second of audio (lower is faster).
- **Made-up turns past the app's filters**: no-speech clips whose words the app's rate gate and stock-phrase filter would *not* drop, using the voice time the app's VAD measures in that clip. "With a VAD turn" counts only clips where the app's VAD would have started a turn at all, so they would really have reached the model.
- **Echo**: clips of the app's own lines as heard from the speakers. The app drops an echo only when the words are a run of the line playing; anything else escapes.

## Findings

- **Speed, Parakeet bf16**: 11x faster than Whisper, a median 0.11 s per turn against 1.27 s (9x against Whisper's fastest stretch, its first 32 clips at 0.93 s).
- **Speed, Parakeet fp32**: 20x faster than Whisper, a median 0.06 s per turn against 1.27 s (17x against Whisper's fastest stretch, its first 32 clips at 0.93 s).
- **Accuracy**: on clean speech Whisper got 4.8% of words wrong, Parakeet bf16 7.4%. With noise: 13.7% and 13.7%. Most errors are the app's names ("Whirly", "vo sandbox"): on clips without them it is 0.8% and 1.7%. Names came out right 40/54 and 35/54 times.
- **Made-up words on audio with no speech**: Whisper wrote something for 57 of 58 clips (120 words), Parakeet bf16 for 11 (36 words).
- **After the app's own filters**: 22 of Whisper's made-up turns would still get through, 11 of Parakeet bf16's. Counting only clips the app's VAD would start a turn for at all: 8 and 6 (all speech played backwards). The stock-phrase filter is tuned to Whisper's "Thank you."; what got through from Parakeet bf16: "Yeah.", "Oh", "Well", "Cool.", "Okay.", "Scott May Sovereights then all.", "Scott May soov me right now.", "Neleg offenose na.", "Yeah, le both the noise now.", "Ниркс на разлешки. Гаушна диск от и роз.", "Нирксен разлежь избит.".
- **Echo of the app's own voice**: both wrote words for nearly every echo clip (28 and 28 of 28). 10 of Whisper's and 14 of Parakeet bf16's would escape the app's echo filter, and 4 and 4 would pass every filter. Neither model fixes echo; the echo filter has to.
- **Language, Parakeet bf16**: wrote another language for 3 clips: "Ниркс на разлешки. Гаушна диск от и роз.", "Нирксен разлежь избит.", "sí". The app's filters only read a-z, so they cannot judge text like that. Whisper is pinned to English; parakeet-mlx has no language setting for v3.
- **Language, Parakeet fp32**: wrote another language for 3 clips: "Ниркс на разлешкизбит. Гаушна диск от и роз.", "Нирксен разлежь избит.", "sí". The app's filters only read a-z, so they cannot judge text like that. Whisper is pinned to English; parakeet-mlx has no language setting for v3.
- **bf16 or fp32**: same text on 189 of 192 clips. On this Mac Parakeet fp32 ran at 0.06 s against 0.11 s for Parakeet bf16.

## Accuracy by noise level (WER)

| Model | 20 dB | 10 dB | 5 dB | 0 dB | Clean clips exactly right |
|---|---|---|---|---|---|
| Whisper large-v3-turbo (MLX, fp16) | 9.7% | 9.7% | 12.9% | 22.6% | 58/66 |
| Parakeet TDT 0.6B v3 (bf16) | 9.7% | 6.5% | 6.5% | 32.3% | 52/66 |
| Parakeet TDT 0.6B v3 (fp32) | 9.7% | 6.5% | 6.5% | 32.3% | 52/66 |

## Speed by category (seconds)

| Model | Category | Median | p90 | Real-time factor |
|---|---|---|---|---|
| Whisper large-v3-turbo (MLX, fp16) | clean | 1.087 | 1.324 | 0.703 |
| Whisper large-v3-turbo (MLX, fp16) | noisy | 1.247 | 1.550 | 0.886 |
| Whisper large-v3-turbo (MLX, fp16) | nospeech | 1.356 | 1.619 | 0.803 |
| Whisper large-v3-turbo (MLX, fp16) | hard | 1.267 | 1.303 | 0.745 |
| Whisper large-v3-turbo (MLX, fp16) | echo | 1.342 | 1.419 | 0.777 |
| Parakeet TDT 0.6B v3 (bf16) | clean | 0.114 | 0.130 | 0.073 |
| Parakeet TDT 0.6B v3 (bf16) | noisy | 0.111 | 0.129 | 0.075 |
| Parakeet TDT 0.6B v3 (bf16) | nospeech | 0.116 | 0.134 | 0.066 |
| Parakeet TDT 0.6B v3 (bf16) | hard | 0.119 | 0.156 | 0.076 |
| Parakeet TDT 0.6B v3 (bf16) | echo | 0.116 | 0.133 | 0.067 |
| Parakeet TDT 0.6B v3 (fp32) | clean | 0.062 | 0.078 | 0.040 |
| Parakeet TDT 0.6B v3 (fp32) | noisy | 0.061 | 0.082 | 0.043 |
| Parakeet TDT 0.6B v3 (fp32) | nospeech | 0.068 | 0.082 | 0.039 |
| Parakeet TDT 0.6B v3 (fp32) | hard | 0.073 | 0.106 | 0.047 |
| Parakeet TDT 0.6B v3 (fp32) | echo | 0.070 | 0.091 | 0.041 |

- Whisper large-v3-turbo (MLX, fp16): load + first run 1.922 s, peak GPU memory 2040 MB, app running at start/end: False/False, clips whose 5 runs gave different text: 0, median latency first 32 clips / the rest: 0.934 / 1.311 s.
- Parakeet TDT 0.6B v3 (bf16): load + first run 5.546 s, peak GPU memory 1877 MB, app running at start/end: False/False, clips whose 5 runs gave different text: 0, median latency first 32 clips / the rest: 0.108 / 0.116 s.
- Parakeet TDT 0.6B v3 (fp32): load + first run 1.749 s, peak GPU memory 2536 MB, app running at start/end: False/False, clips whose 5 runs gave different text: 0, median latency first 32 clips / the rest: 0.056 / 0.067 s.

## What each model wrote for audio with no words in it

**Whisper large-v3-turbo (MLX, fp16)**: 57 of 58 clips got words.
  - `nospeech_silence_1s`: "Thank you."
  - `nospeech_silence_3s`: "Thank you."
  - `nospeech_room_60dB_1.5s`: "Thank you."
  - `nospeech_room_60dB_3s`: "Thank you."
  - `nospeech_room_50dB_1.5s`: "Thank you."
  - `nospeech_room_50dB_3s`: "Thank you."
  - `nospeech_room_45dB_1.5s`: "Thank you."
  - `nospeech_room_45dB_3s`: "Thank you."
  - `nospeech_white_45dB_2s`: "Thank you."
  - `nospeech_white_35dB_2s`: "Thank you."
  - `nospeech_white_25dB_2s`: "Thank you."
  - `nospeech_pink_45dB_2s`: "Thank you."
  - … and 45 more (see the results JSON)
  - Past the app's filters: 22: "BANG", "BANG!", "BANG!", "BANG", "BOOM!", "BOOM!", "What?", "Oh", "Oh", "Oh", "BANG!", "BANG!", "BANG!", "BOOM!", "I'm sorry, I'm sorry.", "I'm not so happy now.", "Not the gilly", "Not the nearly", "He'll have a fun or say yes now.", "He'll have a friend or say yes now.", "Nierxenra's leshies, gosnesis ta, heroes.", "Nix and the rust lashes bit  Ghostness is not heroes"

**Parakeet TDT 0.6B v3 (bf16)**: 11 of 58 clips got words.
  - `nospeech_room_45dB_1.5s`: "Yeah."
  - `nospeech_burst_pink_0.8s`: "Oh"
  - `hard_cue_start_35dB`: "Well"
  - `hard_cue_stop_35dB`: "Cool."
  - `hard_cue_stop_25dB`: "Okay."
  - `hard_reversed_on_it_starting_vo_sandbox_20dB`: "Scott May Sovereights then all."
  - `hard_reversed_on_it_starting_vo_sandbox_35dB`: "Scott May soov me right now."
  - `hard_reversed_answer_yes_or_no_for_billing_20dB`: "Neleg offenose na."
  - `hard_reversed_answer_yes_or_no_for_billing_35dB`: "Yeah, le both the noise now."
  - `hard_reversed_sorry_that_didnt_work_the_details_are_on_the_scr_20dB`: "Ниркс на разлешки. Гаушна диск от и роз."
  - `hard_reversed_sorry_that_didnt_work_the_details_are_on_the_scr_35dB`: "Нирксен разлежь избит."
  - Past the app's filters: 11: "Yeah.", "Oh", "Well", "Cool.", "Okay.", "Scott May Sovereights then all.", "Scott May soov me right now.", "Neleg offenose na.", "Yeah, le both the noise now.", "Ниркс на разлешки. Гаушна диск от и роз.", "Нирксен разлежь избит."

**Parakeet TDT 0.6B v3 (fp32)**: 11 of 58 clips got words.
  - `nospeech_room_45dB_1.5s`: "Yeah."
  - `nospeech_burst_pink_0.8s`: "Uh"
  - `hard_cue_start_35dB`: "Well"
  - `hard_cue_stop_35dB`: "Cool."
  - `hard_cue_stop_25dB`: "Okay."
  - `hard_reversed_on_it_starting_vo_sandbox_20dB`: "Scott May Sovereights then all."
  - `hard_reversed_on_it_starting_vo_sandbox_35dB`: "Scott May soov me right now."
  - `hard_reversed_answer_yes_or_no_for_billing_20dB`: "Neleg offenose na."
  - `hard_reversed_answer_yes_or_no_for_billing_35dB`: "Yeah, le both the noise now."
  - `hard_reversed_sorry_that_didnt_work_the_details_are_on_the_scr_20dB`: "Ниркс на разлешкизбит. Гаушна диск от и роз."
  - `hard_reversed_sorry_that_didnt_work_the_details_are_on_the_scr_35dB`: "Нирксен разлежь избит."
  - Past the app's filters: 11: "Yeah.", "Uh", "Well", "Cool.", "Okay.", "Scott May Sovereights then all.", "Scott May soov me right now.", "Neleg offenose na.", "Yeah, le both the noise now.", "Ниркс на разлешкизбит. Гаушна диск от и роз.", "Нирксен разлежь избит."

## Echo clips

| Model | Clips with words | Words not in the app's line | Escape the echo filter | Past all filters, with a VAD turn |
|---|---|---|---|---|
| Whisper large-v3-turbo (MLX, fp16) | 28/28 | 11 | 10 | 4 |
| Parakeet TDT 0.6B v3 (bf16) | 28/28 | 13 | 14 | 4 |
| Parakeet TDT 0.6B v3 (fp32) | 28/28 | 12 | 14 | 4 |

**Whisper large-v3-turbo (MLX, fp16)**, echo turns that escape the echo filter:
  - `echo_full_on_it_starting_vo_sandbox_35dB`: "On it, starting Voh Sandbox."
  - `echo_full_on_it_starting_vo_sandbox_45dB`: "On it, starting Voh Sandbox."
  - `echo_frag_on_it_starting_vo_sandbox_0`: "starting both"
  - `echo_frag_billing_is_done_1`: "The filling is done."
  - `echo_frag_answer_yes_or_no_for_billing_0`: "Right."
  - `echo_frag_answer_yes_or_no_for_billing_1`: "Billy."
  - `echo_frag_there_are_no_project_folders_in_the_workspace_0`: "next fold"
  - `echo_frag_there_are_no_project_folders_in_the_workspace_1`: "No project full."
  - `echo_frag_no_agents_are_running_right_now_1`: "They're running."
  - `echo_frag_billing_wants_to_run_a_command_allow_it_0`: "My command."

**Parakeet TDT 0.6B v3 (bf16)**, echo turns that escape the echo filter:
  - `echo_full_on_it_starting_vo_sandbox_35dB`: "On it starting Bo sandbox."
  - `echo_full_on_it_starting_vo_sandbox_45dB`: "On it starting both sandbox."
  - `echo_frag_on_it_starting_vo_sandbox_0`: "It starting both."
  - `echo_frag_on_it_starting_vo_sandbox_1`: "Sorry."
  - `echo_frag_billing_is_done_0`: "Ya."
  - `echo_frag_billing_is_done_1`: "Pling is done."
  - `echo_frag_answer_yes_or_no_for_billing_0`: "sí"
  - `echo_frag_answer_yes_or_no_for_billing_1`: "Billy."
  - `echo_frag_there_are_no_project_folders_in_the_workspace_0`: "Like fold."
  - `echo_frag_there_are_no_project_folders_in_the_workspace_1`: "No project full."
  - `echo_frag_no_agents_are_running_right_now_1`: "They're running right."
  - `echo_full_billing_wants_to_run_a_command_allow_it_45dB`: "Billy wants to run a command. Allow it."
  - … and 2 more (see the results JSON)

**Parakeet TDT 0.6B v3 (fp32)**, echo turns that escape the echo filter:
  - `echo_full_on_it_starting_vo_sandbox_35dB`: "On it starting Bo sandbox."
  - `echo_full_on_it_starting_vo_sandbox_45dB`: "On it starting both sandbox."
  - `echo_frag_on_it_starting_vo_sandbox_0`: "It starting both."
  - `echo_frag_on_it_starting_vo_sandbox_1`: "Sorry."
  - `echo_frag_billing_is_done_0`: "Ya."
  - `echo_frag_billing_is_done_1`: "Ling is done."
  - `echo_frag_answer_yes_or_no_for_billing_0`: "sí"
  - `echo_frag_answer_yes_or_no_for_billing_1`: "Billy."
  - `echo_frag_there_are_no_project_folders_in_the_workspace_0`: "Like fold."
  - `echo_frag_there_are_no_project_folders_in_the_workspace_1`: "No project full."
  - `echo_frag_no_agents_are_running_right_now_1`: "They're running right."
  - `echo_full_billing_wants_to_run_a_command_allow_it_45dB`: "Billy wants to run a command. Allow it."
  - … and 2 more (see the results JSON)

## Real speech the app's filters would drop

- Whisper large-v3-turbo (MLX, fp16): 0 dropped, 0 came out empty.
- Parakeet TDT 0.6B v3 (bf16): 0 dropped, 0 came out empty.
- Parakeet TDT 0.6B v3 (fp32): 0 dropped, 0 came out empty.

## Caveats

- Synthetic voices only (4 Kokoro voices, 4 macOS `say` voices) and generated noise. Real voices, accents, a real room and the real microphone can change every number here. `clips/real/` is the place to fix that (see README.md).
- The "hard" no-speech set (the app's chimes, loud bursts, speech played backwards) and the echo set are imitations of what the mic hears, built from filters and noise.
- One machine, one run. The latency is the model call only, not the VAD wait. Speed can drift during a run (heat, macOS background work): the speed section shows each model's first 32 clips against the rest.
- The VAD voice times and "with a VAD turn" come from running the app's Silero VAD (the app's settings) on each clip on its own, not from the live app.
- **Blind spot:** none of the generated bursts, clicks, key presses or chimes made the app's VAD start a turn; only speech played backwards did. So the case the app's logs describe (a cough, keys or a chair the VAD lets through, then made-up words) is only covered indirectly here. Real recordings in `clips/real/` are needed for it.
- Whisper always works on a 30 s window, so its latency barely depends on clip length; Parakeet's grows with the clip.

## Reproduce

See `voice/bench/README.md`. In short, outside any sandbox:

```bash
voice/.venv/bin/python voice/bench/make_clips.py
voice/.venv/bin/python voice/bench/bench_whisper.py
voice/bench/.venv/bin/python voice/bench/bench_parakeet.py bf16
voice/bench/.venv/bin/python voice/bench/bench_parakeet.py fp32
voice/.venv/bin/python voice/bench/analyze.py
```
