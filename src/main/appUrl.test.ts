import { describe, expect, it } from 'vitest';
import { appOrigin, isAppOrigin, isAppUrl } from './appUrl';

const dev = {
  devServerUrl: 'http://localhost:5173',
  indexFile: '/x/index.html',
};
const packaged = { indexFile: '/Applications/VO.app/renderer/index.html' };

describe('app page checks', () => {
  it('knows the app origin', () => {
    expect(appOrigin(dev)).toBe('http://localhost:5173');
    expect(appOrigin(packaged)).toBe('null');
  });

  it('accepts the dev origin with or without a trailing slash', () => {
    expect(isAppOrigin(dev, 'http://localhost:5173/')).toBe(true);
    expect(isAppOrigin(dev, 'http://localhost:5173')).toBe(true);
    expect(isAppOrigin(dev, 'http://localhost:5174/')).toBe(false);
    expect(isAppOrigin(dev, 'http://127.0.0.1:5173/')).toBe(false);
    expect(isAppOrigin(dev, 'not a url')).toBe(false);
    expect(isAppOrigin(packaged, 'file:///')).toBe(true);
    expect(isAppOrigin(packaged, 'https://evil.example')).toBe(false);
  });

  it('accepts only the app page itself', () => {
    expect(isAppUrl(dev, 'http://localhost:5173/')).toBe(true);
    expect(isAppUrl(dev, 'http://localhost:5173/#x')).toBe(true);
    expect(isAppUrl(dev, 'https://localhost:5173/')).toBe(false);
    const page = 'file:///Applications/VO.app/renderer/index.html';
    expect(isAppUrl(packaged, page)).toBe(true);
    expect(isAppUrl(packaged, `${page}?a=1#b`)).toBe(true);
    expect(isAppUrl(packaged, 'file:///Users/me/Downloads/evil.html')).toBe(
      false,
    );
    expect(isAppUrl(packaged, 'garbage')).toBe(false);
  });
});

// --- Round 3: edge cases ------------------------------------------------------

describe('app page checks, edge cases', () => {
  it('treats an empty dev server URL as a packaged build', () => {
    // main.ts passes MAIN_WINDOW_VITE_DEV_SERVER_URL || undefined, but an
    // empty string must not count as a dev server either.
    const page = { devServerUrl: '', indexFile: packaged.indexFile };
    expect(appOrigin(page)).toBe('null');
    expect(isAppOrigin(page, 'file:///')).toBe(true);
    expect(isAppOrigin(page, 'http://localhost:5173')).toBe(false);
  });

  it('refuses look-alike dev origins', () => {
    for (const origin of [
      'http://localhost:5173@evil.example/',
      'http://localhost:5173.evil.example/',
      'http://localhost.evil.example:5173/',
      'https://localhost:5173/',
      'ws://localhost:5173/',
      'http://[::1]:5173/',
      'null',
      '',
      'file:///',
    ]) {
      expect(isAppOrigin(dev, origin), origin).toBe(false);
      expect(isAppUrl(dev, origin), origin).toBe(false);
    }
  });

  it('accepts the dev origin however Electron spells it', () => {
    for (const url of [
      'http://LOCALHOST:5173/',
      'http://localhost:5173/main_window/index.html?x=1#y',
      'blob:http://localhost:5173/0c1d2e3f',
    ]) {
      expect(isAppOrigin(dev, url), url).toBe(true);
      expect(isAppUrl(dev, url), url).toBe(true);
    }
  });

  it('uses only the origin of a dev server URL with a path', () => {
    const page = { ...dev, devServerUrl: 'http://localhost:5173/main_window/' };
    expect(appOrigin(page)).toBe('http://localhost:5173');
    expect(isAppOrigin(page, 'http://localhost:5173/')).toBe(true);
  });

  it('matches a packaged index.html whose path has spaces', () => {
    // The product name is "Voice Orchestrator", so the app path has a space;
    // Chromium reports the page URL percent-encoded.
    const page = {
      indexFile:
        '/Applications/Voice Orchestrator.app/Contents/Resources/app.asar/.vite/renderer/main_window/index.html',
    };
    const url =
      'file:///Applications/Voice%20Orchestrator.app/Contents/Resources/app.asar/.vite/renderer/main_window/index.html';
    expect(isAppUrl(page, url)).toBe(true);
    expect(isAppUrl(page, `${url}#/`)).toBe(true);
    expect(isAppUrl(page, url.replace('%20', ' '))).toBe(true);
    // Same folder, another file; a sibling folder with a similar name.
    expect(isAppUrl(page, url.replace('index.html', 'other.html'))).toBe(false);
    expect(
      isAppUrl(
        page,
        url.replace('Voice%20Orchestrator', 'Voice%20Orchestrator2'),
      ),
    ).toBe(false);
    expect(isAppUrl(page, url.replace('index.html', 'index%2Ehtml'))).toBe(
      false,
    );
  });

  it('matches the packaged page only as a file: URL', () => {
    const page = 'file:///Applications/VO.app/renderer/index.html';
    expect(
      isAppUrl(
        packaged,
        'file://localhost/Applications/VO.app/renderer/index.html',
      ),
    ).toBe(true);
    expect(
      isAppUrl(packaged, page.replace('renderer/', 'renderer/../renderer/')),
    ).toBe(true);
    expect(
      isAppUrl(packaged, page.replace('file://', 'http://localhost')),
    ).toBe(false);
    expect(isAppUrl(packaged, `data:text/html,<p>${page}</p>`)).toBe(false);
    expect(isAppUrl(packaged, 'about:blank')).toBe(false);
    expect(isAppUrl(packaged, '')).toBe(false);
  });

  it('in a packaged build, the origin check passes any file: page', () => {
    // Chromium gives every file: page the same origin, so the permission
    // check can't tell them apart; the request handler (isAppUrl) can, and
    // the window never navigates away from the app's own page.
    expect(isAppOrigin(packaged, 'file:///')).toBe(true);
    expect(isAppOrigin(packaged, 'file:///Users/me/Downloads/evil.html')).toBe(
      true,
    );
    expect(isAppOrigin(packaged, 'null')).toBe(false);
    expect(isAppOrigin(packaged, 'http://localhost:5173')).toBe(false);
  });
});
