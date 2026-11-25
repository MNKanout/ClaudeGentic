import { describe, expect, it } from 'vitest';
import {
  CLAUDE_FALLBACK_MODELS,
  findModelOption,
  modelDisplayName,
  modelLabel,
  normalizeSupportedModels,
  splitModelAndEffort,
  supportedEffortsFor,
  withCurrentModel,
} from './models';

describe('models helpers', () => {
  it('normalizes Claude SDK ModelInfo and ModelOption arrays', () => {
    const normalized = normalizeSupportedModels([
      {
        value: 'sonnet',
        displayName: 'Sonnet',
        supportsEffort: true,
        supportedEffortLevels: ['high', 'low', 'max', 'medium'],
      },
      {
        value: 'haiku',
        displayName: 'Haiku',
        supportsEffort: false,
      },
      {
        id: 'gemini-4-neon',
        name: 'Gemini 4 Neon',
        efforts: ['xhigh', 'low'],
      },
    ]);
    expect(normalized).toEqual([
      {
        id: 'sonnet',
        name: 'Sonnet',
        efforts: ['low', 'medium', 'high', 'max'],
      },
      { id: 'haiku', name: 'Haiku', efforts: [] },
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'xhigh'] },
    ]);
  });

  // Claude Code turns Auto off on a model that can't run it.
  it('keeps whether a model can run Auto, and marks one that can’t in Auto', () => {
    const [haiku, sonnet, opus] = normalizeSupportedModels([
      { value: 'haiku', displayName: 'Haiku', supportsAutoMode: false },
      { value: 'sonnet', displayName: 'Sonnet', supportsAutoMode: true },
      { value: 'opus', displayName: 'Opus' },
    ]);
    expect(haiku.supportsAutoMode).toBe(false);
    expect(sonnet.supportsAutoMode).toBe(true);
    expect(opus).not.toHaveProperty('supportsAutoMode');
    expect(normalizeSupportedModels([haiku])[0].supportsAutoMode).toBe(false);
    expect(modelLabel(haiku, 'auto')).toBe('Haiku (no Auto)');
    expect(modelLabel(haiku, 'manual')).toBe('Haiku');
    expect(modelLabel(haiku)).toBe('Haiku');
    expect(modelLabel(opus, 'auto')).toBe('Opus');
  });

  it('splits combined Antigravity model+effort slugs', () => {
    expect(splitModelAndEffort('gemini-3.8-flash-low')).toEqual({
      base: 'gemini-3.8-flash',
      effort: 'low',
    });
    expect(splitModelAndEffort('gemini-pro-orchestrator-neon')).toEqual({
      base: 'gemini-pro-orchestrator-neon',
    });
  });

  it('resolves efforts per model and falls back cleanly for the default model', () => {
    expect(supportedEffortsFor(CLAUDE_FALLBACK_MODELS, 'haiku')).toEqual([]);
    expect(supportedEffortsFor(CLAUDE_FALLBACK_MODELS, 'opus')).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
    expect(supportedEffortsFor(CLAUDE_FALLBACK_MODELS, undefined)).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
    expect(
      findModelOption(
        [
          {
            id: 'gemini-3.8-flash',
            name: 'Gemini 3.8 Flash',
            efforts: ['low'],
          },
        ],
        'gemini-3.8-flash-low',
      )?.id,
    ).toBe('gemini-3.8-flash');
    expect(modelDisplayName(CLAUDE_FALLBACK_MODELS, undefined)).toBe('Default');
    expect(modelDisplayName(CLAUDE_FALLBACK_MODELS, 'sonnet')).toBe('Sonnet');
    // A full id the list doesn't have, as people say it.
    expect(modelDisplayName([], 'claude-opus-5-5')).toBe('Opus 5.5');
    expect(modelDisplayName([], 'claude-fable-5-2[1m]')).toBe('Fable 5.2 (1M)');
    expect(modelDisplayName([], 'claude-haiku-5-5-20261001')).toBe('Haiku 5.5');
    expect(modelDisplayName([], 'some-other-model')).toBe('some-other-model');
    expect(
      withCurrentModel(CLAUDE_FALLBACK_MODELS, 'claude-custom-1').at(-1),
    ).toEqual({
      id: 'claude-custom-1',
      name: 'claude-custom-1',
      efforts: [],
    });
  });

  it('handles edge cases in normalizeSupportedModels, splitModelAndEffort, and findModelOption', () => {
    // Deduplicates, skips empty IDs, filters unknown efforts, sorts canonically,
    // and honors supportsEffort=false even if supportedEffortLevels is present.
    expect(
      normalizeSupportedModels([
        { value: '', displayName: 'Empty' },
        { id: '', name: 'Empty Option' },
        {
          value: 'm1',
          displayName: '',
          supportsEffort: true,
        },
        {
          value: 'm1',
          displayName: 'Duplicate m1',
          supportsEffort: false,
        },
        {
          value: 'm2',
          displayName: 'M2',
          supportsEffort: false,
          supportedEffortLevels: ['high'],
        },
        {
          value: 'm3',
          displayName: 'M3',
          supportedEffortLevels: ['max', 'unknown' as never, 'xhigh', 'low'],
        },
        { id: 'm4', name: 'M4' },
      ]),
    ).toEqual([
      { id: 'm1', name: 'm1', efforts: ['low', 'medium', 'high'] },
      { id: 'm2', name: 'M2', efforts: [] },
      { id: 'm3', name: 'M3', efforts: ['low', 'xhigh', 'max'] },
      { id: 'm4', name: 'M4', efforts: [] },
    ]);

    // Dash-heavy model slugs: xhigh must not match -high, and bare '-low' is not split.
    expect(splitModelAndEffort('gemini-4-neon-xhigh')).toEqual({
      base: 'gemini-4-neon',
      effort: 'xhigh',
    });
    expect(splitModelAndEffort('claude-opus-5-5-high')).toEqual({
      base: 'claude-opus-5-5',
      effort: 'high',
    });
    expect(splitModelAndEffort('gpt-oss-120b-medium')).toEqual({
      base: 'gpt-oss-120b',
      effort: 'medium',
    });
    expect(splitModelAndEffort('-low')).toEqual({ base: '-low' });
    expect(splitModelAndEffort('low')).toEqual({ base: 'low' });

    // Exact match wins over suffix split when a fixed model itself ends with -medium.
    const mixed = [
      { id: 'gpt-oss-120b-medium', name: 'GPT OSS 120B Medium', efforts: [] },
      {
        id: 'gemini-4-neon',
        name: 'Gemini 4 Neon',
        efforts: ['low', 'xhigh'] as ('low' | 'xhigh')[],
      },
    ];
    expect(findModelOption(mixed, 'gpt-oss-120b-medium')?.id).toBe(
      'gpt-oss-120b-medium',
    );
    expect(findModelOption(mixed, 'gemini-4-neon-xhigh')?.id).toBe(
      'gemini-4-neon',
    );
    expect(withCurrentModel(mixed, 'gemini-4-neon-xhigh')).toHaveLength(2);
    expect(supportedEffortsFor(mixed, 'unknown-model')).toEqual([]);
  });
});
