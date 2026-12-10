// Where the packaged app finds what it ships, and where it may write. The
// .app bundle is read-only, so the Python environment and its bytecode cache
// live in the app's data folder instead.
import path from 'node:path';

export type PackagedLocations = {
  voiceDir: string;
  // Only a packaged app carries uv and needs the writable folders.
  bundledUv?: string;
  voiceEnv: Record<string, string>;
};

export function voiceLocations(opts: {
  packaged: boolean;
  appPath: string;
  resourcesPath: string;
  userData: string;
}): PackagedLocations {
  if (!opts.packaged)
    return { voiceDir: path.join(opts.appPath, 'voice'), voiceEnv: {} };
  return {
    voiceDir: path.join(opts.resourcesPath, 'voice'),
    bundledUv: path.join(opts.resourcesPath, 'bin', 'uv'),
    voiceEnv: {
      UV_PROJECT_ENVIRONMENT: path.join(opts.userData, 'voice-env'),
      PYTHONPYCACHEPREFIX: path.join(opts.userData, 'pycache'),
      // Tells the voice process there is no terminal to point the user at.
      VO_PACKAGED: '1',
    },
  };
}
