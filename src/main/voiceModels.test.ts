import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  KOKORO_MODEL,
  SPEECH_MODELS,
  downloadBytes,
  hubCacheDir,
  snapshotDir,
} from './voiceModels';

// voice/models.py is where the models are really pinned and downloaded.
const python = readFileSync(
  path.join(__dirname, '../../voice/models.py'),
  'utf8',
);
const constant = (name: string) =>
  new RegExp(`^${name} = "([^"]+)"`, 'm').exec(python)?.[1];

describe('the model table matches voice/models.py', () => {
  it('has the same repos and commits', () => {
    expect(SPEECH_MODELS.parakeet.repo).toBe(constant('PARAKEET_REPO'));
    expect(SPEECH_MODELS.parakeet.revision).toBe(constant('PARAKEET_REVISION'));
    expect(SPEECH_MODELS.whisper.repo).toBe(constant('WHISPER_REPO'));
    expect(SPEECH_MODELS.whisper.revision).toBe(constant('WHISPER_REVISION'));
    expect(KOKORO_MODEL.repo).toBe(constant('KOKORO_REPO'));
    expect(KOKORO_MODEL.revision).toBe(constant('KOKORO_REVISION'));
  });

  it('checks each engine for the weights file models.py requires', () => {
    expect(SPEECH_MODELS.parakeet.files).toContain('model.safetensors');
    expect(SPEECH_MODELS.whisper.files).toContain('weights.safetensors');
    expect(python).toContain(
      `"parakeet": (PARAKEET_REPO, PARAKEET_REVISION, "model.safetensors")`,
    );
    expect(python).toContain(
      `"whisper": (WHISPER_REPO, WHISPER_REVISION, "weights.safetensors")`,
    );
  });

  it('lists the same Kokoro files', () => {
    const block = /^KOKORO_FILES = \{([\s\S]*?)^\}/m.exec(python)![1];
    const pinned = [...block.matchAll(/^\s+"([^"]+)": "/gm)].map((m) => m[1]);
    expect([...KOKORO_MODEL.files].sort()).toEqual(pinned.sort());
  });

  it('counts the same download sizes', () => {
    const size = (key: string) =>
      Number(
        new RegExp(`"${key}": ([\\d_]+)`).exec(python)![1].replaceAll('_', ''),
      );
    expect(SPEECH_MODELS.parakeet.bytes).toBe(size('parakeet'));
    expect(SPEECH_MODELS.whisper.bytes).toBe(size('whisper'));
    expect(KOKORO_MODEL.bytes).toBe(size('kokoro'));
    expect(downloadBytes('parakeet')).toBe(2_850_786_604);
  });
});

describe('hubCacheDir', () => {
  it('follows huggingface_hub: HF_HUB_CACHE, then HF_HOME, then the default', () => {
    expect(hubCacheDir({ HF_HUB_CACHE: '/c', HF_HOME: '/h' }, '/u')).toBe('/c');
    expect(hubCacheDir({ HF_HOME: '/h' }, '/u')).toBe('/h/hub');
    expect(hubCacheDir({ XDG_CACHE_HOME: '/x' }, '/u')).toBe(
      '/x/huggingface/hub',
    );
    expect(hubCacheDir({}, '/u')).toBe('/u/.cache/huggingface/hub');
  });

  it('ignores relative folders', () => {
    expect(hubCacheDir({ HF_HUB_CACHE: 'cache', HF_HOME: '~/x' }, '/u')).toBe(
      '/u/.cache/huggingface/hub',
    );
    expect(hubCacheDir({ XDG_CACHE_HOME: 'rel' }, '/u')).toBe(
      '/u/.cache/huggingface/hub',
    );
  });

  it('puts a pinned snapshot where the hub does', () => {
    expect(snapshotDir('/c', SPEECH_MODELS.whisper)).toBe(
      `/c/models--mlx-community--whisper-large-v3-turbo/snapshots/${SPEECH_MODELS.whisper.revision}`,
    );
  });
});
