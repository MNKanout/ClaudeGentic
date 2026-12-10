import { describe, expect, it } from 'vitest';
import { voiceLocations } from './packagedPaths';

const base = {
  appPath: '/repo',
  resourcesPath: '/Applications/ClaudeGentic.app/Contents/Resources',
  userData: '/Users/u/Library/Application Support/ClaudeGentic',
};

describe('voiceLocations', () => {
  it('uses the source folder and no extras in development', () => {
    expect(voiceLocations({ ...base, packaged: false })).toEqual({
      voiceDir: '/repo/voice',
      voiceEnv: {},
    });
  });

  it('uses Resources and a writable environment when packaged', () => {
    expect(voiceLocations({ ...base, packaged: true })).toEqual({
      voiceDir: `${base.resourcesPath}/voice`,
      bundledUv: `${base.resourcesPath}/bin/uv`,
      voiceEnv: {
        UV_PROJECT_ENVIRONMENT: `${base.userData}/voice-env`,
        PYTHONPYCACHEPREFIX: `${base.userData}/pycache`,
        VO_PACKAGED: '1',
      },
    });
  });
});
