// The config file, ~/.claudegentic/config.json. It sets the startup
// permission mode, per-project modes, the orchestrator's model, the workspace
// (the folder agents work in, and the only one they can reach), how many
// agents may run at once, the speech voice, and whether everything runs on
// Claude or on a local model (LM Studio, on this Mac only). It is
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
import { DEFAULT_LOCAL_EXTRAS, type LocalExtras } from '../shared/localExtras';
import {
  BACKENDS,
  EFFORT_LEVELS,
  type EffortLevel,
  MAX_AGENTS_LIMIT,
  MODES,
  SPEECH_TO_TEXT,
  THEMES,
  UI_SCALES,
  type UiScale,
} from '../shared/types';
import {
  DEFAULT_LOCAL_URL,
  LOCAL_MODEL_ID,
  type LocalModel,
  isLoopbackUrl,
} from './sdk';

// The Whisper model used when speechToText is whisper. The voice process
// pins this exact model (voice/models.py), so it is the only one the config
// accepts.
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

const ThemeSetting = z.enum(THEMES, {
  error: 'must be "system", "light" or "dark"',
});
const UiScaleSetting = z
  .number()
  .refine((n): n is UiScale => (UI_SCALES as readonly number[]).includes(n), {
    message: `must be one of ${UI_SCALES.join(', ')}`,
  });

export const ModelName = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._\-[\]]*$/,
    'must be a model name such as "haiku" or "claude-sonnet-4-5"',
  );

// A model id as LM Studio lists it: may hold "/", "@" and ":", which
// ModelName refuses.
export const LocalModelId = z
  .string()
  .regex(
    LOCAL_MODEL_ID,
    'must be a local model id as LM Studio lists it, such as "ibm/granite-4.2-8b"',
  );

// The local model server: on this Mac only, never another host.
const LocalModelUrl = z.string().refine(isLoopbackUrl, {
  message:
    'must be an http address on this Mac (localhost, 127.0.0.1 or [::1]), such as "http://localhost:1234"',
});

const Effort = z.enum(EFFORT_LEVELS);
export const DEFAULT_CLAUDE_ORCHESTRATOR_MODEL = 'haiku';

// Before the workspace could be picked in Settings it was called
// projectsRoot; a file that still says so keeps working.
function renameProjectsRoot(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const { projectsRoot, ...rest } = raw as Record<string, unknown>;
  if (projectsRoot === undefined || 'workspace' in rest) return raw;
  return { ...rest, workspace: projectsRoot };
}

// Google (Antigravity) agents were removed. A file from that version still
// loads: its provider choice and Google model fields are dropped.
const REMOVED_KEYS = [
  'provider',
  'antigravityOrchestratorModel',
  'antigravityOrchestratorEffort',
  'antigravityAgentModel',
  'antigravityAgentEffort',
];

// A project could put its own lead on a local model before the whole app
// switched between Claude and Local: that choice is dropped, so a file from
// then still loads (each project entry allows only the keys it knows).
function withoutProjectLocalModel(projects: unknown): unknown {
  if (!Array.isArray(projects)) return projects;
  return projects.map((p) => {
    if (!p || typeof p !== 'object' || Array.isArray(p)) return p;
    const { localModel: _, ...rest } = p as Record<string, unknown>;
    return rest;
  });
}

// Projects used to be the subfolders of a workspace folder, with modes kept
// by folder name. Now the user adds each project; a file from before keeps
// the projects it gave a mode to (when their folder still exists), and the
// workspace goes.
function workspaceProjects(projects: unknown, workspace: unknown): unknown {
  if (!projects || typeof projects !== 'object' || Array.isArray(projects))
    return projects;
  const root = expandHome(typeof workspace === 'string' ? workspace : '~/dev');
  return Object.entries(projects as Record<string, unknown>)
    .map(([name, value]) => ({
      path: path.join(root, name),
      ...(value && typeof value === 'object' ? value : {}),
    }))
    .filter((p) => existsSync(p.path));
}

function upgrade(raw: unknown): unknown {
  const renamed = renameProjectsRoot(raw);
  if (!renamed || typeof renamed !== 'object' || Array.isArray(renamed))
    return renamed;
  const rest = { ...(renamed as Record<string, unknown>) };
  for (const key of REMOVED_KEYS) delete rest[key];
  if ('projects' in rest)
    rest.projects = withoutProjectLocalModel(
      workspaceProjects(rest.projects, rest.workspace),
    );
  delete rest.workspace;
  return rest;
}

// Every key defaults, so a config from before a key was added still loads.
const LocalExtrasSchema = z
  .object({
    web: z.boolean().default(false),
    helpers: z.boolean().default(false),
    claudeMd: z.boolean().default(false),
    skills: z.boolean().default(false),
    plugins: z.boolean().default(false),
    browser: z.boolean().default(false),
  })
  .strict();

// What a save sends: only the switches that changed (no defaults, or the
// others would be reset).
const LocalExtrasChangeSchema = z
  .object({
    web: z.boolean().optional(),
    helpers: z.boolean().optional(),
    claudeMd: z.boolean().optional(),
    skills: z.boolean().optional(),
    plugins: z.boolean().optional(),
    browser: z.boolean().optional(),
  })
  .strict();

export const ConfigSchema = z.preprocess(
  upgrade,
  z
    .object({
      // A model name or alias such as "haiku" or "claude-sonnet-4-5".
      orchestratorModel: ModelName.default(DEFAULT_CLAUDE_ORCHESTRATOR_MODEL),
      orchestratorEffort: Effort.optional(),
      agentModel: ModelName.optional(),
      agentEffort: Effort.optional(),
      // What everything runs on: Claude (the Max plan), or Local, where the
      // orchestrator, the summaries and every agent use `localModel`.
      backend: z
        .enum(BACKENDS, { error: 'must be "claude" or "local"' })
        .default('claude'),
      localModel: LocalModelId.optional(),
      // Where LM Studio serves its Anthropic-compatible API, for Local.
      localModelUrl: LocalModelUrl.default(DEFAULT_LOCAL_URL),
      // What local agents get on top of their lean start (Settings).
      localExtras: LocalExtrasSchema.default(DEFAULT_LOCAL_EXTRAS),
      // Bypass is never a global mode: it is set per project or on a card.
      defaultPermissionMode: z
        .enum(['manual', 'acceptEdits', 'auto'], {
          error:
            'must be "manual", "acceptEdits" or "auto" (Bypass can only be set for one project)',
        })
        .default('manual'),
      maxAgents: MaxAgents.default(4),
      // How the window looks: Light, Dark or the Mac's own (System), and
      // how big its UI is drawn.
      theme: ThemeSetting.default('system'),
      uiScale: UiScaleSetting.default(1),
      // The projects the user added: folders anywhere (never the home folder
      // itself), each locked for its agents, with an optional own mode.
      // Chats are kept here too, marked: folders the app made for them
      // (chats.ts), with a name and the plugin they're for.
      projects: z
        .array(
          z
            .object({
              path: z.string().trim().min(1),
              permissionMode: z.enum(MODES).optional(),
              chat: z.literal(true).optional(),
              name: z.string().trim().min(1).max(80).optional(),
              plugin: z.string().min(1).optional(),
            })
            .strict(),
        )
        .default([]),
      // Claude Code plugins the user allowed for agents (by a click in the
      // Plugins view): plugin id → a fingerprint of what it runs, so an
      // update asks again (pluginAccess.ts).
      allowedPlugins: z
        .record(z.string().min(1), z.string().regex(/^[0-9a-f]{64}$/))
        .default({}),
      kokoroVoice: z
        .enum(KOKORO_VOICES, {
          error: 'must be an English Kokoro voice such as "af_heart"',
        })
        .default('af_heart'),
      speechToText: z
        .enum(SPEECH_TO_TEXT, { error: 'must be "parakeet" or "whisper"' })
        .default('parakeet'),
      whisperModel: z
        .literal(WHISPER_MODEL, { error: `must be "${WHISPER_MODEL}"` })
        .default(WHISPER_MODEL),
      // The user answered "Not now" to the first-run question about
      // downloading the voice models: it is not asked again.
      voiceSetupDeclined: z.boolean().default(false),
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
    theme: ThemeSetting.optional(),
    uiScale: UiScaleSetting.optional(),
    speechToText: z.enum(SPEECH_TO_TEXT).optional(),
    orchestratorModel: NullableModel,
    orchestratorEffort: NullableEffort,
    agentModel: NullableModel,
    agentEffort: NullableEffort,
    // Only the switches that changed (merged in applyModelUpdate).
    localExtras: LocalExtrasChangeSchema.optional(),
  })
  .strict();

export type SettingsUpdate = z.infer<typeof SettingsUpdateSchema>;

export type ModelSettings = {
  orchestratorModel: string;
  orchestratorEffort?: EffortLevel;
  agentModel?: string;
  agentEffort?: EffortLevel;
};

// The orchestrator and agent model and effort defaults.
export function modelConfig(config: Config): ModelSettings {
  return {
    orchestratorModel: config.orchestratorModel,
    ...(config.orchestratorEffort
      ? { orchestratorEffort: config.orchestratorEffort }
      : {}),
    ...(config.agentModel ? { agentModel: config.agentModel } : {}),
    ...(config.agentEffort ? { agentEffort: config.agentEffort } : {}),
  };
}

// Map a validated SettingsUpdate onto the config fields.
export function applyModelUpdate(
  update: SettingsUpdate,
  current: LocalExtras = DEFAULT_LOCAL_EXTRAS,
): Partial<Config> {
  const patch: Partial<Config> = {};
  if (update.maxAgents !== undefined) patch.maxAgents = update.maxAgents;
  if (update.theme !== undefined) patch.theme = update.theme;
  if (update.uiScale !== undefined) patch.uiScale = update.uiScale;
  if (update.speechToText !== undefined)
    patch.speechToText = update.speechToText;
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
  if (update.localExtras !== undefined)
    patch.localExtras = { ...current, ...update.localExtras };
  return patch;
}

// The local model everything runs on, in Local mode with a model picked
// (undefined on Claude, or in Local mode without one).
export function localBackend(config: Config): LocalModel | undefined {
  return config.backend === 'local' && config.localModel
    ? { url: config.localModelUrl, model: config.localModel }
    : undefined;
}

export const DEFAULT_CONFIG: Config = ConfigSchema.parse({});

export function configDir(home = os.homedir()): string {
  return path.join(home, '.claudegentic');
}

// The app's folder from when it was called Voice Orchestrator. Startup moves
// it to configDir (appRename.ts); if that failed it may still be there, with
// the old login in it, so it stays off limits to agents too.
export function oldConfigDir(home = os.homedir()): string {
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
