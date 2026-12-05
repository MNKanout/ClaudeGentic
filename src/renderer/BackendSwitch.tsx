// The Claude | Local switch at the top of the sidebar: what everything runs
// on. Local runs the orchestrator, the spoken summaries and every agent on
// one model served by LM Studio on this Mac. A switch (or another local
// model) starts everything again, so it asks first: running agents stop.
import { useEffect, useState } from 'react';
import type { Backend, LocalModelInfo } from '../shared/types';
import { Dropdown } from './Dropdown';
import { Segmented } from './Segmented';

// The smallest context Claude Code fits in (LOCAL_MIN_CONTEXT in sdk.ts).
const MIN_CONTEXT = 65_536;

const BACKEND_OPTIONS = [
  { value: 'claude', label: 'Claude' },
  { value: 'local', label: 'Local' },
] as const;

type Pending = { backend: Backend; model?: string };

export function BackendSwitch({
  backend,
  localModel,
}: {
  backend: Backend;
  localModel?: string;
}) {
  // A switch the user picked, waiting for them to confirm it.
  const [pending, setPending] = useState<Pending>();
  const [models, setModels] = useState<LocalModelInfo[]>();
  const [problem, setProblem] = useState<string>();
  const shown = pending?.backend ?? backend;

  // LM Studio's models, asked again each time the local picker shows.
  useEffect(() => {
    if (shown !== 'local') return;
    let current = true;
    window.api
      .listLocalModels()
      .then((answer) => {
        if (!current) return;
        setModels('models' in answer ? answer.models : []);
        setProblem('error' in answer ? answer.error : undefined);
      })
      .catch(() => {
        if (current) setModels([]);
      });
    return () => {
      current = false;
    };
  }, [shown]);

  const pickBackend = (next: Backend) => {
    setProblem(undefined);
    if (next === backend) setPending(undefined);
    else
      setPending({
        backend: next,
        model: next === 'local' ? localModel : undefined,
      });
  };

  const pickModel = (model: string) => {
    setProblem(undefined);
    if (backend === 'local' && model === localModel) setPending(undefined);
    else setPending({ backend: 'local', model });
  };

  const confirm = () => {
    if (!pending) return;
    window.api
      .setBackend(pending.backend, pending.model)
      .then((answer) => {
        if (answer.error) setProblem(answer.error);
        else setPending(undefined);
      })
      .catch((err: unknown) => setProblem(String(err)));
  };

  const listed = models ?? [];
  const chosen = shown === 'local' ? (pending?.model ?? localModel) : undefined;
  const ids = listed.map((m) => m.id);
  const options = [
    ...(chosen ? [] : [{ value: '', label: 'Pick a model' }]),
    ...(chosen && !ids.includes(chosen)
      ? [{ value: chosen, label: chosen }]
      : []),
    ...listed.map((m) => ({ value: m.id, label: modelLabel(m) })),
  ];
  const info = listed.find((m) => m.id === chosen);
  const notReady = info ? readiness(info) : undefined;

  return (
    <div className="backend-switch" data-testid="backend-switch">
      <Segmented
        label="What everything runs on"
        options={BACKEND_OPTIONS}
        value={shown}
        onChange={pickBackend}
        testId="backend"
      />
      {shown === 'local' && (
        <Dropdown
          size="sm"
          label="Local model"
          value={chosen ?? ''}
          options={options}
          onChange={(value) => value && pickModel(value)}
          testId="local-model"
        />
      )}
      {pending && (pending.backend === 'claude' || pending.model) && (
        <div className="confirm" data-testid="backend-confirm">
          <p>
            {pending.backend === 'local'
              ? `Everything starts again on Local · ${pending.model}: running agents stop.`
              : 'Everything starts again on Claude: running agents stop.'}
          </p>
          {pending.backend === 'local' && notReady && <p>{notReady}</p>}
          <div className="confirm-actions">
            <button
              type="button"
              className="danger"
              onClick={confirm}
              data-testid="backend-yes"
            >
              Switch
            </button>
            <button
              type="button"
              className="secondary-button"
              onClick={() => {
                setPending(undefined);
                setProblem(undefined);
              }}
              data-testid="backend-cancel"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      {problem && shown === 'local' && (
        <p className="backend-problem" role="alert">
          {problem}
        </p>
      )}
    </div>
  );
}

// "qwen/qwen3.5-2b · loaded, 64k" in the menu.
function modelLabel(model: LocalModelInfo): string {
  if (model.loaded === undefined) return model.id;
  if (!model.loaded) return `${model.id} · not loaded`;
  return model.context
    ? `${model.id} · loaded, ${Math.round(model.context / 1024)}k`
    : `${model.id} · loaded`;
}

// Why a model isn't ready to switch to, as LM Studio says.
function readiness(model: LocalModelInfo): string | undefined {
  if (model.loaded === false)
    return `Load it in LM Studio first, with a context of ${MIN_CONTEXT} or more: loaded on its own it gets a context too small for Claude Code.`;
  if (model.context !== undefined && model.context < MIN_CONTEXT)
    return `It is loaded with a context of ${model.context}: load it again in LM Studio with ${MIN_CONTEXT} or more.`;
  return undefined;
}
