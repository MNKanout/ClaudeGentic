// Localhost Streamable HTTP MCP bridge for Antigravity ACP (`agy acp`).
// Exposes ONLY the 4 orchestrator tools over 127.0.0.1 with a per-launch
// Bearer token checked in constant time.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import { TOOL_SERVER, type ToolHandlers } from './tools';

const MAX_BODY_BYTES = 1024 * 1024;
const MCP_PROTOCOL_VERSION = '2025-11-25';

export type McpHttpServer = {
  url: string;
  secret: string;
  close(): Promise<void>;
};

// agy acp may attach a descriptive `toolSummary` field to MCP tool calls;
// allow it optionally while still rejecting any other unexpected properties.
const OptionalSummary = { toolSummary: z.string().optional() };

const ListProjectsArgs = z.object({ ...OptionalSummary }).strict();
const StartAgentArgs = z
  .object({
    project: z.string().min(1),
    task: z.string().min(1),
    title: z.string().min(1).optional(),
    new_agent: z.boolean().optional(),
    ...OptionalSummary,
  })
  .strict();
const SendToAgentArgs = z
  .object({
    project: z.string().min(1),
    message: z.string().min(1),
    ...OptionalSummary,
  })
  .strict();
const GetStatusArgs = z
  .object({
    project: z.string().min(1).optional(),
    ...OptionalSummary,
  })
  .strict();

const TOOL_DEFINITIONS = [
  {
    name: 'list_projects',
    description: 'List the project folders agents can work in.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'start_agent',
    description:
      'Start a coding agent in a project folder with a task. Returns immediately; the agent works in the background. An agent can only reach its own folder. Only a few agents can run at once, so for a task across several projects start one agent with project "." (the whole workspace), never one per project.',
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description:
            'Project folder name, exactly as list_projects returns it, or "." for the whole workspace',
        },
        task: {
          type: 'string',
          description: 'What the agent should do, in clear instructions',
        },
        title: {
          type: 'string',
          description: 'Optional short 3-6 word task label for the UI card',
        },
        new_agent: {
          type: 'boolean',
          description:
            'Set true to start an additional parallel subagent in the same project',
        },
      },
      required: ['project', 'task'],
      additionalProperties: false,
    },
  },
  {
    name: 'send_to_agent',
    description:
      'Send a follow-up message to a running agent by project folder name or subagent ID (such as "billing#2").',
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description: 'Project folder name or subagent ID (e.g. "billing#2")',
        },
        message: { type: 'string', description: 'The follow-up message' },
      },
      required: ['project', 'message'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_status',
    description:
      'Get the status and recent activity of one project or subagent, or of all agents when project is omitted.',
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description:
            'Project folder name or subagent ID; omit for all agents',
        },
      },
      additionalProperties: false,
    },
  },
];

function constantTimeMatch(actual: string, expected: string): boolean {
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let rejected = false;
    req.on('data', (chunk: Buffer) => {
      if (rejected) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        rejected = true;
        reject(new PayloadTooLargeError());
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!rejected) resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (!rejected) reject(err);
    });
  });
}

class PayloadTooLargeError extends Error {}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function callTool(
  handlers: ToolHandlers,
  name: unknown,
  rawArgs: unknown,
): Promise<
  | {
      ok: true;
      result: { content: { type: 'text'; text: string }[]; isError?: boolean };
    }
  | { ok: false; code: number; message: string }
> {
  const args = rawArgs ?? {};
  try {
    let text: string;
    if (name === 'list_projects') {
      const parsed = ListProjectsArgs.safeParse(args);
      if (!parsed.success) {
        return { ok: false, code: -32602, message: parsed.error.message };
      }
      text = await handlers.listProjects();
    } else if (name === 'start_agent') {
      const parsed = StartAgentArgs.safeParse(args);
      if (!parsed.success) {
        return { ok: false, code: -32602, message: parsed.error.message };
      }
      text = await handlers.startAgent(parsed.data);
    } else if (name === 'send_to_agent') {
      const parsed = SendToAgentArgs.safeParse(args);
      if (!parsed.success) {
        return { ok: false, code: -32602, message: parsed.error.message };
      }
      text = await handlers.sendToAgent(parsed.data);
    } else if (name === 'get_status') {
      const parsed = GetStatusArgs.safeParse(args);
      if (!parsed.success) {
        return { ok: false, code: -32602, message: parsed.error.message };
      }
      text = await handlers.getStatus(parsed.data);
    } else {
      return {
        ok: false,
        code: -32602,
        message: `Unknown tool: ${String(name)}`,
      };
    }
    return { ok: true, result: { content: [{ type: 'text', text }] } };
  } catch (err) {
    return {
      ok: true,
      result: {
        content: [
          {
            type: 'text',
            text: err instanceof Error ? err.message : String(err),
          },
        ],
        isError: true,
      },
    };
  }
}

export async function startMcpHttpServer(
  handlers: ToolHandlers,
): Promise<McpHttpServer> {
  const secret = randomBytes(32).toString('hex');
  const expectedAuth = `Bearer ${secret}`;

  const server: Server = createServer(async (req, res) => {
    const pathname = req.url?.split('?')[0];
    if (pathname !== '/mcp') {
      res.writeHead(404).end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    const authHeader = req.headers.authorization;
    if (
      typeof authHeader !== 'string' ||
      !constantTimeMatch(authHeader, expectedAuth)
    ) {
      res.writeHead(401).end();
      return;
    }

    let rawBody: string;
    try {
      rawBody = await readBody(req);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        res.writeHead(413, { Connection: 'close' }).end(() => req.destroy());
        return;
      }
      res.writeHead(400).end();
      return;
    }

    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawBody) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        sendJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request' },
        });
        return;
      }
      msg = parsed as Record<string, unknown>;
    } catch {
      sendJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }

    const id = msg.id;
    const method = msg.method;
    // Notifications have no `id`.
    if (id === undefined) {
      res.writeHead(202).end();
      return;
    }

    if (method === 'server/discover') {
      sendJson(res, 200, { jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (method === 'initialize') {
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: TOOL_SERVER, version: '1.0.0' },
        },
      });
      return;
    }
    if (method === 'tools/list') {
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: { tools: TOOL_DEFINITIONS },
      });
      return;
    }
    if (method === 'tools/call') {
      const params =
        msg.params && typeof msg.params === 'object'
          ? (msg.params as Record<string, unknown>)
          : {};
      const outcome = await callTool(handlers, params.name, params.arguments);
      if (!outcome.ok) {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          error: { code: outcome.code, message: outcome.message },
        });
        return;
      }
      sendJson(res, 200, { jsonrpc: '2.0', id, result: outcome.result });
      return;
    }

    sendJson(res, 200, {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${String(method)}` },
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}/mcp`,
    secret,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}
