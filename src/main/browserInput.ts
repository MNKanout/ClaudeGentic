// The pure parts of the built-in browser: what the address bar's text means,
// what the renderer may send, and the maths from the page's pixels to the
// window's. Nothing here touches Electron, so it is all tested.

const MAX_INPUT = 2048;

// Only web pages open in the browser: never file:, javascript:, data: or an
// app's own scheme.
export function isWebUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

const LOCAL_HOST = /^(localhost|127(\.\d{1,3}){3}|\[::1\])(:\d+)?([/?#]|$)/i;
const SCHEME_LIKE = /^[a-z][a-z0-9+.-]*:(?!\d+([/?#]|$))/i;

function search(text: string): string {
  return `https://duckduckgo.com/?q=${encodeURIComponent(text)}`;
}

// What the address bar's text opens: a web address as it is, a bare host
// with https (http for this Mac), anything else a DuckDuckGo search.
// Undefined for empty text and for addresses that are not web pages
// (javascript:, file:, data: and so on).
export function normalizeAddress(input: string): string | undefined {
  const text = input.trim();
  if (!text || text.length > MAX_INPUT) return undefined;
  const spaced = /\s/.test(text);
  if (!spaced && /^[a-z][a-z0-9+.-]*:\/\//i.test(text))
    return isWebUrl(text) ? text : undefined;
  if (spaced) return search(text);
  if (SCHEME_LIKE.test(text)) return undefined;
  const local = LOCAL_HOST.test(text);
  const host = text.split(/[/?#]/)[0];
  const hostLike = local || /^[^.\s]+(\.[^.\s]+)+(:\d+)?$/.test(host);
  if (!hostLike) return search(text);
  // 3.14 is a number, not a host.
  if (/^[\d.]+$/.test(host) && host.split('.').length !== 4)
    return search(text);
  const address = `${local ? 'http' : 'https'}://${text}`;
  try {
    new URL(address);
  } catch {
    return search(text);
  }
  return address;
}

// The address bar's text as it arrives over IPC: a short string, or nothing.
export function parseAddress(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= MAX_INPUT
    ? value
    : undefined;
}

export type Rect = { x: number; y: number; width: number; height: number };

const MAX_PIXELS = 100_000;

// The panel's rectangle as the renderer sends it (CSS pixels): four finite
// numbers, rounded and kept to 0 or more. Undefined for anything else.
export function parseRect(value: unknown): Rect | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { x, y, width, height } = value as Record<string, unknown>;
  const numbers = [x, y, width, height];
  if (!numbers.every((n) => typeof n === 'number' && Number.isFinite(n)))
    return undefined;
  const clamp = (n: unknown) =>
    Math.min(MAX_PIXELS, Math.max(0, Math.round(n as number)));
  return {
    x: clamp(x),
    y: clamp(y),
    width: clamp(width),
    height: clamp(height),
  };
}

// The window shows the app at a zoom (Settings > UI size), so the CSS pixels
// the page measured are `zoom` times as large in the window's own points,
// which is what a native view is placed in.
export function toWindowBounds(rect: Rect, zoom: number): Rect {
  const factor = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  return {
    x: Math.round(rect.x * factor),
    y: Math.round(rect.y * factor),
    width: Math.round(rect.width * factor),
    height: Math.round(rect.height * factor),
  };
}

// Electron's own user agent names Electron and the app, and some sites
// (Google's sign-in, for one) turn that away. This is the same agent as a
// plain Chrome sends.
export function chromeUserAgent(userAgent: string, appName: string): string {
  const escape = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const names = new Set(['Electron', appName, appName.replace(/\s+/g, '')]);
  const tokens = [...names].filter(Boolean).map(escape).join('|');
  return userAgent.replace(new RegExp(`\\s(?:${tokens})/\\S+`, 'g'), '').trim();
}

// This Mac or its own network: localhost, loopback, private, link-local and
// carrier-grade NAT (Tailscale) addresses, and .local names. Give it a URL's
// parsed hostname: the URL parser has already turned 0x7f.1 and 2130706433
// into 127.0.0.1. A trailing dot (localhost.) still reaches the same host.
// A name that only resolves to this Mac (DNS rebinding) can't be seen here.
export function isLocalHost(hostname: string): boolean {
  const host = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.endsWith('.local')) return true;
  if (host.includes(':')) {
    // IPv6: loopback, unique local (fc00::/7), link-local (fe80::/10), and
    // IPv4 inside IPv6, which is not worth telling apart.
    return (
      host === '::1' ||
      host === '::' ||
      /^f[cd][0-9a-f]{2}:/.test(host) ||
      /^fe[89ab][0-9a-f]:/.test(host) ||
      host.startsWith('::ffff:')
    );
  }
  const parts = host.split('.');
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p)))
    return false;
  const [a, b] = parts.map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

// Whether a navigation (not one the user typed) goes from a page out on the
// web to this Mac or its network. A page that is itself local may go where
// it likes.
export function blocksLocalNavigation(
  target: string,
  pageUrl: string,
): boolean {
  return (
    isWebUrl(target) &&
    isLocalHost(hostOf(target)) &&
    !isLocalHost(hostOf(pageUrl))
  );
}

// A page out on the web may not reach into this Mac or its network (its
// scripts, images and frames); one that is itself local may. The page the
// user opens is never blocked: they typed the address.
export function blocksLocalRequest(
  requestUrl: string,
  pageUrl: string,
  resourceType: string,
): boolean {
  if (resourceType === 'mainFrame') return false;
  return isLocalHost(hostOf(requestUrl)) && !isLocalHost(hostOf(pageUrl));
}
