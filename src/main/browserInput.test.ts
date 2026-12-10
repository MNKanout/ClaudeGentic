import { describe, expect, it } from 'vitest';
import {
  blocksLocalNavigation,
  blocksLocalRequest,
  chromeUserAgent,
  isLocalHost,
  isWebUrl,
  normalizeAddress,
  parseAddress,
  parseRect,
  toWindowBounds,
} from './browserInput';

describe('normalizeAddress', () => {
  it('opens a bare host over https', () => {
    expect(normalizeAddress('example.com')).toBe('https://example.com');
    expect(normalizeAddress('  docs.example.com/a?b=1#c ')).toBe(
      'https://docs.example.com/a?b=1#c',
    );
    expect(normalizeAddress('example.com:8080/x')).toBe(
      'https://example.com:8080/x',
    );
  });

  it('keeps web addresses as they are', () => {
    expect(normalizeAddress('http://localhost:3000/app')).toBe(
      'http://localhost:3000/app',
    );
    expect(normalizeAddress('https://example.com/a')).toBe(
      'https://example.com/a',
    );
  });

  it('opens this Mac over http', () => {
    expect(normalizeAddress('localhost:5173')).toBe('http://localhost:5173');
    expect(normalizeAddress('127.0.0.1:8000/x')).toBe(
      'http://127.0.0.1:8000/x',
    );
    expect(normalizeAddress('localhost')).toBe('http://localhost');
  });

  it('searches for words, spaces or a name without a dot', () => {
    expect(normalizeAddress('best pizza near me')).toBe(
      'https://duckduckgo.com/?q=best%20pizza%20near%20me',
    );
    expect(normalizeAddress('weather')).toBe(
      'https://duckduckgo.com/?q=weather',
    );
    expect(normalizeAddress('example.com is down')).toBe(
      'https://duckduckgo.com/?q=example.com%20is%20down',
    );
    expect(normalizeAddress('3.14')).toBe('https://duckduckgo.com/?q=3.14');
  });

  it('refuses anything that is not a web page', () => {
    for (const bad of [
      'javascript:alert(1)',
      'JavaScript://%0aalert(1)',
      'file:///etc/passwd',
      'data:text/html,<b>x</b>',
      'about:blank',
      'chrome://settings',
      'ftp://example.com',
      'mailto:a@example.com',
      '',
      '   ',
    ]) {
      expect(normalizeAddress(bad), bad).toBeUndefined();
    }
  });

  it('refuses text that is too long', () => {
    expect(normalizeAddress('a'.repeat(2049))).toBeUndefined();
  });
});

describe('isWebUrl', () => {
  it('is true for http and https only', () => {
    expect(isWebUrl('https://a.com')).toBe(true);
    expect(isWebUrl('http://localhost:1')).toBe(true);
    expect(isWebUrl('file:///x')).toBe(false);
    expect(isWebUrl('javascript:1')).toBe(false);
    expect(isWebUrl('nonsense')).toBe(false);
  });
});

describe('parseAddress', () => {
  it('takes a string of at most 2048 characters', () => {
    expect(parseAddress('a.com')).toBe('a.com');
    expect(parseAddress('a'.repeat(2048))).toBeDefined();
    expect(parseAddress('a'.repeat(2049))).toBeUndefined();
    expect(parseAddress(5)).toBeUndefined();
    expect(parseAddress(undefined)).toBeUndefined();
  });
});

describe('parseRect', () => {
  it('rounds and keeps the numbers to 0 or more', () => {
    expect(parseRect({ x: 10.4, y: 20.6, width: 300.5, height: -4 })).toEqual({
      x: 10,
      y: 21,
      width: 301,
      height: 0,
    });
  });

  it('refuses anything but four finite numbers', () => {
    expect(parseRect(null)).toBeUndefined();
    expect(parseRect('x')).toBeUndefined();
    expect(parseRect({ x: 1, y: 2, width: 3 })).toBeUndefined();
    expect(parseRect({ x: 1, y: 2, width: 3, height: '4' })).toBeUndefined();
    expect(parseRect({ x: NaN, y: 0, width: 1, height: 1 })).toBeUndefined();
    expect(
      parseRect({ x: 0, y: 0, width: Infinity, height: 1 }),
    ).toBeUndefined();
  });

  it('caps absurd sizes', () => {
    expect(parseRect({ x: 0, y: 0, width: 1e12, height: 1 })?.width).toBe(
      100000,
    );
  });
});

describe('toWindowBounds', () => {
  const rect = { x: 100, y: 50, width: 400, height: 300 };

  it('multiplies by the UI zoom and rounds', () => {
    expect(toWindowBounds(rect, 1)).toEqual(rect);
    expect(toWindowBounds(rect, 1.25)).toEqual({
      x: 125,
      y: 63,
      width: 500,
      height: 375,
    });
    expect(toWindowBounds({ ...rect, x: 101 }, 0.9).x).toBe(91);
  });

  it('treats a bad zoom as 1', () => {
    expect(toWindowBounds(rect, 0)).toEqual(rect);
    expect(toWindowBounds(rect, NaN)).toEqual(rect);
  });
});

describe('chromeUserAgent', () => {
  const electron =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) ClaudeGentic/0.1.0 Chrome/146.0.0.0 Electron/45.3.4 Safari/537.36';

  it('drops the Electron and app names', () => {
    expect(chromeUserAgent(electron, 'ClaudeGentic')).toBe(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36',
    );
  });

  it('copes with a name that has spaces', () => {
    expect(
      chromeUserAgent(
        'A/1 (KHTML) Claude Gentic/1.0 Chrome/1 Electron/2 Safari/3',
        'Claude Gentic',
      ),
    ).toBe('A/1 (KHTML) Chrome/1 Safari/3');
  });
});

describe('isLocalHost', () => {
  it('knows this Mac and its network', () => {
    for (const host of [
      'localhost',
      'app.localhost',
      'printer.local',
      '127.0.0.1',
      '127.9.9.9',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '169.254.169.254',
      '0.0.0.0',
      '[::1]',
      '::1',
      'fd12::1',
      'fe80::1',
      '::ffff:7f00:1',
      'localhost.',
      'a.localhost.',
      'x.local.',
      '100.64.0.1',
      '100.127.255.255',
    ])
      expect(isLocalHost(host), host).toBe(true);
  });

  it('sees through the forms the URL parser normalises', () => {
    for (const url of [
      'http://2130706433/',
      'http://0x7f.1/',
      'http://017700000001/',
      'http://[::ffff:127.0.0.1]/',
      'http://localhost.:8080/',
    ])
      expect(isLocalHost(new URL(url).hostname), url).toBe(true);
  });

  it('lets the rest of the web through', () => {
    for (const host of [
      'example.com',
      '8.8.8.8',
      '172.32.0.1',
      '172.15.0.1',
      '192.169.0.1',
      '11.0.0.1',
      '100.63.0.1',
      '100.128.0.1',
      'example.com.',
      'notlocal.com',
      '2606:4700::1',
      '',
    ])
      expect(isLocalHost(host), host).toBe(false);
  });
});

describe('blocksLocalRequest', () => {
  it('blocks a web page reaching into this Mac', () => {
    expect(
      blocksLocalRequest('http://127.0.0.1:9/x', 'https://evil.com', 'xhr'),
    ).toBe(true);
    expect(
      blocksLocalRequest('http://192.168.1.1/', 'https://evil.com', 'subFrame'),
    ).toBe(true);
    expect(blocksLocalRequest('http://localhost/', '', 'image')).toBe(true);
  });

  it('lets the opened page itself and local pages through', () => {
    expect(
      blocksLocalRequest(
        'http://localhost:3000/',
        'https://a.com',
        'mainFrame',
      ),
    ).toBe(false);
    expect(
      blocksLocalRequest(
        'http://localhost:3000/api',
        'http://localhost:3000/',
        'xhr',
      ),
    ).toBe(false);
    expect(
      blocksLocalRequest('http://10.0.0.5/a', 'http://192.168.0.2/', 'script'),
    ).toBe(false);
    expect(
      blocksLocalRequest(
        'https://cdn.example.com/a.js',
        'https://a.com',
        'script',
      ),
    ).toBe(false);
  });
});

describe('blocksLocalNavigation', () => {
  const web = 'https://example.com/';
  it('stops a page on the web from going to this Mac or its network', () => {
    for (const target of [
      'http://localhost:3000/',
      'http://127.0.0.1:1234/v1',
      'http://10.0.0.5/',
      'http://100.64.1.1/',
      'http://nas.local/',
      'http://[::1]/',
    ])
      expect(blocksLocalNavigation(target, web), target).toBe(true);
  });

  it('leaves the web, non-web addresses and local pages alone', () => {
    expect(blocksLocalNavigation('https://other.org/', web)).toBe(false);
    expect(blocksLocalNavigation('javascript:alert(1)', web)).toBe(false);
    expect(
      blocksLocalNavigation('http://localhost:2/', 'http://localhost:1/'),
    ).toBe(false);
    // A first page, or a blank one, is not a page on the web either way.
    expect(blocksLocalNavigation('https://example.com/', '')).toBe(false);
  });
});
