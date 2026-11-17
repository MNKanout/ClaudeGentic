// Smoke test: proves the Claude Agent SDK runs on the Claude Code subscription
// login (Claude Max), not on a paid API key. Run with: npm run smoke

import { query } from '@anthropic-ai/claude-agent-sdk';

// Drop every Anthropic/Claude variable. An API key here would silently bill the
// paid API, and variables from a parent Claude Code session would borrow its login.
const env = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => !key.startsWith('ANTHROPIC_') && !key.startsWith('CLAUDE'),
  ),
);

const q = query({
  prompt: 'Reply with the single word: pong',
  options: {
    env,
    model: 'haiku',
    maxTurns: 1,
    tools: [],
    settingSources: [],
    persistSession: false,
  },
});

let init;
let account;
let result;
for await (const message of q) {
  if (message.type === 'system' && message.subtype === 'init') {
    init = message;
    account = await q.accountInfo();
  }
  if (message.type === 'result') result = message;
}

const checks = [
  ['SDK answered', result?.subtype === 'success'],
  ['no API key in use', init?.apiKeySource === 'none'],
  [
    'Anthropic first-party login',
    (account?.apiProvider ?? 'firstParty') === 'firstParty',
  ],
  ['subscription login', Boolean(account?.subscriptionType)],
];

console.log(`reply: ${result?.result ?? '(none)'}`);
console.log(
  `apiKeySource: ${init?.apiKeySource}, subscription: ${account?.subscriptionType}`,
);
for (const [name, ok] of checks)
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);

process.exit(checks.every(([, ok]) => ok) ? 0 : 1);
