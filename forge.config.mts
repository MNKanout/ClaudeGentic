import type { ForgeConfig } from '@electron-forge/shared-types';
import { MakerZIP } from '@electron-forge/maker-zip';
import { VitePlugin } from '@electron-forge/plugin-vite';
import { FusesPlugin } from '@electron-forge/plugin-fuses';
import { FuseV1Options, FuseVersion } from '@electron/fuses';
import path from 'node:path';
import { copyRuntimePackages, stageResources } from './scripts/packaging.mjs';

const root = import.meta.dirname;
// voice/ and uv, collected here before packaging (see stageResources).
const resources = path.join(root, 'build-cache', 'resources');

const config: ForgeConfig = {
  packagerConfig: {
    asar: true,
    // The app icon (icon.icns on a Mac); assets/icon.png is its source.
    icon: './assets/icon',
    appBundleId: 'io.github.mnkanout.claudegentic',
    // Next to app.asar, in Resources: the voice code and uv, which cannot
    // run from inside the asar.
    extraResource: [path.join(resources, 'voice'), path.join(resources, 'bin')],
    extendInfo: {
      NSMicrophoneUsageDescription:
        'ClaudeGentic listens when you turn on voice. Speech is turned into text on this Mac.',
      // MLX needs macOS 13.5 or newer on Apple Silicon.
      LSMinimumSystemVersion: '13.5',
    },
  },
  hooks: {
    // Package and make only: `npm start` never touches the network.
    prePackage: async () => {
      await stageResources(root, resources);
    },
    // The Vite plugin copies only the build output, so the packages the main
    // process loads at runtime are added here.
    packageAfterCopy: async (_config, buildPath) => {
      copyRuntimePackages(buildPath, root);
    },
  },
  rebuildConfig: {},
  // The app runs on macOS only (MLX needs Apple Silicon), so it is packaged
  // as a zip of the .app.
  makers: [new MakerZIP({}, ['darwin'])],
  plugins: [
    new VitePlugin({
      // `build` can specify multiple entry builds, which can be Main process, Preload scripts, Worker process, etc.
      // If you are familiar with Vite configuration, it will look really familiar.
      build: [
        {
          // `entry` is just an alias for `build.lib.entry` in the corresponding file of `config`.
          entry: 'src/main.ts',
          config: 'vite.main.config.mts',
          target: 'main',
        },
        {
          entry: 'src/preload.ts',
          config: 'vite.preload.config.mts',
          target: 'preload',
        },
      ],
      renderer: [
        {
          name: 'main_window',
          config: 'vite.renderer.config.mts',
        },
      ],
    }),
    // Fuses are used to enable/disable various Electron functionality
    // at package time, before code signing the application
    new FusesPlugin({
      version: FuseVersion.V1,
      [FuseV1Options.RunAsNode]: false,
      [FuseV1Options.EnableCookieEncryption]: true,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
      [FuseV1Options.OnlyLoadAppFromAsar]: true,
    }),
  ],
};

export default config;
