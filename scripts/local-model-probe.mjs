// Probe: what Claude Code sends and reports when an agent runs on a local
// model (LM Studio's Anthropic-compatible API), so the app's guards allow
// exactly that and nothing more.
//
//   node scripts/local-model-probe.mjs
//     Runs one turn against a stand-in local server that answers "pong" and
//     logs every request's auth headers. Passes only if the dummy token is
//     the one credential sent (never the Max login, never an API key).
//
//   node scripts/local-model-probe.mjs --url http://localhost:1234 --model <id>
//     The same turn against a real LM Studio server.
//
//   node scripts/local-model-probe.mjs --serve 1234
//     Only the stand-in server, on that port, until stopped: an LM Studio
//     stand-in for trying the app without LM Studio.
//
// CLAUDE_CONFIG_DIR is the app's own Claude folder (~/.claudegentic/claude,
// where the Max login is), unless --config-dir says otherwise.
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const TOKEN = 'lmstudio';
const STAND_IN_MODEL = 'local-probe-model';

// Auth headers as seen by the server, never printed in full.
function credential(value) {
  if (value === undefined) return '(none)';
  const text = Array.isArray(value) ? value.join(',') : value;
  return text === `Bearer ${TOKEN}` || text === TOKEN
    ? text
    : `${text.slice(0, 14)}… (${text.length} chars)`;
}

// A minimal Anthropic Messages server: every turn answers "pong".
function standIn(requests) {
  return http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      let json = {};
      try {
        json = JSON.parse(body || '{}');
      } catch {
        // not JSON
      }
      requests.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
        apiKey: req.headers['x-api-key'],
        model: json.model,
      });
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            object: 'list',
            data: [
              { id: STAND_IN_MODEL, object: 'model' },
              { id: 'text-embedding-probe', object: 'model' },
            ],
          }),
        );
        return;
      }
      if (
        req.method === 'POST' &&
        url.pathname === '/v1/messages/count_tokens'
      ) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ input_tokens: 1 }));
        return;
      }
      if (req.method !== 'POST' || url.pathname !== '/v1/messages') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            type: 'error',
            error: { type: 'not_found_error', message: 'Not found' },
          }),
        );
        return;
      }
      const model = json.model ?? STAND_IN_MODEL;
      const message = {
        id: 'msg_probe',
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      };
      if (!json.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ...message,
            content: [{ type: 'text', text: 'pong' }],
            stop_reason: 'end_turn',
          }),
        );
        return;
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
      });
      const send = (event, data) =>
        res.write(
          `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`,
        );
      send('message_start', { message });
      send('content_block_start', {
        index: 0,
        content_block: { type: 'text', text: '' },
      });
      send('content_block_delta', {
        index: 0,
        delta: { type: 'text_delta', text: 'pong' },
      });
      send('content_block_stop', { index: 0 });
      send('message_delta', {
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 1 },
      });
      send('message_stop', {});
      res.end();
    });
  });
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server.address().port));
  });
}

const servePort = arg('--serve');
if (servePort) {
  // Each request is logged as it comes in.
  const server = standIn({
    push: (r) =>
      console.log(
        `${r.method} ${r.url} model=${r.model ?? '-'} authorization=${credential(r.authorization)} x-api-key=${credential(r.apiKey)}`,
      ),
  });
  const port = await listen(server, Number(servePort));
  console.log(`Stand-in local model server on http://127.0.0.1:${port}`);
} else {
  await probe();
}

async function probe() {
  const { query } = await import('@anthropic-ai/claude-agent-sdk');
  const requests = [];
  let server;
  let url = arg('--url');
  let model = arg('--model');
  if (!url) {
    server = standIn(requests);
    url = `http://127.0.0.1:${await listen(server, 0)}`;
    model ??= STAND_IN_MODEL;
  }
  if (!model) {
    console.error('Give --model with --url.');
    process.exit(2);
  }
  const configDir =
    arg('--config-dir') ?? path.join(os.homedir(), '.claudegentic', 'claude');

  // As the app's cleanEnv, then the local endpoint on top.
  const stripped = new Set([
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'AWS_BEARER_TOKEN_BEDROCK',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'GOOGLE_CLOUD_PROJECT',
    'GOOGLE_CLOUD_LOCATION',
  ]);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !key.startsWith('ANTHROPIC_') &&
        !key.startsWith('CLAUDE') &&
        !key.startsWith('GOOGLE_GENAI_') &&
        !stripped.has(key),
    ),
  );
  Object.assign(env, {
    CLAUDE_CONFIG_DIR: configDir,
    ANTHROPIC_BASE_URL: url,
    ANTHROPIC_AUTH_TOKEN: TOKEN,
    ANTHROPIC_DEFAULT_OPUS_MODEL: model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
    ANTHROPIC_SMALL_FAST_MODEL: model,
    CLAUDE_CODE_SUBAGENT_MODEL: model,
  });

  const q = query({
    prompt: 'Reply with the single word: pong',
    options: {
      env,
      model,
      maxTurns: 1,
      tools: [],
      settingSources: [],
      persistSession: false,
    },
  });

  let init;
  let account;
  let result;
  try {
    for await (const message of q) {
      if (message.type === 'system' && message.subtype === 'init') {
        init = message;
        account = await q.accountInfo();
      }
      if (message.type === 'result') result = message;
    }
  } catch (err) {
    console.log(`query failed: ${err instanceof Error ? err.message : err}`);
  }
  server?.close();

  console.log(
    `reply: ${result?.result ?? '(none)'} (${result?.subtype ?? 'no result'})`,
  );
  console.log(`init: apiKeySource=${init?.apiKeySource} model=${init?.model}`);
  console.log(
    `accountInfo: ${JSON.stringify({
      apiProvider: account?.apiProvider,
      apiKeySource: account?.apiKeySource,
      tokenSource: account?.tokenSource,
      subscriptionType: account?.subscriptionType,
    })}`,
  );
  for (const r of requests)
    console.log(
      `request: ${r.method} ${r.url} model=${r.model ?? '-'} authorization=${credential(r.authorization)} x-api-key=${credential(r.apiKey)}`,
    );

  const checks = [
    ['answered', /pong/i.test(result?.result ?? '')],
    ['no API key in use', init?.apiKeySource === 'none'],
    ...(server
      ? [
          ['the stand-in was reached', requests.length > 0],
          // Claude Code also pings HEAD /api/hello without credentials.
          [
            'only the dummy token was sent',
            requests.every(
              (r) =>
                r.apiKey === undefined &&
                (r.authorization === undefined ||
                  r.authorization === `Bearer ${TOKEN}`),
            ) &&
              requests.some(
                (r) =>
                  r.url.startsWith('/v1/messages') &&
                  r.authorization === `Bearer ${TOKEN}`,
              ),
          ],
          [
            'every request asked for the local model',
            requests.every((r) => !r.model || r.model === model),
          ],
        ]
      : []),
  ];
  for (const [name, ok] of checks)
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  process.exit(checks.every(([, ok]) => ok) ? 0 : 1);
}
