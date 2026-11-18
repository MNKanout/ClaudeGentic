// Which URLs and origins belong to the app's own page. Media permission is
// granted only to these. `devServerUrl` is Vite's dev server in development;
// otherwise the page is the packaged index.html (file://, origin "null").
import { pathToFileURL } from 'node:url';

export type AppPage = { devServerUrl?: string; indexFile: string };

export function appOrigin(page: AppPage): string {
  return page.devServerUrl ? new URL(page.devServerUrl).origin : 'null';
}

// The page itself (any hash or query), and nothing else.
export function isAppUrl(page: AppPage, url: string): boolean {
  try {
    const parsed = new URL(url);
    if (page.devServerUrl) return parsed.origin === appOrigin(page);
    parsed.hash = '';
    parsed.search = '';
    return parsed.href === pathToFileURL(page.indexFile).href;
  } catch {
    return false;
  }
}

// Electron passes origins in several shapes (for example with a trailing
// slash), so compare parsed origins.
export function isAppOrigin(page: AppPage, origin: string): boolean {
  if (!page.devServerUrl) return origin.startsWith('file://');
  try {
    return new URL(origin).origin === appOrigin(page);
  } catch {
    return false;
  }
}
