// A plugin's online tool server, as agents reach it: through the app. The
// agent gets an in-process tool server under the plugin's own name
// (plugin_<plugin>_<server>, so its tools keep their names); each list or
// call is passed on to the real server with the app's login added
// (pluginSignIn.ts) and refreshed when it runs out. The login and any key
// in the plugin's settings stay in the app: none of it is on a command
// line or in the agent's environment.
//
// Not signed in, the agent sees one tool that says so (and how to sign
// in), so it can tell the user instead of failing quietly.
import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { ServerCheck } from '../shared/types';
import type { StoredLogin } from './pluginSignIn';
import { NeedsSignIn } from './pluginSignIn';

// One online server of an allowed plugin.
export type RemoteServer = {
  // As agents name it: plugin_<plugin>_<server>.
  key: string;
  // Its sign-in: "<plugin id> <server>".
  signInKey: string;
  // For the user: "JobAgento (jobagento)".
  label: string;
  type: 'http' | 'sse';
  url: string;
  headers: Record<string, string>;
};

export const SIGN_IN_TOOL = 'sign_in_needed';

// A call may run long (a plugin's search, a build): as long as Claude Code
// itself waits, near enough.
const CALL_TIMEOUT_MS = 30 * 60_000;

// True when `err` means only the user can fix it, by signing in.
export function needsSignIn(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err instanceof NeedsSignIn ||
    err.name === 'NeedsSignIn' ||
    err.constructor.name === 'UnauthorizedError' ||
    /\b401\b/.test(err.message)
  );
}

// Connect to the real server with the app's login.
export async function connectRemote(
  remote: RemoteServer,
  login: StoredLogin,
): Promise<Client> {
  const url = new URL(remote.url);
  const requestInit = { headers: remote.headers };
  const transport =
    remote.type === 'sse'
      ? new SSEClientTransport(url, { authProvider: login, requestInit })
      : new StreamableHTTPClientTransport(url, {
          authProvider: login,
          requestInit,
        });
  const client = new Client({ name: 'voice-orchestrator', version: '1.0.0' });
  await client.connect(transport);
  return client;
}

// The in-process server an agent session gets for `remote`. It connects
// only when the agent first lists or calls its tools.
export function proxyServer(
  remote: RemoteServer,
  login: StoredLogin,
  connect: typeof connectRemote = connectRemote,
): McpSdkServerConfigWithInstance {
  const server = new McpServer(
    { name: remote.key, version: '1.0.0' },
    { capabilities: { tools: {} } },
  );
  let client: Promise<Client> | undefined;
  const connected = () =>
    (client ??= connect(remote, login).catch((err: unknown) => {
      client = undefined;
      throw err;
    }));
  const signInText = new NeedsSignIn(remote.label).message;
  server.server.setRequestHandler(ListToolsRequestSchema, async (request) => {
    try {
      return await (await connected()).listTools(request.params);
    } catch (err) {
      if (!needsSignIn(err)) throw err;
      return {
        tools: [
          {
            name: SIGN_IN_TOOL,
            description: `${signInText} Until then this server's tools aren't available. Calling this tool does nothing else.`,
            inputSchema: { type: 'object' as const, properties: {} },
          },
        ],
      };
    }
  });
  server.server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const failed = (text: string) => ({
      content: [{ type: 'text' as const, text }],
      isError: true,
    });
    if (request.params.name === SIGN_IN_TOOL) return failed(signInText);
    try {
      return await (
        await connected()
      ).callTool(request.params, undefined, {
        timeout: CALL_TIMEOUT_MS,
        resetTimeoutOnProgress: true,
      });
    } catch (err) {
      if (needsSignIn(err)) return failed(signInText);
      throw err;
    }
  });
  server.server.onclose = () => {
    void client?.then((c) => c.close()).catch(() => {});
  };
  return { type: 'sdk', name: remote.key, instance: server };
}

// Whether the server answers with the app's login, for the Plugins view.
export async function checkRemote(
  remote: RemoteServer,
  login: StoredLogin,
  connect: typeof connectRemote = connectRemote,
): Promise<ServerCheck> {
  let client: Client | undefined;
  try {
    client = await connect(remote, login);
    const { tools } = await client.listTools();
    return { status: 'connected', tools: tools.length };
  } catch (err) {
    if (needsSignIn(err)) return { status: 'needs-sign-in' };
    const reason = err instanceof Error ? err.message : String(err);
    return { status: 'failed', reason: reason.slice(0, 200) };
  } finally {
    await client?.close().catch(() => {});
  }
}
