// The pure analysis behind scripts/barge-in-test.mjs, kept apart so it can be
// unit tested. A trace is what the window records in test mode
// (window.voiceTrace): samples of [time ms, mic level, app speech level] every
// 10 ms, and [time ms, name] events.

export const MIC_LEVEL = 0.01;
export const VOICED_LEVEL = 0.05;
export const BOT_LEVEL = 0.005;

// Runs of speech in a [time, level] series, merging gaps shorter than mergeMs.
export function speechRuns(series, level, mergeMs) {
  const runs = [];
  for (const [t, v] of series) {
    if (v < level) continue;
    const last = runs.at(-1);
    if (last && t - last.end <= mergeMs) last.end = t;
    else runs.push({ start: t, end: t });
  }
  return runs;
}

// How long after the user starts talking the incoming speech itself (not
// just the window's playback) must have stopped: proves the voice process
// really interrupted, rather than only the window muting it.
export const SERVER_STOP_LIMIT_MS = 1000;

// The first time t >= from such that isSilent holds for every sample from t to
// `until` (inclusive), or undefined.
function silentFrom(samples, from, until, isSilent) {
  let candidate;
  for (const sample of samples) {
    const t = sample[0];
    if (t < from) continue;
    if (t > until) break;
    if (isSilent(sample)) candidate ??= t;
    else candidate = undefined;
  }
  return candidate;
}

// limitMs: the most the app's speech may still be heard after the user's
// first sound. speakingLevel: how loud the app must be just before the user
// starts, for the run to count as talking over it (not over a pause).
export function analyse(trace, limitMs, { speakingLevel = BOT_LEVEL } = {}) {
  const mic = trace.samples.map(([t, m]) => [t, m]);
  const bot = trace.samples.map(([t, , b]) => [t, b]);
  const micRuns = speechRuns(mic, MIC_LEVEL, 400).filter(
    (r) => r.end - r.start > 300,
  );
  if (micRuns.length < 2)
    return {
      verdict: 'inconclusive',
      why: 'did not see both utterances on the mic',
      micRuns,
    };
  const { start: firstSound, end: userDone } = micRuns[1];
  const voiced =
    mic.find(([t, v]) => t >= firstSound && v >= VOICED_LEVEL)?.[0] ??
    firstSound;
  const botBefore = bot.some(
    ([t, v]) => t >= firstSound - 300 && t <= firstSound && v >= speakingLevel,
  );
  if (!botBefore)
    return {
      verdict: 'inconclusive',
      why: 'the app was not speaking when the user talked over it',
      micRuns,
    };

  // The app's speech reaches the speakers through the <audio> element. The
  // window mutes it when the voice process reports the user speaking, and
  // unmutes it when the app starts a new reply.
  // Only mutes from the barge-in on count.
  const muted = (t) => {
    let state = false;
    for (const [u, name] of trace.events) {
      if (u > t) break;
      if (u < firstSound) continue;
      if (name === 'player-muted') state = true;
      if (name === 'bot-started') state = false;
    }
    return state;
  };
  // Heard: the incoming speech is loud and the player is not muted. Speech
  // that only pauses and then resumes over the user does not count as stopped.
  const heardStop = silentFrom(
    trace.samples,
    firstSound,
    userDone,
    ([t, , b]) => b < BOT_LEVEL || muted(t),
  );
  const trackStop = silentFrom(
    trace.samples,
    firstSound,
    userDone,
    ([, , b]) => b < BOT_LEVEL,
  );
  const mutedAt = trace.events.find(
    ([t, e]) => e === 'player-muted' && t >= firstSound,
  )?.[0];
  const since = (t) => (t === undefined ? null : Math.round(t - firstSound));
  const details = {
    latencyMs: since(heardStop),
    limitMs,
    fromVoicedOnsetMs:
      heardStop === undefined ? null : Math.round(heardStop - voiced),
    mutedAfterMs: since(mutedAt),
    incomingAudioSilentAfterMs: since(trackStop),
    micRuns: micRuns.map((r) => ({
      start: Math.round(r.start),
      end: Math.round(r.end),
    })),
    events: trace.events.map(([t, name]) => [Math.round(t), name]),
    jitterBufferMs: (trace.stats ?? []).map((r) => ({
      averageMs: Math.round(
        (1000 * r.jitterBufferDelay) / r.jitterBufferEmittedCount,
      ),
      targetMs: Math.round(
        (1000 * r.jitterBufferTargetDelay) / r.jitterBufferEmittedCount,
      ),
      jitterMs: Math.round(1000 * r.jitter),
    })),
  };
  if (heardStop === undefined)
    return { verdict: 'fail', why: 'the app kept speaking', ...details };
  if (trackStop === undefined || trackStop - firstSound > SERVER_STOP_LIMIT_MS)
    return {
      verdict: 'fail',
      why: 'the voice process did not stop sending speech',
      ...details,
    };
  return {
    verdict: details.latencyMs <= limitMs ? 'pass' : 'fail',
    ...details,
  };
}
