// Evaluate a JS expression in the Voice Orchestrator window over the Chrome
// DevTools Protocol. Usage: node scripts/cdp.mjs '<expression>'
const port = 9333;
const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const page = targets.find((t) => t.type === 'page' && t.url.startsWith('http://localhost'));
if (!page) throw new Error('No app page found: ' + JSON.stringify(targets.map((t) => t.url)));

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
