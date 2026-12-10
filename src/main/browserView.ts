// The built-in browser: one native web page inside the main window, which
// the user browses, clicks in and logs in to. The view has its own session
// (its logins last across restarts) and none of the app's powers: no
// preload, no Node, no permissions, no downloads, and web pages only.
//
// The small API (open, back, forward, reload, url, title, webContents) is
// what an agent will use later to drive the same page.
import {
  type BrowserWindow,
  type Session,
  type WebContents,
  WebContentsView,
  app,
  session,
} from 'electron';
import type { BrowserState } from '../shared/types';
import {
  type Rect,
  blocksLocalRequest,
  chromeUserAgent,
  isWebUrl,
  normalizeAddress,
  toWindowBounds,
} from './browserInput';

const PARTITION = 'persist:browser';

const configured = new WeakSet<Session>();

// Said once for the session: sites can ask for nothing, download nothing,
// and see a plain Chrome.
function configureSession(): Session {
  const ses = session.fromPartition(PARTITION);
  if (configured.has(ses)) return ses;
  configured.add(ses);
  ses.setPermissionRequestHandler((_contents, _permission, callback) =>
    callback(false),
  );
  ses.setPermissionCheckHandler(() => false);
  ses.on('will-download', (_event, item) => item.cancel());
  ses.setDevicePermissionHandler(() => false);
  ses.setDisplayMediaRequestHandler((_request, callback) => callback({}));
  // A web page may not reach into this Mac or its network.
  ses.webRequest.onBeforeRequest((details, callback) =>
    callback({
      cancel: blocksLocalRequest(
        details.url,
        details.webContents?.getURL() ?? '',
        details.resourceType,
      ),
    }),
  );
  // Logins are written out every 30 seconds or so; also when the app ends.
  app.on('before-quit', () => void ses.cookies.flushStore());
  ses.setUserAgent(chromeUserAgent(ses.getUserAgent(), app.getName()));
  return ses;
}

export class BrowserPanel {
  private view: WebContentsView | undefined;
  private wanted = false;
  private rect: Rect | undefined;
  // The address asked for last: shown when a page fails to load (the
  // error page's own address is no use to the user).
  private asked = '';
  private last = '';

  constructor(
    private readonly window: BrowserWindow,
    private readonly onChange: () => void,
    private readonly devTools: boolean,
  ) {}

  // The page's contents, for whoever drives it (undefined until opened).
  get webContents(): WebContents | undefined {
    return this.view?.webContents;
  }

  get url(): string {
    return this.snapshot()?.url ?? '';
  }

  get title(): string {
    return this.snapshot()?.title ?? '';
  }

  // What the panel shows; undefined until a page has been opened.
  snapshot(): BrowserState | undefined {
    const contents = this.webContents;
    if (!contents || contents.isDestroyed()) return undefined;
    const url = contents.getURL();
    return {
      url: url.startsWith('chrome-error:') ? this.asked : url,
      title: contents.getTitle(),
      loading: contents.isLoading(),
      canGoBack: contents.navigationHistory.canGoBack(),
      canGoForward: contents.navigationHistory.canGoForward(),
    };
  }

  // The panel is on screen or not. The page itself stays loaded.
  show(visible: boolean): void {
    this.wanted = visible;
    this.layout();
  }

  // The panel's rectangle in the page's CSS pixels.
  setBounds(rect: Rect): void {
    this.rect = rect;
    this.layout();
  }

  // What the user typed: an address, or words to search for.
  navigate(input: string): void {
    const address = normalizeAddress(input);
    if (address) this.open(address);
  }

  // Opens a web address (http or https only).
  open(url: string): void {
    if (!isWebUrl(url)) return;
    this.asked = url;
    this.ensure()
      .webContents.loadURL(url)
      // A navigation cut short by the next one rejects; nothing to do.
      .catch(() => {});
    this.layout();
    this.changed();
  }

  back(): void {
    const history = this.webContents?.navigationHistory;
    if (history?.canGoBack()) history.goBack();
  }

  forward(): void {
    const history = this.webContents?.navigationHistory;
    if (history?.canGoForward()) history.goForward();
  }

  // Reload, or stop if the page is still loading.
  reload(): void {
    const contents = this.webContents;
    if (!contents) return;
    if (contents.isLoading()) contents.stop();
    else contents.reload();
  }

  destroy(): void {
    const view = this.view;
    this.view = undefined;
    if (!view || view.webContents.isDestroyed()) return;
    if (!this.window.isDestroyed())
      this.window.contentView.removeChildView(view);
    view.webContents.close();
    void view.webContents.session.cookies.flushStore();
  }

  // Made on the first page opened, so nothing runs before it is needed.
  private ensure(): WebContentsView {
    if (this.view) return this.view;
    const view = new WebContentsView({
      webPreferences: {
        session: configureSession(),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        devTools: this.devTools,
      },
    });
    const contents = view.webContents;
    // Web pages only; a link that opens a new window opens here instead.
    // (will-frame-navigate covers the main frame and every frame in it.)
    contents.on('will-frame-navigate', (event) => {
      if (!isWebUrl(event.url)) event.preventDefault();
    });
    contents.on('will-redirect', (event) => {
      if (!isWebUrl(event.url)) event.preventDefault();
    });
    contents.on('will-attach-webview', (event) => event.preventDefault());
    contents.setWindowOpenHandler(({ url }) => {
      if (isWebUrl(url)) this.open(url);
      return { action: 'deny' };
    });
    const changed = () => this.changed();
    contents.on('did-navigate', changed);
    contents.on('did-navigate-in-page', changed);
    contents.on('page-title-updated', changed);
    contents.on('did-start-loading', changed);
    contents.on('did-stop-loading', changed);
    // A page that failed to load: show the address that was tried.
    contents.on('did-fail-load', (_event, _code, _text, url, isMainFrame) => {
      if (isMainFrame && isWebUrl(url)) this.asked = url;
      changed();
    });
    contents.on('render-process-gone', changed);
    this.window.contentView.addChildView(view);
    this.view = view;
    return view;
  }

  // Tells the window only when what it shows has changed.
  private changed(): void {
    const now = JSON.stringify(this.snapshot() ?? null);
    if (now === this.last) return;
    this.last = now;
    this.onChange();
  }

  // The view sits over the panel's rectangle while the panel is on screen,
  // and is hidden otherwise. A page not yet opened has nothing to show, so
  // the panel's own empty state stays visible.
  layout(): void {
    const view = this.view;
    if (!view) return;
    const show = this.wanted && !!this.rect;
    if (this.rect)
      view.setBounds(
        toWindowBounds(this.rect, this.window.webContents.getZoomFactor()),
      );
    view.setVisible(show);
  }
}
