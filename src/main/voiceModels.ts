// The voice models the app needs on disk: which Hugging Face repos, at which
// pinned commits, and which files. voice/models.py pins the same table
// (voiceModels.test.ts fails if the two drift apart). Used to tell, with file
// checks only, whether the models are already downloaded.
import os from 'node:os';
import path from 'node:path';
import type { SpeechToText } from '../shared/types';
import { KOKORO_VOICES } from './config';

export type ModelRepo = {
  repo: string;
  revision: string;
  // Files that must be there for the models to load.
  files: string[];
  // Everything downloaded for it, in bytes (what the progress bar counts).
  bytes: number;
};

export const SPEECH_MODELS: Record<SpeechToText, ModelRepo> = {
  parakeet: {
    repo: 'mlx-community/parakeet-tdt-0.6b-v3',
    revision: 'ed2b7e8c15f9aaa0b5772e2efb986255eaef7e15',
    files: ['config.json', 'model.safetensors'],
    bytes: 2_509_044_141,
  },
  whisper: {
    repo: 'mlx-community/whisper-large-v3-turbo',
    revision: 'a4aaeec0636e6fef84abdcbe3544cb2bf7e9f6fb',
    files: ['config.json', 'weights.safetensors'],
    bytes: 1_613_979_758,
  },
};

export const KOKORO_MODEL: ModelRepo = {
  repo: 'mlx-community/Kokoro-82M-bf16',
  revision: 'a71e4d38b236d968966a2002c4c895dbd12b1c3c',
  files: [
    'config.json',
    'kokoro-v1_0.safetensors',
    ...KOKORO_VOICES.map((voice) => `voices/${voice}.safetensors`),
  ],
  bytes: 341_742_463,
};

// What setup downloads for this speech engine.
export function modelsFor(stt: SpeechToText): ModelRepo[] {
  return [SPEECH_MODELS[stt], KOKORO_MODEL];
}

export function downloadBytes(stt: SpeechToText): number {
  return modelsFor(stt).reduce((sum, m) => sum + m.bytes, 0);
}

// Where huggingface_hub keeps downloads: the same order it reads its
// environment in.
export function hubCacheDir(
  env: NodeJS.ProcessEnv = process.env,
  home = os.homedir(),
): string {
  // Only absolute folders: a relative one would mean wherever a process
  // happens to run. Callers pass the result to Python (HF_HUB_CACHE) too.
  const absolute = (value?: string) =>
    value && path.isAbsolute(value) ? value : undefined;
  const direct =
    absolute(env.HF_HUB_CACHE) ?? absolute(env.HUGGINGFACE_HUB_CACHE);
  if (direct) return direct;
  const hfHome =
    absolute(env.HF_HOME) ??
    path.join(
      absolute(env.XDG_CACHE_HOME) ?? path.join(home, '.cache'),
      'huggingface',
    );
  return path.join(hfHome, 'hub');
}

// The folder of a repo's pinned snapshot in the cache.
export function snapshotDir(cache: string, model: ModelRepo): string {
  return path.join(
    cache,
    `models--${model.repo.replace('/', '--')}`,
    'snapshots',
    model.revision,
  );
}
