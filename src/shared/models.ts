import {
  EFFORT_LEVELS,
  type EffortLevel,
  type ModelOption,
  type Provider,
} from './types';

export type RawModelInfo = {
  value: string;
  displayName: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: EffortLevel[];
};

export const CLAUDE_FALLBACK_MODELS: ModelOption[] = [
  { id: 'sonnet', name: 'Sonnet', efforts: ['low', 'medium', 'high', 'max'] },
  {
    id: 'opus',
    name: 'Opus',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  { id: 'haiku', name: 'Haiku', efforts: [] },
];

export const ANTIGRAVITY_FALLBACK_MODELS: ModelOption[] = [
  { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', efforts: ['low'] },
  {
    id: 'gemini-4-neon',
    name: 'Gemini 4 Neon',
    efforts: ['low', 'medium', 'high', 'xhigh'],
  },
  {
    id: 'gemini-4-argon',
    name: 'Gemini 4 Argon',
    efforts: ['low', 'medium', 'high'],
  },
];

export function fallbackModels(provider: Provider): ModelOption[] {
  return provider === 'antigravity'
    ? ANTIGRAVITY_FALLBACK_MODELS
    : CLAUDE_FALLBACK_MODELS;
}

const EFFORT_SET = new Set<string>(EFFORT_LEVELS);

export function sortEfforts(efforts: Iterable<string>): EffortLevel[] {
  const seen = new Set(efforts);
  return EFFORT_LEVELS.filter((level) => seen.has(level));
}

export function normalizeSupportedModels(
  raw: ReadonlyArray<ModelOption | RawModelInfo>,
): ModelOption[] {
  const out: ModelOption[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    let option: ModelOption;
    if ('id' in item) {
      option = {
        id: item.id,
        name: item.name,
        ...(item.efforts
          ? { efforts: sortEfforts(item.efforts) }
          : { efforts: [] }),
      };
    } else {
      let efforts: EffortLevel[];
      if (item.supportsEffort === false) {
        efforts = [];
      } else if (Array.isArray(item.supportedEffortLevels)) {
        efforts = sortEfforts(
          item.supportedEffortLevels.filter((e) => EFFORT_SET.has(e)),
        );
      } else if (item.supportsEffort) {
        efforts = ['low', 'medium', 'high'];
      } else {
        efforts = [];
      }
      option = {
        id: item.value,
        name: item.displayName || item.value,
        efforts,
      };
    }
    if (!option.id || seen.has(option.id)) continue;
    seen.add(option.id);
    out.push(option);
  }
  return out;
}

export function splitModelAndEffort(id: string): {
  base: string;
  effort?: EffortLevel;
} {
  for (const level of EFFORT_LEVELS) {
    const suffix = `-${level}`;
    if (id.endsWith(suffix) && id.length > suffix.length) {
      return { base: id.slice(0, -suffix.length), effort: level };
    }
  }
  return { base: id };
}

export function findModelOption(
  models: ModelOption[],
  id?: string,
): ModelOption | undefined {
  if (!id) return undefined;
  const exact = models.find((m) => m.id === id);
  if (exact) return exact;
  const { base } = splitModelAndEffort(id);
  if (base !== id) return models.find((m) => m.id === base);
  return undefined;
}

export function supportedEffortsFor(
  models: ModelOption[],
  id?: string,
): EffortLevel[] {
  if (!id) {
    const all = new Set<EffortLevel>();
    for (const model of models) {
      for (const level of model.efforts ?? []) all.add(level);
    }
    return sortEfforts(all);
  }
  return findModelOption(models, id)?.efforts ?? [];
}

export function modelDisplayName(models: ModelOption[], id?: string): string {
  if (!id) return 'Provider default';
  return findModelOption(models, id)?.name ?? id;
}

export function withCurrentModel(
  models: ModelOption[],
  current?: string,
): ModelOption[] {
  if (!current || findModelOption(models, current)) return models;
  return [...models, { id: current, name: current, efforts: [] }];
}

export const EFFORT_LABEL: Record<EffortLevel, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
};
