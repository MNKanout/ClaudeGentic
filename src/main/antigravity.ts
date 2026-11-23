// Antigravity ACP adapter implementing the same `QueryFn` interface as the
// Claude Agent SDK, so Orchestrator and AgentManager work identically with
// either provider while preserving every security and billing invariant.
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type {
  AccountInfo,
  Options,
  PermissionMode,
  SDKMessage,
} from '@anthropic-ai/claude-agent-sdk';
import {
  EFFORT_LEVELS,
  type EffortLevel,
  type ModelOption,
} from '../shared/types';
import { sortEfforts, splitModelAndEffort } from '../shared/models';
import { AcpClient, AcpRpcError, type SpawnFn } from './acp';
import type { QueryFn } from './agentManager';
import {
  AGY_APP_DATA_DIR,
  antigravityPaidSettings,
  cleanAgyEnv,
  findBinary,
} from './auth';
import { leavesDir, touchesDir } from './permissions';
import { TOOL_NAMES, TOOL_SERVER } from './tools';

export type AntigravityConfig = {
  antigravityDir: string;
  mcpServer?: { url: string; secret: string };
  binaryPath?: string;
  spawnFn?: SpawnFn;
  protectedDir?: string;
};

type AcpToolCall = {
  toolCallId?: string;
  title?: string;
  kind?: string;
  toolName?: string;
  name?: string;
  rawInput?: Record<string, unknown>;
  args?: Record<string, unknown>;
};

type AcpPermissionOption = {
  optionId: string;
  name?: string;
  kind?: string;
};

type AcpConfigOptionEntry = {
  value?: string;
  name?: string;
};

type AcpConfigOption = {
  id?: string;
  currentValue?: string;
  options?: AcpConfigOptionEntry[];
};

type AcpAvailableModel =
  | string
  | {
      modelId?: string;
      id?: string;
      value?: string;
      name?: string;
      displayName?: string;
    };

const EFFORT_SET = new Set<string>(EFFORT_LEVELS);

// Build normalized ModelOption[] from ACP session/new configOptions and
// models.availableModels. Per-model efforts are derived from combined slugs
// in availableModels (e.g. "gemini-4-neon-high" -> "gemini-4-neon" + "high").
export function parseAcpModels(
  configOptions?: AcpConfigOption[],
  availableModels?: AcpAvailableModel[],
): ModelOption[] {
  const availableList: { id: string; name?: string }[] = [];
  for (const item of availableModels ?? []) {
    if (typeof item === 'string') {
      if (item) availableList.push({ id: item });
    } else if (item && typeof item === 'object') {
      const id = item.modelId ?? item.id ?? item.value;
      if (id) availableList.push({ id, name: item.name ?? item.displayName });
    }
  }
  const availableIds = availableList.map((m) => m.id);

  const modelConfig = configOptions?.find((c) => c.id === 'model');
  const thoughtConfig = configOptions?.find((c) => c.id === 'thought_level');
  if (modelConfig?.options?.length) {
    const out: ModelOption[] = [];
    for (const opt of modelConfig.options) {
      if (!opt.value) continue;
      let efforts: EffortLevel[];
      if (availableIds.length > 0) {
        const prefix = `${opt.value}-`;
        const matched: string[] = [];
        for (const slug of availableIds) {
          if (!slug.startsWith(prefix)) continue;
          const suffix = slug.slice(prefix.length);
          if (EFFORT_SET.has(suffix)) matched.push(suffix);
        }
        efforts = sortEfforts(matched);
      } else if (thoughtConfig?.options?.length) {
        efforts = sortEfforts(
          thoughtConfig.options
            .map((o) => o.value)
            .filter(
              (v): v is string => typeof v === 'string' && EFFORT_SET.has(v),
            ),
        );
      } else {
        efforts = [];
      }
      out.push({
        id: opt.value,
        name: opt.name || opt.value,
        efforts,
      });
    }
    return out;
  }

  if (availableList.length > 0) {
    const grouped = new Map<
      string,
      { name: string; efforts: Set<EffortLevel> }
    >();
    for (const item of availableList) {
      const { base, effort } = splitModelAndEffort(item.id);
      let entry = grouped.get(base);
      if (!entry) {
        entry = { name: item.name || base, efforts: new Set() };
        grouped.set(base, entry);
      }
      if (effort) entry.efforts.add(effort);
    }
    return [...grouped.entries()].map(([id, info]) => ({
      id,
      name: info.name,
      efforts: sortEfforts(info.efforts),
    }));
  }

  return [];
}

function resolveAcpModel(
  requested: string,
  configOptions: AcpConfigOption[],
): { model: string; impliedEffort?: EffortLevel } {
  const modelOpt = configOptions.find((c) => c.id === 'model');
  const values = modelOpt?.options?.map((o) => o.value).filter(Boolean) ?? [];
  if (values.length > 0 && !values.includes(requested)) {
    const { base, effort } = splitModelAndEffort(requested);
    if (effort && values.includes(base)) {
      return { model: base, impliedEffort: effort };
    }
  }
  return { model: requested };
}

const ORCHESTRATOR_AGENT_NAME = 'vo-orchestrator';
const ORCHESTRATOR_AGENT_MD = `---
name: vo-orchestrator
description: Fast voice orchestrator with MCP tools only.
tools: []
---
You are a concise voice orchestrator. Use only the attached orchestrator MCP tools.
`;

const ORCHESTRATOR_ALLOWED = new Set(TOOL_NAMES);
const FORBIDDEN_ORCHESTRATOR_KINDS = new Set([
  'execute',
  'edit',
  'read',
  'delete',
  'move',
  'search',
  'fetch',
]);
const SHELL_OR_FILE_INPUT_KEYS = [
  'CommandLine',
  'command',
  'TargetFile',
  'AbsolutePath',
  'file_path',
  'notebook_path',
  'Path',
  'FilePath',
  'path',
  'Cwd',
  'cwd',
  'DirectoryPath',
  'SearchDirectory',
  'SearchPath',
];

export function isOrchestratorTool(rawName: string): boolean {
  // agy acp prefixes MCP tools with single underscores (`mcp_orchestrator_list_projects`),
  // while other ACP/MCP clients may use double underscores (`mcp__orchestrator__list_projects`),
  // `orchestrator__`, `orchestrator/`, `orchestrator:`, or the bare tool name.
  const match =
    /^(?:(?:mcp_{1,2})?orchestrator(?:_{1,2}|\/|:))?([a-z_]+)$/.exec(
      rawName.trim(),
    );
  return Boolean(match && ORCHESTRATOR_ALLOWED.has(match[1]));
}

// Normalize Antigravity tool names and argument keys to the conventions used by
// permissions.ts (leavesDir, touchesDir, describeRequest) and AgentManager
// (describeTool, fullInput).
export function normalizeAntigravityTool(
  rawName: string,
  rawInput: Record<string, unknown> = {},
): { name: string; input: Record<string, unknown> } {
  const key = rawName.trim().toLowerCase();
  const input: Record<string, unknown> = { ...rawInput };

  if (
    typeof input.CommandLine === 'string' &&
    typeof input.command !== 'string'
  ) {
    input.command = input.CommandLine;
  }
  if (typeof input.Cwd === 'string' && typeof input.cwd !== 'string') {
    input.cwd = input.Cwd;
  }
  for (const fileKey of ['TargetFile', 'AbsolutePath', 'FilePath']) {
    if (
      typeof input[fileKey] === 'string' &&
      typeof input.file_path !== 'string'
    ) {
      input.file_path = input[fileKey];
    }
  }
  for (const dirKey of [
    'DirectoryPath',
    'SearchDirectory',
    'SearchPath',
    'Path',
  ]) {
    if (typeof input[dirKey] === 'string' && typeof input.path !== 'string') {
      input.path = input[dirKey];
    }
  }

  if (
    key === 'run_command' ||
    key === 'execute_command' ||
    key === 'bash' ||
    key === 'shell'
  ) {
    return { name: 'Bash', input };
  }
  if (key === 'write_to_file' || key === 'write_file' || key === 'write') {
    return { name: 'Write', input };
  }
  if (
    key === 'replace_file_content' ||
    key === 'multi_replace_file_content' ||
    key === 'edit_file' ||
    key === 'edit'
  ) {
    return { name: 'Edit', input };
  }
  if (key === 'view_file' || key === 'read_file' || key === 'read') {
    return { name: 'Read', input };
  }
  if (key === 'list_dir') {
    return { name: 'List', input };
  }
  if (key === 'find_by_name') {
    return { name: 'Glob', input };
  }
  if (key === 'grep_search') {
    return { name: 'Grep', input };
  }
  return { name: rawName, input };
}

function toAcpMode(mode: PermissionMode): string {
  if (mode === 'acceptEdits') return 'accept-edits';
  if (mode === 'auto') return 'auto';
  if (mode === 'plan') return 'plan';
  // Bypass is enforced locally after security hooks/boundary checks pass, so
  // ACP stays in 'default' and must ask us for every tool call.
  return 'default';
}

function pickOption(
  options: AcpPermissionOption[],
  allow: boolean,
): string | undefined {
  if (allow) {
    return (
      options.find((o) => o.kind === 'allow_once')?.optionId ??
      options.find(
        (o) =>
          o.kind !== 'reject_once' &&
          o.kind !== 'reject_always' &&
          o.kind !== 'allow_always' &&
          /\ballow\b/i.test(o.optionId),
      )?.optionId
    );
  }
  return (
    options.find((o) => o.kind === 'reject_once')?.optionId ??
    options.find((o) => o.kind === 'reject_always')?.optionId ??
    options.find((o) => /reject|deny/i.test(o.optionId))?.optionId ??
    'reject_once'
  );
}

// Every path-like field in a tool input (including Cwd / FilePath / Path) must
// pass boundary checks so one safe field can never shadow another field.
function violatesBoundary(
  rawInput: Record<string, unknown>,
  normalizedInput: Record<string, unknown>,
  protectedDirs: string[],
  agentCwd: string | undefined,
  sessionCwd: string,
): boolean {
  for (const pDir of protectedDirs) {
    if (touchesDir(normalizedInput, pDir, sessionCwd)) return true;
  }
  if (
    agentCwd &&
    leavesDir(normalizedInput, agentCwd, sessionCwd, undefined, null)
  ) {
    return true;
  }
  for (const key of [
    'file_path',
    'notebook_path',
    'path',
    'FilePath',
    'Path',
    'TargetFile',
    'AbsolutePath',
    'DirectoryPath',
    'SearchDirectory',
    'SearchPath',
    'Cwd',
    'cwd',
  ]) {
    const val = rawInput[key];
    if (typeof val !== 'string') continue;
    const probe = { path: val };
    for (const pDir of protectedDirs) {
      if (touchesDir(probe, pDir, sessionCwd)) return true;
    }
    if (agentCwd && leavesDir(probe, agentCwd, sessionCwd, undefined, null)) {
      return true;
    }
  }
  return false;
}

function extractUserText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (
        part &&
        typeof part === 'object' &&
        (part as { type?: string }).type === 'text' &&
        typeof (part as { text?: string }).text === 'string'
      ) {
        return (part as { text: string }).text;
      }
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

class AsyncMessageStream<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private waiting: ((res: IteratorResult<T>) => void)[] = [];
  private done = false;
  private failure?: Error;

  push(item: T): void {
    if (this.done) return;
    const resolve = this.waiting.shift();
    if (resolve) resolve({ value: item, done: false });
    else this.items.push(item);
  }

  finish(err?: Error): void {
    if (this.done) return;
    this.done = true;
    this.failure = err;
    for (const resolve of this.waiting.splice(0)) {
      resolve({ value: undefined as never, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item !== undefined) {
          return Promise.resolve({ value: item, done: false });
        }
        if (this.done) {
          if (this.failure) return Promise.reject(this.failure);
          return Promise.resolve({ value: undefined as never, done: true });
        }
        return new Promise((resolve, reject) => {
          this.waiting.push((res) => {
            if (res.done && this.failure) reject(this.failure);
            else resolve(res);
          });
        });
      },
    };
  }
}

export function createAntigravityQueryFn(config: AntigravityConfig): QueryFn {
  return ({ prompt, options }) => {
    mkdirSync(config.antigravityDir, { recursive: true, mode: 0o700 });
    const paidRisk = antigravityPaidSettings(
      config.antigravityDir,
      options.cwd,
    );
    if (paidRisk) throw new Error(paidRisk);

    const binary = config.binaryPath ?? findBinary('agy');
    if (!binary) {
      throw new Error(
        'Antigravity CLI ("agy") was not found. Install Antigravity to run Google agents.',
      );
    }

    const isOrchestrator =
      Array.isArray(options.tools) &&
      options.tools.length === 0 &&
      Boolean(config.mcpServer && options.mcpServers?.[TOOL_SERVER]);

    if (isOrchestrator) {
      const agentDir = path.join(
        config.antigravityDir,
        'config',
        'agents',
        ORCHESTRATOR_AGENT_NAME,
      );
      mkdirSync(agentDir, { recursive: true, mode: 0o700 });
      const agentFile = path.join(agentDir, 'agent.md');
      writeFileSync(agentFile, ORCHESTRATOR_AGENT_MD, { mode: 0o600 });
      chmodSync(agentFile, 0o600);
    }

    const cwd =
      options.cwd ??
      (() => {
        const dir = path.join(config.antigravityDir, 'orchestrator-cwd');
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        return dir;
      })();
    let currentMode: PermissionMode = options.permissionMode ?? 'default';
    let sessionId = '';
    let tierName: string | undefined;
    let initialModel: string | undefined;
    let initialThoughtLevel: EffortLevel | undefined;
    let currentModelId: string | undefined;
    let currentConfigOptions: AcpConfigOption[] = [];
    let parsedModels: ModelOption[] = [];
    let authRequired = false;
    let closed = false;
    let turnInFlight = false;
    let turnText = '';
    let streamBlockOpen = false;
    const abortController = new AbortController();
    const out = new AsyncMessageStream<SDKMessage>();

    const protectedDirs = [
      ...(config.protectedDir ? [config.protectedDir] : []),
      ...(options.sandbox?.filesystem?.denyWrite ?? []),
    ];

    const updateConfigOptions = (
      next: AcpConfigOption[] | undefined,
      selectedModel?: string,
    ) => {
      if (Array.isArray(next)) {
        currentConfigOptions = next;
        const reportedModel = currentConfigOptions.find(
          (c) => c.id === 'model',
        )?.currentValue;
        if (reportedModel) currentModelId = reportedModel;
        else if (selectedModel) currentModelId = selectedModel;
        return;
      }
      if (!selectedModel) return;
      currentModelId = selectedModel;
      const modelMatch = parsedModels.find((m) => m.id === selectedModel);
      if (!modelMatch) return;
      const prevModelOpt = currentConfigOptions.find((c) => c.id === 'model');
      currentConfigOptions = [
        {
          id: 'model',
          currentValue: selectedModel,
          ...(prevModelOpt?.options ? { options: prevModelOpt.options } : {}),
        },
        {
          id: 'thought_level',
          options: (modelMatch.efforts ?? []).map((value) => ({ value })),
        },
      ];
    };

    const supportsEffort = (effort: EffortLevel): boolean => {
      const thoughtOpt = currentConfigOptions.find(
        (c) => c.id === 'thought_level',
      );
      if (thoughtOpt && Array.isArray(thoughtOpt.options)) {
        return thoughtOpt.options.some((o) => o.value === effort);
      }
      if (currentModelId) {
        const modelMatch = parsedModels.find((m) => m.id === currentModelId);
        if (modelMatch) {
          return (modelMatch.efforts ?? []).includes(effort);
        }
      }
      return currentConfigOptions.length === 0 && parsedModels.length === 0;
    };

    const emitMsg = (msg: Record<string, unknown>) => {
      out.push(msg as unknown as SDKMessage);
    };

    const handleNotification = (method: string, params: unknown) => {
      if (method !== 'session/update' || !params || typeof params !== 'object')
        return;
      const root = params as Record<string, unknown>;
      const update =
        root.update && typeof root.update === 'object'
          ? (root.update as Record<string, unknown>)
          : root;
      const kind = update.sessionUpdate ?? update.type;

      if (kind === 'agent_message_chunk') {
        const content = update.content as
          | { type?: string; text?: string }
          | undefined;
        const text =
          content?.type === 'text' && typeof content.text === 'string'
            ? content.text
            : undefined;
        if (text) {
          turnText += text;
          if (options.includePartialMessages) {
            streamBlockOpen = true;
            emitMsg({
              type: 'stream_event',
              parent_tool_use_id: null,
              session_id: sessionId,
              uuid: randomUUID(),
              event: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text },
              },
            });
          }
        }
      } else if (kind === 'tool_call') {
        const tc = update as unknown as AcpToolCall;
        const rawName = tc.toolName ?? tc.name ?? tc.title ?? 'tool';
        const { name, input } = normalizeAntigravityTool(
          rawName,
          tc.rawInput ?? tc.args ?? {},
        );
        emitMsg({
          type: 'assistant',
          parent_tool_use_id: null,
          session_id: sessionId,
          uuid: randomUUID(),
          message: {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: tc.toolCallId ?? randomUUID(),
                name,
                input,
              },
            ],
          },
        });
      }
    };

    const handlePermissionRequest = async (
      method: string,
      params: unknown,
    ): Promise<unknown> => {
      if (method !== 'session/request_permission') {
        throw new AcpRpcError(`Unsupported request: ${method}`, -32601);
      }
      const req = (params ?? {}) as {
        toolCall?: AcpToolCall;
        options?: AcpPermissionOption[];
      };
      const toolCall = req.toolCall ?? {};
      const permOptions = Array.isArray(req.options) ? req.options : [];
      const allowId = pickOption(permOptions, true);
      const denyId = pickOption(permOptions, false) ?? 'reject_once';
      const reply = (allow: boolean) => ({
        outcome: {
          outcome: 'selected',
          optionId: allow && allowId ? allowId : denyId,
        },
      });

      const rawInput = toolCall.rawInput ?? toolCall.args ?? {};

      // Orchestrator may ONLY invoke its 4 MCP tools; never trust title alone,
      // reject built-in non-MCP kinds, and reject any shell/file input keys.
      if (isOrchestrator) {
        const explicitName =
          typeof toolCall.toolName === 'string' && toolCall.toolName.trim()
            ? toolCall.toolName
            : typeof toolCall.name === 'string' && toolCall.name.trim()
              ? toolCall.name
              : undefined;
        if (!explicitName) return reply(false);
        if (
          typeof toolCall.kind === 'string' &&
          FORBIDDEN_ORCHESTRATOR_KINDS.has(toolCall.kind.toLowerCase())
        ) {
          return reply(false);
        }
        if (SHELL_OR_FILE_INPUT_KEYS.some((k) => rawInput[k] !== undefined)) {
          return reply(false);
        }
        return reply(isOrchestratorTool(explicitName));
      }

      const rawName =
        toolCall.toolName ?? toolCall.name ?? toolCall.title ?? 'tool';
      const { name, input } = normalizeAntigravityTool(rawName, rawInput);

      // Direct protectedDir & workspace boundary checks across all path/Cwd keys
      // (never exempt ~/.claude), enforced before hooks, bypass, or prompts.
      if (violatesBoundary(rawInput, input, protectedDirs, options.cwd, cwd)) {
        return reply(false);
      }

      // Run PreToolUse hooks (always enforced, even in Bypass mode).
      const matchers = options.hooks?.PreToolUse ?? [];
      for (const matcher of matchers) {
        for (const hook of matcher.hooks) {
          const outHook = await hook(
            {
              hook_event_name: 'PreToolUse',
              tool_name: name,
              tool_input: input,
              cwd,
              permission_mode: currentMode,
            } as Parameters<typeof hook>[0],
            toolCall.toolCallId,
            { signal: abortController.signal },
          );
          const decision = (
            outHook as {
              hookSpecificOutput?: { permissionDecision?: string };
            }
          )?.hookSpecificOutput?.permissionDecision;
          if (decision === 'deny') return reply(false);
        }
      }

      if (currentMode === 'bypassPermissions') {
        return reply(true);
      }

      if (options.canUseTool) {
        const decision = await options.canUseTool(name, input, {
          signal: abortController.signal,
          toolUseID: toolCall.toolCallId ?? randomUUID(),
          requestId: randomUUID(),
        });
        return reply(decision?.behavior === 'allow');
      }

      return reply(false);
    };

    const args = [
      'acp',
      '--gemini-dir',
      config.antigravityDir,
      '--app-data-dir',
      AGY_APP_DATA_DIR,
      '--disable-telemetry',
      '--sandbox',
      ...(isOrchestrator
        ? [
            '--process-per-session',
            '--include-default-customizations=false',
            '--agent',
            ORCHESTRATOR_AGENT_NAME,
          ]
        : []),
    ];

    const client = new AcpClient({
      binary,
      args,
      env: cleanAgyEnv(options.env ?? process.env),
      cwd,
      spawnFn: config.spawnFn,
      onNotification: handleNotification,
      onRequest: handlePermissionRequest,
      onExit: (err) => {
        const exitErr =
          !closed && (err || turnInFlight)
            ? (err ?? new Error('Antigravity exited unexpectedly during turn'))
            : undefined;
        out.finish(exitErr);
      },
    });

    const sessionReady = (async () => {
      await client.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {},
      });
      const mcpServers =
        isOrchestrator && config.mcpServer
          ? [
              {
                type: 'http',
                name: TOOL_SERVER,
                url: config.mcpServer.url,
                headers: [
                  {
                    name: 'Authorization',
                    value: `Bearer ${config.mcpServer.secret}`,
                  },
                ],
              },
            ]
          : [];
      const meta =
        typeof options.systemPrompt === 'string' && options.systemPrompt.trim()
          ? {
              antigravity: {
                systemPrompt: { append: options.systemPrompt },
              },
            }
          : undefined;

      let res: {
        sessionId?: string;
        configOptions?: AcpConfigOption[];
        models?: { availableModels?: AcpAvailableModel[] };
        _meta?: { antigravity?: { tier?: { name?: string } } };
      };
      try {
        res = await client.request('session/new', {
          cwd,
          mcpServers,
          ...(meta ? { _meta: meta } : {}),
        });
      } catch (err) {
        if (
          err instanceof AcpRpcError &&
          (err.code === -32000 || /authentication required/i.test(err.message))
        ) {
          authRequired = true;
        }
        throw err;
      }

      sessionId = res.sessionId ?? '';
      tierName = res._meta?.antigravity?.tier?.name;
      currentConfigOptions = Array.isArray(res.configOptions)
        ? res.configOptions
        : [];
      parsedModels = parseAcpModels(
        currentConfigOptions,
        res.models?.availableModels,
      );
      initialModel = currentConfigOptions.find(
        (c) => c.id === 'model',
      )?.currentValue;
      currentModelId = initialModel;
      const rawInitialThought = currentConfigOptions.find(
        (c) => c.id === 'thought_level',
      )?.currentValue;
      initialThoughtLevel =
        rawInitialThought && EFFORT_SET.has(rawInitialThought)
          ? (rawInitialThought as EffortLevel)
          : undefined;

      let impliedEffort: EffortLevel | undefined;
      if (options.model) {
        const resolved = resolveAcpModel(options.model, currentConfigOptions);
        impliedEffort = resolved.impliedEffort;
        try {
          const optRes = await client.request<{
            configOptions?: AcpConfigOption[];
          }>('session/set_config_option', {
            sessionId,
            configId: 'model',
            value: resolved.model,
          });
          updateConfigOptions(optRes?.configOptions, resolved.model);
        } catch {
          // Keep server default if the configured model alias isn't accepted.
        }
      }

      const initialEffort =
        options.effort ?? impliedEffort ?? (isOrchestrator ? 'low' : undefined);
      if (initialEffort && supportsEffort(initialEffort)) {
        try {
          const effRes = await client.request<{
            configOptions?: AcpConfigOption[];
          }>('session/set_config_option', {
            sessionId,
            configId: 'thought_level',
            value: initialEffort,
          });
          updateConfigOptions(effRes?.configOptions);
        } catch {
          // Keep model default effort if not accepted.
        }
      }

      const initialAcpMode = toAcpMode(currentMode);
      if (initialAcpMode !== 'default') {
        try {
          await client.request('session/set_mode', {
            sessionId,
            modeId: initialAcpMode,
          });
        } catch {
          // Ignore if server only supports default on this session.
        }
      }

      emitMsg({
        type: 'system',
        subtype: 'init',
        apiKeySource: 'none',
        permissionMode: currentMode,
        session_id: sessionId,
        uuid: randomUUID(),
      });
    })();

    // Drive user turns sequentially against the ACP session.
    void (async () => {
      try {
        await sessionReady;
        for await (const userMsg of prompt) {
          if (closed) break;
          const text = extractUserText(userMsg.message.content);
          turnText = '';
          streamBlockOpen = false;
          if (options.includePartialMessages) {
            emitMsg({
              type: 'stream_event',
              parent_tool_use_id: null,
              session_id: sessionId,
              uuid: randomUUID(),
              event: { type: 'message_start' },
            });
          }

          let stopReason: string | undefined;
          let turnErr: string | undefined;
          turnInFlight = true;
          try {
            const res = await client.request<{ stopReason?: string }>(
              'session/prompt',
              {
                sessionId,
                prompt: [{ type: 'text', text }],
              },
              0,
            );
            stopReason = res?.stopReason;
          } catch (err) {
            if (closed) break;
            turnErr = err instanceof Error ? err.message : String(err);
          } finally {
            turnInFlight = false;
          }

          if (options.includePartialMessages && streamBlockOpen) {
            emitMsg({
              type: 'stream_event',
              parent_tool_use_id: null,
              session_id: sessionId,
              uuid: randomUUID(),
              event: { type: 'content_block_stop', index: 0 },
            });
          }

          if (turnText.trim()) {
            emitMsg({
              type: 'assistant',
              parent_tool_use_id: null,
              session_id: sessionId,
              uuid: randomUUID(),
              message: {
                role: 'assistant',
                content: [{ type: 'text', text: turnText }],
              },
            });
          }

          if (turnErr) {
            emitMsg({
              type: 'result',
              subtype: 'success',
              is_error: true,
              result: turnErr,
              session_id: sessionId,
              uuid: randomUUID(),
            });
          } else if (stopReason === 'cancelled' || stopReason === 'canceled') {
            emitMsg({
              type: 'result',
              subtype: 'error_during_execution',
              is_error: true,
              errors: ['Cancelled'],
              session_id: sessionId,
              uuid: randomUUID(),
            });
          } else {
            emitMsg({
              type: 'result',
              subtype: 'success',
              is_error: false,
              result: turnText,
              session_id: sessionId,
              uuid: randomUUID(),
            });
          }
        }
        out.finish();
      } catch (err) {
        out.finish(
          closed
            ? undefined
            : err instanceof Error
              ? err
              : new Error(String(err)),
        );
      } finally {
        client.close();
      }
    })();

    return {
      [Symbol.asyncIterator]: () => out[Symbol.asyncIterator](),
      close() {
        if (closed) return;
        closed = true;
        abortController.abort();
        client.close();
        out.finish();
      },
      async interrupt() {
        await sessionReady.catch(() => {});
        if (sessionId && !closed) {
          client.notify('session/cancel', { sessionId });
        }
      },
      async setPermissionMode(mode: PermissionMode) {
        await sessionReady;
        await client.request('session/set_mode', {
          sessionId,
          modeId: toAcpMode(mode),
        });
        currentMode = mode;
      },
      async setModel(model?: string) {
        await sessionReady;
        if (closed) return;
        const target = model ?? initialModel;
        if (!target) return;
        const { model: resolved } = resolveAcpModel(
          target,
          currentConfigOptions,
        );
        const res = await client.request<{ configOptions?: AcpConfigOption[] }>(
          'session/set_config_option',
          { sessionId, configId: 'model', value: resolved },
        );
        updateConfigOptions(res?.configOptions, resolved);
      },
      async setEffort(effort: EffortLevel | null) {
        await sessionReady;
        if (closed) return;
        const targetEffort = effort ?? initialThoughtLevel;
        if (!targetEffort || !supportsEffort(targetEffort)) return;
        const res = await client.request<{ configOptions?: AcpConfigOption[] }>(
          'session/set_config_option',
          { sessionId, configId: 'thought_level', value: targetEffort },
        );
        updateConfigOptions(res?.configOptions);
      },
      async supportedModels(): Promise<ModelOption[]> {
        await sessionReady;
        return parsedModels;
      },
      async accountInfo(): Promise<AccountInfo> {
        try {
          await sessionReady;
          return {
            apiProvider: 'firstParty',
            apiKeySource: 'none',
            subscriptionType: tierName || 'google',
          };
        } catch (err) {
          if (authRequired) {
            return {
              apiProvider: 'firstParty',
              apiKeySource: 'none',
              subscriptionType: undefined,
            };
          }
          throw err;
        }
      },
    };
  };
}

export type { Options };
