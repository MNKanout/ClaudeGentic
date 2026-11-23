// Monaco, the editor inside VS Code, loaded from the app itself: no CDN, it
// works offline, and nothing remote under the CSP. Only the core editor,
// syntax colors, its icons, the diff editor's actions, find, folding and
// copy are loaded, not the language services (the TypeScript, CSS and JSON
// checkers): the code view is read-only, and they'd underline "errors" that
// the project's own tools judge differently.
import { loader } from '@monaco-editor/react';
import * as monaco from 'monaco-editor/editor/editor.api';
import 'monaco-editor/languages/definitions/register.all';
import 'monaco-editor/features/codicon/register';
import 'monaco-editor/features/diffEditor/register';
import 'monaco-editor/features/find/register';
import 'monaco-editor/features/folding/register';
import 'monaco-editor/features/clipboard/register';
import EditorWorker from 'monaco-editor/editor/editor.worker?worker';

// The one worker the editor needs: it computes the diffs.
self.MonacoEnvironment = { getWorker: () => new EditorWorker() };
loader.config({ monaco });

// The language for a file's syntax colors, from its name; plain text if
// Monaco doesn't know it.
export function languageFor(file: string): string {
  const name = file.split('/').pop()?.toLowerCase() ?? '';
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot) : '';
  for (const lang of monaco.languages.getLanguages()) {
    if (lang.filenames?.some((f) => f.toLowerCase() === name)) return lang.id;
    if (ext && lang.extensions?.some((e) => e.toLowerCase() === ext))
      return lang.id;
  }
  return 'plaintext';
}

export type { monaco };
