// The built-in browser as tools for agents: an in-process tool server that
// opens, reads, screenshots and (for leads) clicks and types in the same
// page the user sees in the Browser tab.
//
// Reading is free of cards; clicking and typing ask (see agentManager.ts).
// The page is untrusted: its text is handed over with a note saying so, the
// user types passwords and card details themselves, and a page out on the
// web can't send an agent to this Mac or its network.
import type { WebContents } from 'electron';
import { z } from 'zod';
import { isLocalHost } from './browserInput';
import {
  type PageElement,
  type PageRead,
  WORLD_ID,
  cardName,
  destination,
  fieldRefusal,
  leadsToLocal,
  oneLineText,
  openableUrl,
  pageCall,
  readResult,
  siteOf,
} from './browserPage';
import type { BrowserPanel } from './browserView';
import type { Sdk } from './sdk';

export const BROWSER_SERVER = 'browser';
// The tools that need no card: they only look at the page that is open. They
// are also all the main agent has. Open, search, back, click and type ask
// first, as WebFetch does.
export const BROWSER_FREE_TOOLS = ['browser_read', 'browser_screenshot'];

// How a tool is named to Claude Code.
export const browserToolId = (name: string): string =>
  `mcp__${BROWSER_SERVER}__${name}`;

const LOAD_MS = 15_000;
const SCREENSHOT_WIDTH = 1280;

// What the tools use of the panel (a fake in tests).
export type BrowserPage = Pick<
  BrowserPanel,
  'webContents' | 'prepare' | 'openAndWait' | 'back' | 'url' | 'title'
>;

export type BrowserToolOptions = {
  // The panel, if the window has one: agents start before the window may
  // exist, and it can close.
  getPanel: () => BrowserPage | undefined;
  // The page was opened or moved by a tool: show the user.
  reveal: () => void;
  // A lead's set (all seven tools); without it, the main agent's: read and
  // screenshot of the open page.
  acting: boolean;
  // How long to wait after a click for the page to move, and to read what a
  // card is about (tests shorten them).
  waits?: { quiet: number; max: number };
  labelMs?: number;
  // How long one call into the page, and one whole action, may take.
  timeouts?: { call: number; job: number };
};

// One set of tools, for one agent. The numbers it hands out are its own:
// another agent reading the same page doesn't renumber them.
export type BrowserTools = {
  server: ReturnType<Sdk['createSdkMcpServer']>;
  // What a call that asks is about, for its card: "Browser: click 'Sign in'
  // on github.com", or "Browser: open example.com/…" with the whole address
  // as the detail. Undefined for any other tool.
  label(
    toolName: string,
    input: Record<string, unknown>,
  ): Promise<ApprovalLabel> | undefined;
};

export type ApprovalLabel = { action: string; detail?: string } | undefined;

type Content =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

let sets = 0;

export function createBrowserTools(
  sdk: Sdk,
  options: BrowserToolOptions,
): BrowserTools {
  const owner = `browser-${++sets}`;
  const waits = options.waits ?? { quiet: 600, max: 5000 };
  const callMs = options.timeouts?.call ?? 10_000;
  const jobMs = options.timeouts?.job ?? 30_000;

  const panel = (): BrowserPage => {
    const found = options.getPanel();
    if (!found) throw new Error('The browser is not available right now.');
    return found;
  };
  // The open page, or an error saying there is none.
  const page = (): WebContents => {
    const contents = panel().webContents;
    if (!contents || contents.isDestroyed() || !contents.getURL())
      throw new Error(
        'No page is open yet. Open one with browser_open or browser_search.',
      );
    return contents;
  };
  const where = (): string =>
    `URL: ${panel().url}\nTitle: ${oneLineText(panel().title)}`;

  async function inPage<T>(
    contents: WebContents,
    method: string,
    args: unknown[],
    gesture = false,
  ): Promise<T> {
    try {
      return (await within(
        contents.executeJavaScriptInIsolatedWorld(
          WORLD_ID,
          [{ code: pageCall(method, owner, ...args) }],
          gesture,
        ),
        callMs,
        "The page didn't answer. Read the page again.",
      )) as T;
    } catch (err) {
      if (err instanceof TimeoutError) throw err;
      throw new Error('The page could not be reached. Read the page again.');
    }
  }

  // The element a number names, as it is now; an error if it is gone or
  // is not what it was when the page was read.
  async function element(
    contents: WebContents,
    n: number,
  ): Promise<PageElement> {
    const found = await inPage<PageElement | null>(contents, 'info', [n]);
    if (!found)
      throw new Error(
        `There is no element [${n}] on this page now. Read the page again.`,
      );
    if (found.changed)
      throw new Error(
        `Element [${n}] has changed since the page was read. Read the page again.`,
      );
    return found;
  }

  const opened = (url: string): Promise<Content[]> =>
    serial(panel(), jobMs, async () => {
      const shown = panel();
      const contents = shown.prepare();
      options.reveal();
      // Never a redirect to this Mac or its network.
      const guard = guardLocal(contents, true);
      try {
        await shown.openAndWait(url, LOAD_MS);
      } finally {
        guard.stop();
      }
      if (guard.blocked) throw new Error(LOCAL_BLOCKED);
      return text(where());
    });

  const run = async (work: () => Promise<Content[]>) => {
    try {
      return { content: await work() };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        content: [{ type: 'text' as const, text: message }],
        isError: true,
      };
    }
  };

  const common = [
    sdk.tool(
      'browser_open',
      "Open a web address in the user's browser panel (https only; never this Mac or its network).",
      { url: z.string().describe('The address, such as https://example.com') },
      ({ url }) => run(() => opened(openableUrl(url).href)),
    ),
    sdk.tool(
      'browser_search',
      'Search the web (DuckDuckGo) in the browser panel.',
      { query: z.string().min(1).describe('What to search for') },
      ({ query }) =>
        run(() =>
          opened(`https://duckduckgo.com/?q=${encodeURIComponent(query)}`),
        ),
    ),
    sdk.tool(
      'browser_read',
      'Read the open page: its text, and its links, buttons and fields, each with a number for browser_click and browser_type. The numbers change on every read.',
      {},
      () =>
        run(async () => {
          const read = await inPage<PageRead>(page(), 'read', []);
          return text(readResult(read));
        }),
    ),
    sdk.tool(
      'browser_screenshot',
      'A picture of the open page, to see how it looks.',
      {},
      () =>
        run(async () => {
          const contents = page();
          let image = await capture(contents);
          if (!image) {
            // A page that is hidden may have nothing drawn to capture: show
            // the Browser tab, and try once more.
            options.reveal();
            await new Promise((resolve) => setTimeout(resolve, waits.quiet));
            image = await capture(contents);
          }
          if (!image)
            throw new Error(
              'The page could not be captured. The Browser tab may be hidden behind Settings or Plugins: close it and try again.',
            );
          const wide = image.getSize().width > SCREENSHOT_WIDTH;
          const shown = wide
            ? image.resize({ width: SCREENSHOT_WIDTH })
            : image;
          return [
            ...text(`Screenshot of the page.\n${where()}`),
            {
              type: 'image' as const,
              data: shown.toPNG().toString('base64'),
              mimeType: 'image/png',
            },
          ];
        }),
    ),
    sdk.tool('browser_back', 'Go back one page. Asks the user first.', {}, () =>
      run(() =>
        serial(panel(), jobMs, async () => {
          const contents = page();
          // Not back to this Mac from a page on the web (a history entry
          // may be one the user opened).
          const target = backTarget(contents);
          if (target && leadsToLocal(target, contents.getURL()))
            throw new Error(LOCAL_BLOCKED);
          const { blocked } = await afterNavigation(contents, waits, async () =>
            panel().back(),
          );
          if (blocked) throw new Error(LOCAL_BLOCKED);
          return text(`${where()}\nThe numbers changed: read the page again.`);
        }),
      ),
    ),
  ];

  const acting = [
    sdk.tool(
      'browser_click',
      'Click an element by its number from the last browser_read. Asks the user first.',
      { n: z.number().int().min(1).describe('The element number') },
      ({ n }) =>
        run(() =>
          serial(panel(), jobMs, async () => {
            const contents = page();
            const found = await element(contents, n);
            if (found.disabled) throw new Error(`Element [${n}] is disabled.`);
            if (leadsToLocal(found.target, contents.getURL()))
              throw new Error(LOCAL_BLOCKED);
            const { result, blocked } = await afterNavigation(
              contents,
              waits,
              () => inPage<string>(contents, 'click', [n], true),
            );
            failed(result, n);
            if (blocked) throw new Error(LOCAL_BLOCKED);
            return text(
              `Clicked [${n}] ${JSON.stringify(oneLineText(found.label))}.\n${where()}\nThe numbers changed: read the page again.`,
            );
          }),
        ),
    ),
    sdk.tool(
      'browser_type',
      'Type into a text field by its number from the last browser_read, replacing what is there. Asks the user first. Never for passwords, card details or codes: the user types those.',
      {
        n: z.number().int().min(1).describe('The field number'),
        text: z.string().max(2000).describe('What to type'),
        submit: z
          .boolean()
          .optional()
          .describe('Send the form (press Enter) afterwards'),
      },
      (args) =>
        run(() =>
          serial(panel(), jobMs, async () => {
            const { n, submit } = args;
            const contents = page();
            const found = await element(contents, n);
            const refused =
              found.tag === 'input' || found.tag === 'textarea'
                ? fieldRefusal(found)
                : undefined;
            if (refused)
              throw new Error(
                `Element [${n}] is ${refused}. The user types that themselves: ask them to.`,
              );
            if (found.disabled) throw new Error(`Element [${n}] is disabled.`);
            if (submit && leadsToLocal(found.target, contents.getURL()))
              throw new Error(LOCAL_BLOCKED);
            const { result, blocked } = await afterNavigation(
              contents,
              submit ? waits : { quiet: 0, max: 0 },
              () =>
                inPage<string>(
                  contents,
                  'type',
                  [n, args.text, !!submit],
                  true,
                ),
            );
            failed(result, n);
            if (blocked) throw new Error(LOCAL_BLOCKED);
            return text(
              `Typed into [${n}] ${JSON.stringify(oneLineText(found.label))}.${submit ? `\n${where()}\nThe numbers changed: read the page again.` : ''}`,
            );
          }),
        ),
    ),
  ];

  const server = sdk.createSdkMcpServer({
    name: BROWSER_SERVER,
    tools: options.acting
      ? [...common, ...acting]
      : common.filter((t) => BROWSER_FREE_TOOLS.includes(t.name)),
  });

  return {
    server,
    label(toolName, input) {
      const reach = (verb: string, shown: string, detail: string) =>
        Promise.resolve({
          action: `Browser: ${verb} ${shown}`,
          detail: `Browser: ${verb} ${detail}`,
        });
      if (
        toolName === browserToolId('browser_open') &&
        typeof input.url === 'string'
      ) {
        const url = input.url.trim();
        return reach('open', shortAddress(url), url);
      }
      if (
        toolName === browserToolId('browser_search') &&
        typeof input.query === 'string'
      ) {
        const query = oneLineText(input.query);
        return reach('search', `'${query.slice(0, 60)}'`, `'${query}'`);
      }
      if (toolName === browserToolId('browser_back')) {
        let target: string | undefined;
        try {
          target = backTarget(page());
        } catch {
          target = undefined;
        }
        return Promise.resolve(
          target
            ? {
                action: `Browser: go back to ${shortAddress(target)}`,
                detail: `Browser: go back to ${target}`,
              }
            : { action: 'Browser: go back' },
        );
      }
      const click = toolName === browserToolId('browser_click');
      if (!click && toolName !== browserToolId('browser_type'))
        return undefined;
      const n = input.n;
      if (typeof n !== 'number') return undefined;
      const verb = click ? 'click' : 'type into';
      const generic = { action: `Browser: ${verb} element ${n}` };
      const read = (async (): Promise<ApprovalLabel> => {
        try {
          const contents = page();
          const found = await inPage<PageElement | null>(contents, 'info', [n]);
          const site = siteOf(contents.getURL());
          if (!found)
            return { action: `Browser: ${verb} element ${n} on ${site}` };
          const name = cardName(found) || `element ${n}`;
          const goes =
            click || input.submit === true
              ? destination(found.target, contents.getURL())
              : '';
          return {
            action: `Browser: ${verb} ${name} on ${site}${goes ? ` → ${goes}` : ''}${found.changed ? ' (the page changed)' : ''}`,
          };
        } catch {
          return generic;
        }
      })();
      // A page that doesn't answer shouldn't hold the card back.
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<ApprovalLabel>((resolve) => {
        timer = setTimeout(() => resolve(generic), options.labelMs ?? 1500);
      });
      return Promise.race([read, late]).finally(() => clearTimeout(timer));
    },
  };
}

// "example.com/path…" for a card's first line.
function shortAddress(url: string): string {
  try {
    const { host, pathname } = new URL(url);
    const short = `${host.replace(/^www\./, '')}${pathname === '/' ? '' : pathname}`;
    return short.length > 50 ? `${short.slice(0, 49)}…` : `${short}…`;
  } catch {
    return oneLineText(url).slice(0, 50);
  }
}

const LOCAL_BLOCKED =
  'That leads to an address on this Mac or its network, which only the user opens.';

// The page as a picture, or undefined if none could be taken.
async function capture(contents: WebContents) {
  try {
    const image = await contents.capturePage();
    return image.isEmpty() ? undefined : image;
  } catch {
    return undefined;
  }
}

// One action on the page at a time, whoever asks: two agents' loads and
// clicks would otherwise cancel each other.
const chains = new WeakMap<object, Promise<unknown>>();
// A job that hangs gives up after `ms`, so it never blocks the ones behind it.
function serial<T>(
  key: object,
  ms: number,
  work: () => Promise<T>,
): Promise<T> {
  const job = () => within(work(), ms, 'The browser took too long. Try again.');
  const next = (chains.get(key) ?? Promise.resolve()).then(job, job);
  chains.set(
    key,
    next.catch(() => {}),
  );
  return next;
}

class TimeoutError extends Error {}

// `promise`, or an error after `ms`.
function within<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(message)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

// The address the page would go back to, if there is one.
function backTarget(contents: WebContents): string | undefined {
  try {
    const history = contents.navigationHistory;
    return history.getEntryAtIndex(history.getActiveIndex() - 1)?.url;
  } catch {
    return undefined;
  }
}

const text = (value: string): Content[] => [{ type: 'text', text: value }];

function failed(result: string, n: number): void {
  if (result === 'ok') return;
  throw new Error(
    result === 'not a field'
      ? `Element [${n}] is not a text field.`
      : `Element [${n}] has changed or gone. Read the page again.`,
  );
}

// While a tool moves the page: refuse a way into this Mac or its network
// (`strict`, for a tool that opens an address; otherwise only from a page
// out on the web, as the user may follow a link on a page of their own).
function guardLocal(contents: WebContents, strict: boolean) {
  const guard = { blocked: false, stop: () => {} };
  const block = (event: {
    url: string;
    isMainFrame?: boolean;
    preventDefault: () => void;
  }) => {
    // Frames inside the page are the session's to filter (blocksLocalRequest).
    if (strict && event.isMainFrame === false) return;
    const target = (() => {
      try {
        return new URL(event.url).hostname;
      } catch {
        return '';
      }
    })();
    const refuse = strict
      ? isLocalHost(target)
      : leadsToLocal(event.url, contents.getURL());
    if (!refuse) return;
    guard.blocked = true;
    event.preventDefault();
  };
  contents.on('will-frame-navigate', block);
  contents.on('will-redirect', block);
  guard.stop = () => {
    contents.off('will-frame-navigate', block);
    contents.off('will-redirect', block);
  };
  return guard;
}

// Runs `action`, then waits for the page to move on if it does: quiet for
// `quiet` ms means nothing is loading; never longer than `max`.
async function afterNavigation<T>(
  contents: WebContents,
  waits: { quiet: number; max: number },
  action: () => Promise<T> | T,
): Promise<{ result: T; blocked: boolean }> {
  const guard = guardLocal(contents, false);
  let loading = contents.isLoading();
  let began = false;
  const onStart = () => {
    began = true;
    loading = true;
  };
  const onStop = () => {
    loading = false;
  };
  contents.on('did-start-loading', onStart);
  contents.on('did-stop-loading', onStop);
  try {
    const result = await action();
    const start = Date.now();
    for (;;) {
      const waited = Date.now() - start;
      if (waited >= waits.max) break;
      if (!loading && (began || waited >= waits.quiet)) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return { result, blocked: guard.blocked };
  } finally {
    guard.stop();
    contents.off('did-start-loading', onStart);
    contents.off('did-stop-loading', onStop);
  }
}
