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
