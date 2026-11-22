import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CONFIG,
  KOKORO_VOICES,
  SettingsUpdateSchema,
  antigravityDataDir,
  claudeDataDir,
  expandHome,
  loadConfig,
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
      antigravityOrchestratorModel: 'gemini-3.8-flash',
      defaultPermissionMode: 'manual',
      workspace: '~/dev',
      maxAgents: 4,
      projects: {},
      kokoroVoice: 'af_heart',
      whisperModel: 'mlx-community/whisper-large-v3-turbo',
    });
  });

  it('reads a valid file and fills in missing fields', () => {
    const file = write({
      orchestratorModel: 'sonnet',
      projects: { billing: { permissionMode: 'bypass' } },
    });
    expect(loadConfig(file)).toEqual({
      config: {
        ...DEFAULT_CONFIG,
        orchestratorModel: 'sonnet',
        projects: { billing: { permissionMode: 'bypass' } },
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
      { projects: { a: { permissionMode: 'yolo' } } },
      'projects.a.permissionMode',
    ],
    ['an unknown voice', { kokoroVoice: 'zz_nobody' }, 'kokoroVoice'],
    [
      'another Whisper model',
      { whisperModel: 'openai/whisper-tiny' },
      'whisperModel',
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
        projects: { billing: { permissionMode: 'bypass' } },
        kokoroVoice: 'nobody',
      }),
    );
    expect(error).toContain('kokoroVoice');
    expect(config.projects).toEqual({});
  });

  it.each([
    ['null', 'null'],
    ['a string', '"manual"'],
    ['a project without a mode', { projects: { billing: {} } }],
    [
      'a project with extra fields',
      { projects: { billing: { permissionMode: 'auto', note: 1 } } },
    ],
    ['an empty project name', { projects: { '': { permissionMode: 'auto' } } }],
    ['an empty projects root', { projectsRoot: '' }],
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

  it('a "__proto__" project entry gives no mode to every other project', () => {
    const file = write(
      '{"projects": {"__proto__": {"permissionMode": "bypass"}}}',
    );
    const { config } = loadConfig(file);
    expect(Object.entries(config.projects)).toEqual([]);
    expect(Object.getPrototypeOf(config.projects)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).permissionMode).toBeUndefined();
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
    [{ projects: { billing: { permissionMode: 'bypass' } } }],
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

describe('workspace', () => {
  it('reads an older file that still calls it projectsRoot', () => {
    const file = write({ projectsRoot: '~/code' });
    expect(loadConfig(file)).toEqual({
      config: { ...DEFAULT_CONFIG, workspace: '~/code' },
    });
  });

  it('refuses a file that sets both names', () => {
    const file = write({ projectsRoot: '~/code', workspace: '~/dev' });
    expect(loadConfig(file).error).toContain('projectsRoot');
  });

  it('is not something the Settings panel can send', () => {
    expect(SettingsUpdateSchema.safeParse({ workspace: '/' }).success).toBe(
      false,
    );
  });
});

describe('provider config and data dirs', () => {
  it('accepts claude or antigravity provider and rejects unknown ones', () => {
    expect(loadConfig(write({ provider: 'claude' })).config.provider).toBe(
      'claude',
    );
    expect(loadConfig(write({ provider: 'antigravity' })).config.provider).toBe(
      'antigravity',
    );
    expect(loadConfig(write({ provider: 'openai' })).error).toContain(
      'provider',
    );
  });

  it('validates antigravityOrchestratorModel', () => {
    expect(
      loadConfig(write({ antigravityOrchestratorModel: 'gemini-3.8-pro' }))
        .config.antigravityOrchestratorModel,
    ).toBe('gemini-3.8-pro');
    expect(
      loadConfig(write({ antigravityOrchestratorModel: 'bad model!' })).error,
    ).toContain('antigravityOrchestratorModel');
  });

  it('computes standalone claude and antigravity data directories inside appDir', () => {
    expect(claudeDataDir('/tmp/vo-app')).toBe(
      path.join('/tmp/vo-app', 'claude'),
    );
    expect(antigravityDataDir('/tmp/vo-app')).toBe(
      path.join('/tmp/vo-app', 'antigravity'),
    );
  });

  it('loads legacy config files without provider or antigravityOrchestratorModel and roundtrips provider', () => {
    const legacy = loadConfig(write({ orchestratorModel: 'sonnet' }));
    expect(legacy.error).toBeUndefined();
    expect(legacy.config.provider).toBeUndefined();
    expect(legacy.config.antigravityOrchestratorModel).toBe('gemini-3.8-flash');

    const file = tempFile();
    saveConfig({ ...DEFAULT_CONFIG, provider: 'antigravity' }, file);
    expect(loadConfig(file).config.provider).toBe('antigravity');

    expect(loadConfig(write({ provider: null })).error).toContain('provider');
  });
});
