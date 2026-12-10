// Finds the app window among the DevTools page targets. The built-in browser
// is a page target too (and may show a localhost page), so the window is the
// one page that has the preload's `window.api`.
let known; // the window's target id, once found

async function hasApi(target) {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  try {
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve);
      ws.addEventListener('error', reject);
      setTimeout(reject, 2000).unref();
    });
    ws.send(
      JSON.stringify({
        id: 1,
        method: 'Runtime.evaluate',
        params: {
          expression: "typeof window.api === 'object' && window.api !== null",
          returnByValue: true,
        },
      }),
    );
    const reply = await new Promise((resolve) => {
      ws.addEventListener('message', (e) => {
        const msg = JSON.parse(e.data);
        if (msg.id === 1) resolve(msg);
      });
      ws.addEventListener('close', () => resolve(undefined));
      ws.addEventListener('error', () => resolve(undefined));
      setTimeout(() => resolve(undefined), 2000).unref();
    });
    return reply?.result?.result?.value === true;
  } catch {
    return false;
  } finally {
    ws.close();
  }
}

// The window's target, or undefined while it isn't up yet.
export async function findAppTarget(port) {
  const targets = (
    await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  ).filter(
    (t) =>
      t.type === 'page' &&
      // The app's own page: the dev server, or the packaged file. A web
      // page can't be taken for it, even one that fakes window.api.
      (t.url.startsWith('http://localhost:') || t.url.startsWith('file://')),
  );
  const cached = targets.find((t) => t.id === known);
  if (cached) return cached;
  for (const target of targets) {
    if (await hasApi(target)) {
      known = target.id;
      return target;
    }
  }
  return undefined;
}
