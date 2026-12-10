// Evaluate a JS expression in the ClaudeGentic window over the Chrome
// DevTools Protocol. Usage: node scripts/cdp.mjs '<expression>'
import { findAppTarget } from './appTarget.mjs';

const port = 9333;
const page = await findAppTarget(port);
if (!page) throw new Error('No app page found');

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve) => ws.addEventListener('open', resolve));
ws.send(JSON.stringify({
  id: 1,
  method: 'Runtime.evaluate',
  params: { expression: process.argv[2], awaitPromise: true, returnByValue: true },
}));
const reply = await new Promise((resolve) =>
  ws.addEventListener('message', (e) => {
    const msg = JSON.parse(e.data);
    if (msg.id === 1) resolve(msg);
  }),
);
ws.close();
const value = reply.result?.result?.value;
console.log(typeof value === 'string' ? value : JSON.stringify(reply.result, null, 2));
