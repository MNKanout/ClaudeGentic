import http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type McpHttpServer, startMcpHttpServer } from './mcpHttp';
import { TOOL_NAMES, type ToolHandlers } from './tools';

const servers: McpHttpServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

function makeHandlers(): ToolHandlers {
  return {
    listProjects: vi.fn(async () => 'Projects: billing, web'),
    startAgent: vi.fn(async (a) => `Started ${a.project}: ${a.task}`),
    sendToAgent: vi.fn(async (a) => `Sent to ${a.project}: ${a.message}`),
    getStatus: vi.fn(async (a) => `Status for ${a.project ?? 'all'}`),
  };
}

async function rpc(
  server: McpHttpServer,
  body: unknown,
  opts: { token?: string; method?: string; path?: string } = {},
) {
  const url = opts.path ? server.url.replace('/mcp', opts.path) : server.url;
  return fetch(url, {
    method: opts.method ?? 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(opts.token !== ''
        ? { Authorization: `Bearer ${opts.token ?? server.secret}` }
        : {}),
    },
    body:
      (opts.method ?? 'POST') === 'POST'
        ? typeof body === 'string'
          ? body
          : JSON.stringify(body)
        : undefined,
  });
}

describe('startMcpHttpServer', () => {
  it('binds on 127.0.0.1 and requires Bearer token, POST, and /mcp', async () => {
    const server = await startMcpHttpServer(makeHandlers());
    servers.push(server);
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(server.secret).toMatch(/^[0-9a-f]{64}$/);

    expect((await rpc(server, {}, { path: '/other' })).status).toBe(404);
    expect((await rpc(server, {}, { method: 'GET' })).status).toBe(405);
    expect((await rpc(server, {}, { token: '' })).status).toBe(401);
    expect((await rpc(server, {}, { token: 'wrong-secret' })).status).toBe(401);
    expect((await rpc(server, '{bad json')).status).toBe(400);

    const big = await rpc(server, 'x'.repeat(1024 * 1024 + 10));
    expect(big.status).toBe(413);
  });

  it('handles MCP handshake, notifications, and lists only the 4 orchestrator tools', async () => {
    const server = await startMcpHttpServer(makeHandlers());
    servers.push(server);

    const discover = await rpc(server, {
      jsonrpc: '2.0',
      id: 1,
      method: 'server/discover',
    });
    expect(discover.status).toBe(200);
    expect(await discover.json()).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: {},
    });

    const init = await rpc(server, {
      jsonrpc: '2.0',
      id: 2,
      method: 'initialize',
    });
    expect(await init.json()).toMatchObject({
      jsonrpc: '2.0',
      id: 2,
      result: {
        protocolVersion: '2025-11-25',
        serverInfo: { name: 'orchestrator' },
      },
    });

    const notif = await rpc(server, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    expect(notif.status).toBe(202);

    const list = await rpc(server, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/list',
    });
    const listJson = (await list.json()) as {
      result: { tools: { name: string }[] };
    };
    expect(listJson.result.tools.map((t) => t.name)).toEqual(TOOL_NAMES);
  });

  it('calls each of the 4 tools, validates arguments, and blocks unknown tools', async () => {
    const handlers = makeHandlers();
    const server = await startMcpHttpServer(handlers);
    servers.push(server);

    const call = async (id: number, name: string, args?: unknown) => {
      const res = await rpc(server, {
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name, arguments: args },
      });
      return (await res.json()) as Record<string, unknown>;
    };

    expect(await call(1, 'list_projects', {})).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: { content: [{ type: 'text', text: 'Projects: billing, web' }] },
    });
    expect(
      await call(2, 'start_agent', { project: 'billing', task: 'fix tests' }),
    ).toEqual({
      jsonrpc: '2.0',
      id: 2,
      result: {
        content: [{ type: 'text', text: 'Started billing: fix tests' }],
      },
    });
    expect(
      await call(3, 'send_to_agent', {
        project: 'billing',
        message: 'status?',
      }),
    ).toEqual({
      jsonrpc: '2.0',
      id: 3,
      result: { content: [{ type: 'text', text: 'Sent to billing: status?' }] },
    });
    expect(await call(4, 'get_status', {})).toEqual({
      jsonrpc: '2.0',
      id: 4,
      result: { content: [{ type: 'text', text: 'Status for all' }] },
    });
    // agy acp may attach a `toolSummary` field to MCP calls; accept it while
    // still rejecting unexpected properties.
    expect(
      await call(40, 'list_projects', { toolSummary: 'List project folders' }),
    ).toEqual({
      jsonrpc: '2.0',
      id: 40,
      result: { content: [{ type: 'text', text: 'Projects: billing, web' }] },
    });
    expect(
      await call(41, 'start_agent', {
        project: 'billing',
        task: 'fix tests',
        title: 'Fix billing tests',
        new_agent: true,
        toolSummary: 'Start billing agent',
      }),
    ).toEqual({
      jsonrpc: '2.0',
      id: 41,
      result: {
        content: [{ type: 'text', text: 'Started billing: fix tests' }],
      },
    });
    expect(handlers.startAgent).toHaveBeenLastCalledWith({
      project: 'billing',
      task: 'fix tests',
      title: 'Fix billing tests',
      new_agent: true,
      toolSummary: 'Start billing agent',
    });

    // Rejects unknown tool and invalid args with -32602.
    expect(await call(5, 'Bash', { command: 'rm -rf ~' })).toMatchObject({
      error: { code: -32602 },
    });
    expect(
      await call(6, 'start_agent', { project: 'billing', extra: true }),
    ).toMatchObject({
      error: { code: -32602 },
    });

    // Handler failure returns MCP tool isError.
    (handlers.startAgent as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('No project named "nope"'),
    );
    expect(
      await call(7, 'start_agent', { project: 'nope', task: 'hi' }),
    ).toEqual({
      jsonrpc: '2.0',
      id: 7,
      result: {
        content: [{ type: 'text', text: 'No project named "nope"' }],
        isError: true,
      },
    });
  });

  it('rejects batch arrays, unknown RPC methods, invalid params, and same-length wrong secrets', async () => {
    const handlers = makeHandlers();
    const server = await startMcpHttpServer(handlers);
    servers.push(server);

    const sameLenWrong = `${'0'.repeat(server.secret.length - 1)}1`;
    expect((await rpc(server, {}, { token: sameLenWrong })).status).toBe(401);

    const batch = await rpc(server, [
      { jsonrpc: '2.0', id: 1, method: 'initialize' },
    ]);
    expect(batch.status).toBe(400);
    expect(await batch.json()).toMatchObject({ error: { code: -32600 } });

    const unknownMethod = await rpc(server, {
      jsonrpc: '2.0',
      id: 9,
      method: 'resources/list',
    });
    expect(await unknownMethod.json()).toMatchObject({
      jsonrpc: '2.0',
      id: 9,
      error: { code: -32601 },
    });

    const missingParams = await rpc(server, {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
    });
    expect(await missingParams.json()).toMatchObject({
      error: { code: -32602 },
    });

    const emptyProject = await rpc(server, {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'get_status', arguments: { project: '' } },
    });
    expect(await emptyProject.json()).toMatchObject({
      error: { code: -32602 },
    });

    const oneStatus = await rpc(server, {
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'get_status', arguments: { project: 'billing' } },
    });
    expect(await oneStatus.json()).toEqual({
      jsonrpc: '2.0',
      id: 12,
      result: { content: [{ type: 'text', text: 'Status for billing' }] },
    });
  });

  it('closes immediately even with idle HTTP/1.1 keep-alive connections', async () => {
    const server = await startMcpHttpServer(makeHandlers());
    const agent = new http.Agent({ keepAlive: true });
    try {
      const target = new URL(server.url);
      await new Promise<void>((resolve, reject) => {
        const req = http.request(
          {
            hostname: target.hostname,
            port: Number(target.port),
            path: target.pathname,
            method: 'POST',
            agent,
            headers: {
              Authorization: `Bearer ${server.secret}`,
              'Content-Type': 'application/json',
            },
          },
          (res) => {
            res.resume();
            res.on('end', resolve);
          },
        );
        req.on('error', reject);
        req.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'server/discover',
          }),
        );
      });
      await Promise.race([
        server.close(),
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error('close() stalled on keep-alive')),
            500,
          ),
        ),
      ]);
    } finally {
      agent.destroy();
    }
  });
});
