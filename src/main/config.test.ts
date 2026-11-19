import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, expandHome, loadConfig } from './config';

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
      projectsRoot: '~/dev',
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
