_Draft for review. Not posted._

Our local voice app had "hiccups": Whisper writing words nobody said, for a
noise burst, a click, or plain silence.

So we tested Whisper large-v3-turbo against NVIDIA Parakeet TDT 0.6B v3,
both running locally on an M4 Mac, on 192 short clips:

⚡ Speed: 0.9 to 1.3 s per turn for Whisper, 0.06 s for Parakeet (fp32).
Roughly 15 to 20 times faster.
🎯 Accuracy: Whisper slightly better on clean speech (4.8% vs 7.4% word
error rate). Most errors for both were our app's own names.
🤫 Silence and noise: Whisper wrote words for 57 of 58 clips with no speech
("Thank you." for pure silence, "BANG!" for a burst). Parakeet: 11 of 58.
🔁 Echo of the app's own voice: no difference. That needs its own fix.

The catch: every voice in this test is synthetic, and Parakeet sometimes
answers in another language. Next step is the same test on a real
microphone.

Early sign: a transducer model like Parakeet suits a voice app better than
a free-writing one like Whisper.

#SpeechRecognition #AppleSilicon #VoiceAI #OnDeviceAI
