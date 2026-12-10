import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CONFIG,
  KOKORO_VOICES,
  SettingsUpdateSchema,
  applyModelUpdate,
  claudeDataDir,
  expandHome,
  linkUserClaudeMd,
  loadConfig,
  localBackend,
  modelConfig,
  saveConfig,
} from './config';

const tempFile = () =>
  path.join(
    mkdtempSync(path.join(os.tmpdir(), 'vo-config-')),
    'sub',
    'config.json',
  );

const write = (value: unknown) => {
  const file = tempFile();
  loadConfig(file); // creates the folder
  writeFileSync(
    file,
    typeof value === 'string' ? value : JSON.stringify(value),
  );
  return file;
};

describe('loadConfig', () => {
  it('creates a missing file with the defaults', () => {
    const file = tempFile();
    expect(loadConfig(file)).toEqual({ config: DEFAULT_CONFIG });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(DEFAULT_CONFIG);
    expect(DEFAULT_CONFIG).toEqual({
      orchestratorModel: 'haiku',
      defaultPermissionMode: 'manual',
      maxAgents: 4,
      theme: 'system',
      uiScale: 1,
      projects: [],
      allowedPlugins: {},
      kokoroVoice: 'af_heart',
      speechToText: 'parakeet',
      whisperModel: 'mlx-community/whisper-large-v3-turbo',
      voiceSetupDeclined: false,
      backend: 'claude',
      localModelUrl: 'http://localhost:1234',
      localExtras: {
        web: false,
        helpers: false,
        claudeMd: false,
        skills: false,
        plugins: false,
        browser: false,
      },
    });
  });

  it('loads an old config without localExtras with every extra off, and keeps saved ones', () => {
    expect(loadConfig(write({ theme: 'dark' })).config.localExtras).toEqual({
      web: false,
      helpers: false,
      claudeMd: false,
      skills: false,
      plugins: false,
      browser: false,
    });
    const extras = {
      web: true,
      helpers: false,
      claudeMd: true,
      skills: false,
      plugins: true,
      browser: true,
    };
    expect(
      loadConfig(write({ localExtras: extras })).config.localExtras,
    ).toEqual(extras);
    expect(
      loadConfig(write({ localExtras: { ...extras, other: true } })).error,
    ).toContain('localExtras');
  });

  it('lets Settings save changed localExtras switches, merged into the saved ones, and nothing unknown', () => {
    const saved = {
      web: false,
      helpers: true,
      claudeMd: false,
      skills: false,
      plugins: false,
      browser: false,
    };
    const ok = SettingsUpdateSchema.safeParse({ localExtras: { web: true } });
    expect(ok.success).toBe(true);
    expect(ok.success && applyModelUpdate(ok.data, saved)).toEqual({
      localExtras: { ...saved, web: true },
    });
    expect(
      SettingsUpdateSchema.safeParse({ localExtras: { other: true } }).success,
    ).toBe(false);
    expect(
      SettingsUpdateSchema.safeParse({ localExtras: { web: 'yes' } }).success,
    ).toBe(false);
  });

  it('loads a config whose localExtras lacks a key, with that key off', () => {
    expect(
      loadConfig(write({ localExtras: { web: true } })).config.localExtras,
    ).toEqual({
      web: true,
      helpers: false,
      claudeMd: false,
      skills: false,
      plugins: false,
      browser: false,
    });
  });

  it('keeps a local model server on this Mac, and refuses any other host', () => {
    expect(
      loadConfig(write({ localModelUrl: 'http://127.0.0.1:4321' })).config
        .localModelUrl,
    ).toBe('http://127.0.0.1:4321');
    for (const localModelUrl of [
      'http://192.168.1.10:1234',
      'https://api.anthropic.com',
      'http://localhost.evil.com:1234',
      'http://localhost@evil.com',
    ]) {
      const loaded = loadConfig(write({ localModelUrl }));
      expect(loaded.error).toContain('localModelUrl');
      expect(loaded.config).toEqual(DEFAULT_CONFIG);
    }
    // Not something the Settings panel can send.
    expect(
      SettingsUpdateSchema.safeParse({ localModelUrl: 'http://localhost:1' })
        .success,
    ).toBe(false);
  });

  it('keeps Claude or Local, with a local model as LM Studio lists it, and refuses others', () => {
    for (const localModel of ['ibm/granite-4.2-8b', 'qwen3.5-9b@q4_k_m']) {
      const loaded = loadConfig(write({ backend: 'local', localModel }));
      expect(loaded.error).toBeUndefined();
      expect(localBackend(loaded.config)).toEqual({
        url: 'http://localhost:1234',
        model: localModel,
      });
    }
    // On Claude the local model is kept for the next switch, unused.
    const claude = loadConfig(
      write({ backend: 'claude', localModel: 'ibm/granite-4.2-8b' }),
    ).config;
    expect(claude.localModel).toBe('ibm/granite-4.2-8b');
    expect(localBackend(claude)).toBeUndefined();
    // Local without a model runs nothing on Claude either: the app asks
    // for one.
    expect(localBackend(loadConfig(write({ backend: 'local' })).config)).toBe(
      undefined,
    );
    for (const localModel of ['', '-x', '../up', 'a b', 'a;b'])
      expect(loadConfig(write({ localModel })).error).toContain('localModel');
    expect(loadConfig(write({ backend: 'openai' })).error).toContain('backend');
  });

  it('still loads a file from when each project had its own local model, dropping it', () => {
    const loaded = loadConfig(
      write({
        projects: [
          { path: '/Users/me/dev/a', localModel: 'ibm/granite-4.2-8b' },
          { path: '/Users/me/dev/b', permissionMode: 'auto' },
        ],
      }),
    );
    expect(loaded.error).toBeUndefined();
    expect(loaded.config.projects).toEqual([
      { path: '/Users/me/dev/a' },
      { path: '/Users/me/dev/b', permissionMode: 'auto' },
    ]);
    expect(loaded.config.backend).toBe('claude');
  });

  it('keeps the speech-to-text model, Parakeet when a file has none, and refuses others', () => {
    const whisper = loadConfig(write({ speechToText: 'whisper' }));
    expect(whisper.error).toBeUndefined();
    expect(whisper.config.speechToText).toBe('whisper');
    // A file from before the switch: it has whisperModel and no speechToText.
    const old = loadConfig(
      write({ whisperModel: 'mlx-community/whisper-large-v3-turbo' }),
    );
    expect(old.error).toBeUndefined();
    expect(old.config.speechToText).toBe('parakeet');
    expect(
      SettingsUpdateSchema.safeParse({ speechToText: 'whisper' }).success,
    ).toBe(true);
    expect(
      SettingsUpdateSchema.safeParse({ speechToText: 'vosk' }).success,
    ).toBe(false);
    expect(applyModelUpdate({ speechToText: 'whisper' })).toEqual({
      speechToText: 'whisper',
    });
  });

  it('keeps allowed plugins, and refuses a grant that is not a fingerprint, or one from Settings', () => {
    const grant = 'a'.repeat(64);
    expect(
      loadConfig(write({ allowedPlugins: { 'jobagento@jobagento': grant } }))
        .config.allowedPlugins,
    ).toEqual({ 'jobagento@jobagento': grant });
    const bad = loadConfig(write({ allowedPlugins: { 'x@y': true } }));
    expect(bad.error).toBeDefined();
    expect(bad.config.allowedPlugins).toEqual({});
    // The Settings panel can't grant one: only the plugin switch and the
    // Mac's dialog do.
    expect(
      SettingsUpdateSchema.safeParse({ allowedPlugins: { 'x@y': grant } })
        .success,
    ).toBe(false);
  });

  it('keeps the theme and UI size, and refuses ones the app does not offer', () => {
    const good = write({ theme: 'dark', uiScale: 1.25 });
    expect(loadConfig(good).config).toMatchObject({
      theme: 'dark',
      uiScale: 1.25,
    });
    for (const bad of [{ theme: 'neon' }, { uiScale: 3 }, { uiScale: 1.05 }]) {
      const loaded = loadConfig(write(bad));
      expect(loaded.error).toBeDefined();
      expect(loaded.config).toMatchObject({ theme: 'system', uiScale: 1 });
    }
    expect(
      SettingsUpdateSchema.safeParse({ theme: 'light', uiScale: 0.9 }).success,
    ).toBe(true);
    expect(SettingsUpdateSchema.safeParse({ uiScale: 2 }).success).toBe(false);
    expect(applyModelUpdate({ theme: 'light', uiScale: 1.1 })).toEqual({
      theme: 'light',
      uiScale: 1.1,
    });
  });

  it('reads a valid file and fills in missing fields', () => {
    const file = write({
      orchestratorModel: 'sonnet',
      projects: [{ path: '/Users/me/dev/billing', permissionMode: 'bypass' }],
    });
    expect(loadConfig(file)).toEqual({
      config: {
        ...DEFAULT_CONFIG,
        orchestratorModel: 'sonnet',
        projects: [{ path: '/Users/me/dev/billing', permissionMode: 'bypass' }],
      },
    });
  });

  it.each([
    ['not JSON', '{oops', 'could not be read'],
    [
      'a global Bypass',
      { defaultPermissionMode: 'bypass' },
      'defaultPermissionMode',
    ],
    [
      'an unknown mode',
      { projects: [{ path: '/a', permissionMode: 'yolo' }] },
      'projects.0.permissionMode',
    ],
    ['an unknown voice', { kokoroVoice: 'zz_nobody' }, 'kokoroVoice'],
    [
      'another Whisper model',
      { whisperModel: 'openai/whisper-tiny' },
      'whisperModel',
    ],
    [
      'an unknown speech-to-text model',
      { speechToText: 'vosk' },
      'speechToText',
    ],
    ['an unknown field', { colour: 'blue' }, 'colour'],
    ['an empty model', { orchestratorModel: ' ' }, 'orchestratorModel'],
    ['not an object', '[]', 'file'],
  ])(
    'falls back to the defaults on %s, with the error',
    (_name, value, mention) => {
      const file = write(value);
      const { config, error } = loadConfig(file);
      expect(config).toEqual(DEFAULT_CONFIG);
      expect(error).toContain(file);
      expect(error).toContain(mention);
    },
  );

  it('reports a file it cannot create', () => {
    const blocker = tempFile();
    loadConfig(blocker); // a file where the folder would go
    const { config, error } = loadConfig(path.join(blocker, 'config.json'));
    expect(config).toEqual(DEFAULT_CONFIG);
    expect(error).toContain('Could not create');
  });
});

describe('expandHome', () => {
  it('expands ~ only at the start', () => {
    expect(expandHome('~/dev', '/Users/me')).toBe('/Users/me/dev');
    expect(expandHome('~', '/Users/me')).toBe('/Users/me');
    expect(expandHome('/srv/~/dev', '/Users/me')).toBe('/srv/~/dev');
    expect(expandHome('~other/dev', '/Users/me')).toBe('~other/dev');
  });
});

// --- Test-engineer review (Phase 4) -----------------------------------------

describe('loadConfig, review', () => {
  it('never rewrites a file it could not use', () => {
    const bad = '{ "defaultPermissionMode": "bypass" }';
    const file = write(bad);
    expect(loadConfig(file).error).toBeDefined();
    expect(readFileSync(file, 'utf8')).toBe(bad);
    const broken = write('{oops');
    loadConfig(broken);
    expect(readFileSync(broken, 'utf8')).toBe('{oops');
  });

  it('takes Accept edits or Auto as the startup mode', () => {
    for (const mode of ['acceptEdits', 'auto', 'manual'])
      expect(
        loadConfig(write({ defaultPermissionMode: mode })).config
          .defaultPermissionMode,
      ).toBe(mode);
  });

  it('uses none of a file with one bad field (a configured Bypass included)', () => {
    const { config, error } = loadConfig(
      write({
        projects: [{ path: '/Users/me/dev/billing', permissionMode: 'bypass' }],
        kokoroVoice: 'nobody',
      }),
    );
    expect(error).toContain('kokoroVoice');
    expect(config.projects).toEqual([]);
  });

  it.each([
    ['null', 'null'],
    ['a string', '"manual"'],
    ['a project without a folder', { projects: [{}] }],
    [
      'a project with extra fields',
      { projects: [{ path: '/a', permissionMode: 'auto', note: 1 }] },
    ],
    ['an empty project folder', { projects: [{ path: ' ' }] }],
    ['a project that is not an object', { projects: ['/a'] }],
  ])('falls back to the defaults on %s', (_name, value) => {
    const { config, error } = loadConfig(write(value));
    expect(config).toEqual(DEFAULT_CONFIG);
    expect(error).toBeDefined();
  });

  it('reports a folder where the file should be', () => {
    const dir = path.join(mkdtempSync(path.join(os.tmpdir(), 'vo-config-')));
    mkdirSync(path.join(dir, 'config.json'));
    const { config, error } = loadConfig(path.join(dir, 'config.json'));
    expect(config).toEqual(DEFAULT_CONFIG);
    expect(error).toContain('could not be read');
  });

  // The list matches the English voices in the cached voices-v1.0.bin
  // (checked by hand: 28 af_/am_/bf_/bm_ voices).
  it('accepts every English Kokoro voice and no other', () => {
    for (const voice of KOKORO_VOICES)
      expect(loadConfig(write({ kokoroVoice: voice })).error).toBeUndefined();
    expect(KOKORO_VOICES).toHaveLength(28);
    for (const voice of ['jf_alpha', 'zf_xiaobei', 'ff_siwis', 'AF_HEART', ''])
      expect(loadConfig(write({ kokoroVoice: voice })).error).toContain(
        'kokoroVoice',
      );
  });
});

describe('maxAgents', () => {
  it.each([0, 13, 2.5, '4'])('refuses %j', (value) => {
    const file = write({ maxAgents: value });
    const { config, error } = loadConfig(file);
    expect(config).toEqual(DEFAULT_CONFIG);
    expect(error).toContain('maxAgents');
  });

  it('accepts 1 to 12', () => {
    expect(loadConfig(write({ maxAgents: 1 })).config.maxAgents).toBe(1);
    expect(loadConfig(write({ maxAgents: 12 })).config.maxAgents).toBe(12);
  });
});

describe('SettingsUpdateSchema (what the Settings panel may change)', () => {
  it('takes a valid limit', () => {
    expect(SettingsUpdateSchema.parse({ maxAgents: 6 })).toEqual({
      maxAgents: 6,
    });
  });

  it.each([
    [{ maxAgents: 0 }],
    [{ maxAgents: 13 }],
    [{ maxAgents: 'lots' }],
    // Anything else in the file is out of its reach.
    [{ projects: [{ path: '/', permissionMode: 'bypass' }] }],
    [{ defaultPermissionMode: 'bypass' }],
  ])('refuses %j', (change) => {
    expect(SettingsUpdateSchema.safeParse(change).success).toBe(false);
  });
});

describe('saveConfig', () => {
  it('writes the whole config, readable only by the user, with no temp file left', () => {
    const file = tempFile();
    const config = { ...DEFAULT_CONFIG, maxAgents: 7 };
    saveConfig(config, file);
    expect(loadConfig(file)).toEqual({ config });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(path.dirname(file))).toEqual(['config.json']);
  });

  it('replaces an existing file', () => {
    const file = write({ maxAgents: 2 });
    saveConfig({ ...DEFAULT_CONFIG, maxAgents: 9 }, file);
    expect(loadConfig(file).config.maxAgents).toBe(9);
  });
});

describe('files from the version with a workspace folder', () => {
  it('keep the projects they gave a mode to, as folders, and drop the workspace', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'vo-old-workspace-'));
    mkdirSync(path.join(root, 'billing'));
    const file = write({
      workspace: root,
      projects: {
        billing: { permissionMode: 'acceptEdits' },
        gone: { permissionMode: 'auto' },
      },
    });
    expect(loadConfig(file)).toEqual({
      config: {
        ...DEFAULT_CONFIG,
        projects: [
          { path: path.join(root, 'billing'), permissionMode: 'acceptEdits' },
        ],
      },
    });
  });

  it('still read the older projectsRoot name', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'vo-old-root-'));
    mkdirSync(path.join(root, 'api'));
    const file = write({
      projectsRoot: root,
      projects: { api: { permissionMode: 'auto' } },
    });
    expect(loadConfig(file).config.projects).toEqual([
      { path: path.join(root, 'api'), permissionMode: 'auto' },
    ]);
  });

  it('refuse a file that sets both old names', () => {
    const file = write({ projectsRoot: '~/code', workspace: '~/dev' });
    expect(loadConfig(file).error).toContain('projectsRoot');
  });

  it('projects are not something the Settings panel can send', () => {
    for (const change of [{ workspace: '/' }, { projects: [{ path: '/' }] }])
      expect(SettingsUpdateSchema.safeParse(change).success).toBe(false);
  });
});

describe('files from the version with Google agents', () => {
  it('still load: the provider choice and Google model fields are dropped', () => {
    const { config, error } = loadConfig(
      write({
        provider: 'antigravity',
        orchestratorModel: 'sonnet',
        antigravityOrchestratorModel: 'gemini-4-neon',
        antigravityOrchestratorEffort: 'low',
        antigravityAgentModel: 'gemini-4-argon',
        antigravityAgentEffort: 'high',
      }),
    );
    expect(error).toBeUndefined();
    expect(config.orchestratorModel).toBe('sonnet');
    expect(
      Object.keys(config).some((k) => /provider|antigravity/.test(k)),
    ).toBe(false);
  });

  it('keeps the Claude login folder inside the app folder', () => {
    expect(claudeDataDir('/Users/me/.claudegentic')).toBe(
      '/Users/me/.claudegentic/claude',
    );
  });
});

describe('model and effort config fields', () => {
  it('loads and validates new model and effort fields while preserving legacy compatibility', () => {
    const file = write({
      orchestratorModel: 'sonnet',
      orchestratorEffort: 'medium',
      agentModel: 'opus',
      agentEffort: 'max',
    });
    const { config, error } = loadConfig(file);
    expect(error).toBeUndefined();
    expect(config.orchestratorEffort).toBe('medium');
    expect(config.agentModel).toBe('opus');
    expect(config.agentEffort).toBe('max');

    expect(modelConfig(config)).toEqual({
      orchestratorModel: 'sonnet',
      orchestratorEffort: 'medium',
      agentModel: 'opus',
      agentEffort: 'max',
    });
  });

  it('rejects ".", "..", leading dots/hyphens, and unknown effort levels', () => {
    for (const badModel of ['.', '..', '.hidden', '-flag', 'bad model!']) {
      expect(
        loadConfig(write({ orchestratorModel: badModel })).error,
      ).toContain('orchestratorModel');
      expect(loadConfig(write({ agentModel: badModel })).error).toContain(
        'agentModel',
      );
      expect(
        SettingsUpdateSchema.safeParse({ orchestratorModel: badModel }).success,
      ).toBe(false);
    }
    expect(loadConfig(write({ orchestratorEffort: 'ultra' })).error).toContain(
      'orchestratorEffort',
    );
    expect(
      SettingsUpdateSchema.safeParse({ agentEffort: 'ultra' }).success,
    ).toBe(false);
  });

  it('maps a Settings change onto the model and effort fields', () => {
    const parsed = SettingsUpdateSchema.parse({
      orchestratorModel: 'opus',
      orchestratorEffort: 'xhigh',
      agentModel: null,
      agentEffort: 'medium',
    });
    expect(applyModelUpdate(parsed)).toEqual({
      orchestratorModel: 'opus',
      orchestratorEffort: 'xhigh',
      agentModel: undefined,
      agentEffort: 'medium',
    });
    // An empty orchestrator model goes back to the default.
    expect(applyModelUpdate({ orchestratorModel: '' })).toEqual({
      orchestratorModel: 'haiku',
    });
  });

  it('keeps backwards compatibility with pre-feature config.json files and rejects privileged/injection inputs', () => {
    // Legacy config using projectsRoot and omitting the model/effort fields.
    const legacy = write({
      projectsRoot: '~/code',
      orchestratorModel: 'sonnet',
      defaultPermissionMode: 'acceptEdits',
    });
    const loaded = loadConfig(legacy);
    expect(loaded.error).toBeUndefined();
    expect(loaded.config.projects).toEqual([]);
    expect(loaded.config.orchestratorEffort).toBeUndefined();
    expect(loaded.config.agentModel).toBeUndefined();
    expect(loaded.config.agentEffort).toBeUndefined();

    // Valid bracketed/dotted/hyphenated model names pass.
    for (const okModel of [
      'claude-sonnet-4-5[1m]',
      'gemini-3.8-flash',
      'gpt-oss-120b-medium',
    ]) {
      expect(
        SettingsUpdateSchema.safeParse({ agentModel: okModel }).success,
      ).toBe(true);
    }

    // Path traversal, whitespace, newlines, slashes, empty effort, and extra keys fail.
    for (const bad of [
      '../opus',
      'foo/bar',
      'foo\\bar',
      'opus\n--dangerously-skip-permissions',
      'has space',
    ]) {
      expect(
        SettingsUpdateSchema.safeParse({ orchestratorModel: bad }).success,
      ).toBe(false);
    }
    expect(
      SettingsUpdateSchema.safeParse({ orchestratorEffort: '' }).success,
    ).toBe(false);
    expect(
      SettingsUpdateSchema.safeParse({
        maxAgents: 2,
        provider: 'antigravity',
      }).success,
    ).toBe(false);
    expect(
      SettingsUpdateSchema.safeParse({
        maxAgents: 2,
        workspace: '/etc',
      }).success,
    ).toBe(false);
    expect(
      SettingsUpdateSchema.safeParse({
        maxAgents: 2,
        defaultPermissionMode: 'bypass',
      }).success,
    ).toBe(false);
  });
});

describe('linkUserClaudeMd', () => {
  function setup() {
    const home = mkdtempSync(path.join(os.tmpdir(), 'vo-claudemd-'));
    mkdirSync(path.join(home, '.claude'));
    const source = path.join(home, '.claude', 'CLAUDE.md');
    const claudeDir = path.join(home, '.claudegentic', 'claude');
    const link = path.join(claudeDir, 'CLAUDE.md');
    return { home, source, claudeDir, link };
  }

  it("links the user's CLAUDE.md into the app's Claude folder, and unlinks it when it is gone", () => {
    const { home, source, claudeDir, link } = setup();
    linkUserClaudeMd(claudeDir, home);
    expect(existsSync(link)).toBe(false);

    writeFileSync(source, 'Never commit to main.');
    linkUserClaudeMd(claudeDir, home);
    expect(readlinkSync(link)).toBe(source);
    expect(readFileSync(link, 'utf8')).toBe('Never commit to main.');
    linkUserClaudeMd(claudeDir, home); // again: no change
    expect(readlinkSync(link)).toBe(source);

    unlinkSync(source);
    linkUserClaudeMd(claudeDir, home);
    expect(() => lstatSync(link)).toThrow();
  });

  it('leaves a CLAUDE.md the user put there, or a link of their own, alone', () => {
    const { home, source, claudeDir, link } = setup();
    writeFileSync(source, 'global');
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(link, 'app only');
    linkUserClaudeMd(claudeDir, home);
    expect(lstatSync(link).isSymbolicLink()).toBe(false);
    expect(readFileSync(link, 'utf8')).toBe('app only');

    unlinkSync(link);
    const mine = path.join(home, 'mine.md');
    writeFileSync(mine, 'mine');
    symlinkSync(mine, link);
    linkUserClaudeMd(claudeDir, home);
    expect(readlinkSync(link)).toBe(mine);
  });
});
