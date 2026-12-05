// The local models (LM Studio, on this Mac) in an agent's Model menu: on
// the card and in the chat bar. Picking one puts the agent's project on it;
// picking a Claude model on a local agent puts it back on the Max plan.
// Either way the agent stops, and its next message starts it fresh.
import { useEffect, useState } from 'react';
import type { AgentView } from '../shared/types';
import type { DropdownOption } from './Dropdown';

// A local model's value in the menu, apart from Claude's model ids.
export const LOCAL_PREFIX = 'local:';

export const localValue = (model: string) => `${LOCAL_PREFIX}${model}`;
export const localLabel = (model: string) => `Local · ${model}`;

// What LM Studio lists, asked again each time `enabled` turns on (the menu
// is shown). Empty while LM Studio isn't running.
export function useLocalModels(enabled: boolean): string[] {
  const [models, setModels] = useState<string[]>([]);
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    window.api
      .listLocalModels()
      .then((answer) => {
        if (current) setModels('models' in answer ? answer.models : []);
      })
      .catch(() => {
        if (current) setModels([]);
      });
    return () => {
      current = false;
    };
  }, [enabled]);
  return models;
}

// The local models as menu options, the agent's own one included even when
// LM Studio isn't running.
export function localOptions(
  models: string[],
  current?: string,
): DropdownOption[] {
  const all =
    current && !models.includes(current) ? [current, ...models] : models;
  return all.map((model) => ({
    value: localValue(model),
    label: localLabel(model),
  }));
}

// Handles a pick that crosses between a local model and Claude, and says
// whether it did; any other pick is the caller's (a Claude model switch).
// `inherit`: the menu's "Default" value.
export function pickLocal(
  agent: AgentView,
  value: string,
  inherit: string,
): boolean {
  if (value.startsWith(LOCAL_PREFIX)) {
    const model = value.slice(LOCAL_PREFIX.length);
    if (model !== agent.local) window.api.setLocalModel(agent.id, model);
    return true;
  }
  if (!agent.local) return false;
  window.api.setLocalModel(
    agent.id,
    null,
    value === inherit ? undefined : value,
  );
  return true;
}
