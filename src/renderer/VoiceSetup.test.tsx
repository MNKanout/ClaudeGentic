import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { VoiceSetupState } from '../shared/types';
import { Settings } from './Settings';
import { VoiceSetup, formatBytes, setupPercent } from './VoiceSetup';

const render = (setup: VoiceSetupState) =>
  renderToStaticMarkup(<VoiceSetup setup={setup} />);

describe('VoiceSetup', () => {
  it('asks first: what it needs, what happens without it, and the two choices', () => {
    const html = render({
      status: 'needed',
      total: 2_850_786_604,
      freeBytes: 120e9,
    });
    expect(html).toContain('data-testid="voice-setup"');
    expect(html).toContain('Set up voice');
    expect(html).toContain(
      'about 4 GB of disk space (2.9 GB of models and 1.3 GB of voice packages)',
    );
    expect(html).toContain('voice mode isn&#x27;t available');
    expect(html).toContain('data-testid="voice-setup-download"');
    expect(html).toContain('data-testid="voice-setup-later"');
    expect(html).toContain('120.0 GB of disk space is free');
    expect(html).not.toContain('may not fit');
    expect(html).not.toContain('voice-setup-progress');
    expect(html).not.toContain('voice-setup-error');
  });

  it('shows Whisper its own, smaller size', () => {
    const html = render({ status: 'needed', total: 1_955_722_221 });
    expect(html).toContain(
      'about 3 GB of disk space (2.0 GB of models and 1.3 GB of voice packages)',
    );
  });

  it('warns about low disk space and still offers Download', () => {
    const html = render({ status: 'needed', freeBytes: 3.2e9 });
    expect(html).toContain('Only 3.2 GB of disk space is free');
    expect(html).toContain('voice-setup-low');
    expect(html).toContain('data-testid="voice-setup-download"');
  });

  it('says nothing about space when it could not be read', () => {
    expect(render({ status: 'needed' })).not.toContain('voice-setup-space');
  });

  it('shows an indeterminate bar while installing packages, with Cancel only', () => {
    const html = render({
      status: 'running',
      step: 'packages',
      text: 'Installing Python and voice packages…',
      total: 2_850_786_604,
    });
    expect(html).toContain('data-testid="voice-setup-progress"');
    expect(html).toContain('Installing Python and voice packages…');
    expect(html).toContain('indeterminate');
    expect(html).not.toContain('aria-valuenow');
    expect(html).toContain('data-testid="voice-setup-cancel"');
    expect(html).not.toContain('voice-setup-download');
    expect(html).not.toContain('voice-setup-later');
  });

  it('shows bytes and percent for the model download', () => {
    const html = render({
      status: 'running',
      step: 'models',
      text: 'Downloading speech models…',
      bytes: 1_425_393_302,
      total: 2_850_786_604,
    });
    expect(html).toContain('Downloading speech models…');
    expect(html).toContain('aria-valuenow="50"');
    expect(html).toContain('1.4 GB of 2.9 GB (50%)');
    expect(html).toContain('width:50%');
    expect(html).not.toContain('indeterminate');
  });

  it('shows the error with Retry and Not now', () => {
    const html = render({
      status: 'error',
      text: 'Downloading the speech models failed: offline',
    });
    expect(html).toContain('role="alert"');
    expect(html).toContain('data-testid="voice-setup-error"');
    expect(html).toContain('Downloading the speech models failed: offline');
    expect(html).toContain('data-testid="voice-setup-retry"');
    expect(html).toContain('data-testid="voice-setup-later"');
    expect(html).not.toContain('voice-setup-download');
  });
});

describe('formatBytes and setupPercent', () => {
  it('uses decimal units', () => {
    expect(formatBytes(2_850_786_604)).toBe('2.9 GB');
    expect(formatBytes(341_742_463)).toBe('342 MB');
  });

  it('is only defined for the model step, and never above 100', () => {
    expect(
      setupPercent({ status: 'running', step: 'packages' }),
    ).toBeUndefined();
    expect(
      setupPercent({ status: 'running', step: 'models', bytes: 5, total: 4 }),
    ).toBe(100);
    expect(
      setupPercent({ status: 'running', step: 'models', bytes: 0, total: 10 }),
    ).toBe(0);
  });
});

describe('Settings, Voice setup row', () => {
  const row = (voiceSetup: VoiceSetupState) =>
    renderToStaticMarkup(
      <Settings
        auth={{ status: 'signed-in' }}
        settings={{
          theme: 'system',
          uiScale: 1,
          speechToText: 'parakeet',
          maxAgents: 4,
          orchestratorModel: 'haiku',
        }}
        globalMode="manual"
        availableModels={[]}
        voiceSetup={voiceSetup}
      />,
    );

  it('says Ready, with a Repair button', () => {
    const html = row({ status: 'ready' });
    expect(html).toContain('data-testid="voice-setup-status">Ready<');
    expect(html).toContain('data-testid="voice-setup-repair"');
    expect(html).toContain('>Repair<');
    expect(html).not.toContain('voice-setup-start');
  });

  it('offers Set up voice when it is not set up or failed', () => {
    for (const status of ['needed', 'error'] as const)
      expect(row({ status })).toContain('data-testid="voice-setup-start"');
    expect(row({ status: 'needed' })).toContain('>Not set up<');
  });

  it('shows the download percent while it runs', () => {
    const html = row({
      status: 'running',
      step: 'models',
      bytes: 25,
      total: 100,
    });
    expect(html).toContain('>Downloading 25%<');
    expect(html).not.toContain('voice-setup-start');
  });
});
