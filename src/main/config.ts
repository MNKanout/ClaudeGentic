// The config file, ~/.voice-orchestrator/config.json. It sets the startup
// permission mode, per-project modes, the orchestrator's model, the workspace
// (the folder agents work in, and the only one they can reach), how many
// agents may run at once, and the speech voice. It is
// read at startup; the Settings panel saves its own changes back to it. If it
// is missing it is created with the defaults; if it is invalid, the defaults
// are used and the error is shown on the dashboard.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import {
  EFFORT_LEVELS,
  type EffortLevel,
  MAX_AGENTS_LIMIT,
  MODES,
  PROVIDERS,
  type Provider,
} from '../shared/types';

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

// How many agents may run at once.
const MaxAgents = z
  .number()
  .int()
  .min(1, 'must be at least 1')
  .max(MAX_AGENTS_LIMIT, `must be at most ${MAX_AGENTS_LIMIT}`);

export const ModelName = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._\-[\]]*$/,
    'must be a model name such as "haiku" or "gemini-3.8-flash"',
  );

const Effort = z.enum(EFFORT_LEVELS);
export const DEFAULT_CLAUDE_ORCHESTRATOR_MODEL = 'haiku';
export const DEFAULT_ANTIGRAVITY_ORCHESTRATOR_MODEL = 'gemini-3.8-flash';

// Before the workspace could be picked in Settings it was called
// projectsRoot; a file that still says so keeps working.
function renameProjectsRoot(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const { projectsRoot, ...rest } = raw as Record<string, unknown>;
  if (projectsRoot === undefined || 'workspace' in rest) return raw;
  return { ...rest, workspace: projectsRoot };
}

export const ConfigSchema = z.preprocess(
  renameProjectsRoot,
  z
    .object({
      // Selected provider ('claude' or 'antigravity'), undefined until user signs in.
      provider: z.enum(PROVIDERS).optional(),
      // A model name or alias such as "haiku" or "claude-sonnet-4-5".
      orchestratorModel: ModelName.default(DEFAULT_CLAUDE_ORCHESTRATOR_MODEL),
      orchestratorEffort: Effort.optional(),
      agentModel: ModelName.optional(),
      agentEffort: Effort.optional(),
      // Antigravity model and defaults.
      antigravityOrchestratorModel: ModelName.default(
        DEFAULT_ANTIGRAVITY_ORCHESTRATOR_MODEL,
      ),
      antigravityOrchestratorEffort: Effort.optional(),
      antigravityAgentModel: ModelName.optional(),
      antigravityAgentEffort: Effort.optional(),
      // Bypass is never a global mode: it is set per project or on a card.
      defaultPermissionMode: z
        .enum(['manual', 'acceptEdits', 'auto'], {
          error:
            'must be "manual", "acceptEdits" or "auto" (Bypass can only be set for one project)',
        })
        .default('manual'),
      // Agents run here (or in a project folder inside it) and can't read or
      // write anything else in the home folder.
      workspace: z.string().trim().min(1).default('~/dev'),
      maxAgents: MaxAgents.default(4),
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
    .strict(),
);

export type Config = z.infer<typeof ConfigSchema>;

const NullableModel = ModelName.or(z.literal('')).nullable().optional();
const NullableEffort = Effort.nullable().optional();

// What the Settings panel may change. Anything else stays as the file has it.
export const SettingsUpdateSchema = z
  .object({
    maxAgents: MaxAgents.optional(),
    orchestratorModel: NullableModel,
    orchestratorEffort: NullableEffort,
    agentModel: NullableModel,
    agentEffort: NullableEffort,
  })
  .strict();

export type SettingsUpdate = z.infer<typeof SettingsUpdateSchema>;

export type ProviderModelSettings = {
  orchestratorModel: string;
  orchestratorEffort?: EffortLevel;
  agentModel?: string;
  agentEffort?: EffortLevel;
};

// Read the active provider's orchestrator/agent model & effort defaults
// without touching the other provider's saved fields.
export function providerModelConfig(
  config: Config,
  provider: Provider = 'claude',
): ProviderModelSettings {
  if (provider === 'antigravity') {
    return {
      orchestratorModel: config.antigravityOrchestratorModel,
      ...(config.antigravityOrchestratorEffort
        ? { orchestratorEffort: config.antigravityOrchestratorEffort }
        : {}),
      ...(config.antigravityAgentModel
        ? { agentModel: config.antigravityAgentModel }
        : {}),
      ...(config.antigravityAgentEffort
        ? { agentEffort: config.antigravityAgentEffort }
        : {}),
    };
  }
  return {
    orchestratorModel: config.orchestratorModel,
    ...(config.orchestratorEffort
      ? { orchestratorEffort: config.orchestratorEffort }
      : {}),
    ...(config.agentModel ? { agentModel: config.agentModel } : {}),
    ...(config.agentEffort ? { agentEffort: config.agentEffort } : {}),
  };
}

// Map a validated SettingsUpdate onto the active provider's config fields.
export function applyProviderModelUpdate(
  provider: Provider,
  update: SettingsUpdate,
): Partial<Config> {
  const patch: Partial<Config> = {};
  if (update.maxAgents !== undefined) patch.maxAgents = update.maxAgents;

  if (provider === 'antigravity') {
    if (update.orchestratorModel !== undefined) {
      patch.antigravityOrchestratorModel =
        update.orchestratorModel || DEFAULT_ANTIGRAVITY_ORCHESTRATOR_MODEL;
    }
    if (update.orchestratorEffort !== undefined) {
      patch.antigravityOrchestratorEffort =
        update.orchestratorEffort ?? undefined;
    }
    if (update.agentModel !== undefined) {
      patch.antigravityAgentModel = update.agentModel || undefined;
    }
    if (update.agentEffort !== undefined) {
      patch.antigravityAgentEffort = update.agentEffort ?? undefined;
    }
    return patch;
  }

  if (update.orchestratorModel !== undefined) {
    patch.orchestratorModel =
      update.orchestratorModel || DEFAULT_CLAUDE_ORCHESTRATOR_MODEL;
  }
  if (update.orchestratorEffort !== undefined) {
    patch.orchestratorEffort = update.orchestratorEffort ?? undefined;
  }
  if (update.agentModel !== undefined) {
    patch.agentModel = update.agentModel || undefined;
  }
  if (update.agentEffort !== undefined) {
    patch.agentEffort = update.agentEffort ?? undefined;
  }
  return patch;
}

export const DEFAULT_CONFIG: Config = ConfigSchema.parse({});

export function configDir(home = os.homedir()): string {
  return path.join(home, '.voice-orchestrator');
}

export function configPath(home = os.homedir()): string {
  return path.join(configDir(home), 'config.json');
}

export function claudeDataDir(appDir = configDir()): string {
  return path.join(appDir, 'claude');
}

// Claude Code reads the user's own instructions (CLAUDE.md) from its folder.
// With the app's own Claude login that folder is the app's, so a link to
// ~/.claude/CLAUDE.md there makes app agents follow the same instructions,
// kept up to date. A CLAUDE.md the user put there themselves is left alone.
export function linkUserClaudeMd(claudeDir: string, home = os.homedir()): void {
  const source = path.join(home, '.claude', 'CLAUDE.md');
  const link = path.join(claudeDir, 'CLAUDE.md');
  let current: string | undefined;
  try {
    if (!lstatSync(link).isSymbolicLink()) return; // the user's own file
    current = readlinkSync(link);
  } catch {
    // No file there yet.
  }
  if (current !== undefined && current !== source) return; // not ours
  const wanted = existsSync(source);
  if (current === source && !wanted) unlinkSync(link);
  if (current === undefined && wanted) {
    mkdirSync(claudeDir, { recursive: true, mode: 0o700 });
    symlinkSync(source, link);
  }
}

export function antigravityDataDir(appDir = configDir()): string {
  return path.join(appDir, 'antigravity');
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

// Write the whole config. A temporary file is renamed into place, so a crash
// mid-write never leaves a half-written config behind.
export function saveConfig(config: Config, file = configPath()): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, file);
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
