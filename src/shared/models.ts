import { EFFORT_LEVELS, type EffortLevel, type ModelOption } from './types';

export type RawModelInfo = {
  value: string;
  displayName: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: EffortLevel[];
  supportsAutoMode?: boolean;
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

// The models offered before the SDK has answered with its own list.
export function fallbackModels(): ModelOption[] {
  return CLAUDE_FALLBACK_MODELS;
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
    const auto =
      typeof item.supportsAutoMode === 'boolean'
        ? { supportsAutoMode: item.supportsAutoMode }
        : {};
    if ('id' in item) {
      option = {
        id: item.id,
        name: item.name,
        ...(item.efforts
          ? { efforts: sortEfforts(item.efforts) }
          : { efforts: [] }),
        ...auto,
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
        ...auto,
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

// A model's name in an agent's model picker. In Auto, one that can't run
// Auto says so: Claude Code would turn Auto off on it.
export function modelLabel(model: ModelOption, mode?: string): string {
  return mode === 'auto' && model.supportsAutoMode === false
    ? `${model.name} (no Auto)`
    : model.name;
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
  if (!id) return 'Default';
  return findModelOption(models, id)?.name ?? readableModelId(id);
}

// A full model id the list doesn't name, read the way people say it:
// "claude-opus-5-5" is "Opus 5.5", "claude-fable-5-2[1m]" "Fable 5.2 (1M)".
export function readableModelId(id: string): string {
  const match =
    /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(\[1m\])?$/i.exec(id);
  if (!match) return id;
  const [, family, major, minor, long] = match;
  const name = family.charAt(0).toUpperCase() + family.slice(1).toLowerCase();
  return `${name} ${major}${minor ? `.${minor}` : ''}${long ? ' (1M)' : ''}`;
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
