// The config file, ~/.voice-orchestrator/config.json. It sets the startup
// permission mode, per-project modes, the orchestrator's model, where the
// projects are, and the speech voice. It is read once, at startup. If it is
// missing it is created with the defaults; if it is invalid, the defaults are
// used and the error is shown on the dashboard.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { MODES } from '../shared/types';

// The voice process pins this exact model (voice/models.py), so it is the
// only one the config accepts.
export const WHISPER_MODEL = 'mlx-community/whisper-large-v3-turbo';

// The English voices in Kokoro-82M v1.0 (American and British).
export const KOKORO_VOICES = [
  'af_alloy',
  'af_aoede',
  'af_bella',
  'af_heart',
  'af_jessica',
  'af_kore',
  'af_nicole',
  'af_nova',
  'af_river',
  'af_sarah',
  'af_sky',
  'am_adam',
  'am_echo',
  'am_eric',
  'am_fenrir',
  'am_liam',
  'am_michael',
  'am_onyx',
  'am_puck',
  'am_santa',
  'bf_alice',
  'bf_emma',
  'bf_isabella',
  'bf_lily',
  'bm_daniel',
  'bm_fable',
  'bm_george',
  'bm_lewis',
] as const;

export const ConfigSchema = z
  .object({
    // A model name or alias such as "haiku" or "claude-sonnet-4-5".
    orchestratorModel: z
      .string()
      .regex(/^[A-Za-z0-9._\-[\]]+$/, 'must be a model name such as "haiku"')
      .default('haiku'),
    // Bypass is never a global mode: it is set per project or on a card.
    defaultPermissionMode: z
      .enum(['manual', 'acceptEdits', 'auto'], {
        error:
          'must be "manual", "acceptEdits" or "auto" (Bypass can only be set for one project)',
      })
      .default('manual'),
    projectsRoot: z.string().trim().min(1).default('~/dev'),
    // Per-project permission modes, by folder name.
    projects: z
      .record(
        z.string().min(1),
        z.object({ permissionMode: z.enum(MODES) }).strict(),
      )
      .default({}),
    kokoroVoice: z
      .enum(KOKORO_VOICES, {
        error: 'must be an English Kokoro voice such as "af_heart"',
      })
      .default('af_heart'),
    whisperModel: z
      .literal(WHISPER_MODEL, { error: `must be "${WHISPER_MODEL}"` })
      .default(WHISPER_MODEL),
  })
  .strict();

export type Config = z.infer<typeof ConfigSchema>;

export const DEFAULT_CONFIG: Config = ConfigSchema.parse({});

export function configDir(home = os.homedir()): string {
  return path.join(home, '.voice-orchestrator');
}

export function configPath(home = os.homedir()): string {
  return path.join(configDir(home), 'config.json');
}

export function expandHome(p: string, home = os.homedir()): string {
  return p === '~' || p.startsWith('~/') ? path.join(home, p.slice(1)) : p;
}

// Read the config, creating it if missing. Never throws: a problem comes back
// as `error`, with the defaults in `config`.
export function loadConfig(file = configPath()): {
  config: Config;
  error?: string;
} {
  if (!existsSync(file)) {
    try {
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(file, `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`, {
        mode: 0o600,
      });
    } catch (err) {
      return {
        config: DEFAULT_CONFIG,
        error: `Could not create ${file}: ${message(err)}`,
      };
    }
    return { config: DEFAULT_CONFIG };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    return {
      config: DEFAULT_CONFIG,
      error: `${file} could not be read (${message(err)}). Using the defaults.`,
    };
  }
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'file'}: ${issue.message}`)
      .join('; ');
    return {
      config: DEFAULT_CONFIG,
      error: `${file} has errors (${problems}). Using the defaults.`,
    };
  }
  return { config: parsed.data };
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
