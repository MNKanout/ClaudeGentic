import { DiffEditor, type DiffEditorProps, Editor } from '@monaco-editor/react';
import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import type { ChangedFile, FileEntry, FileView } from '../shared/types';
import {
  CODE_MODES,
  type CodeMode,
  STATUS_LABEL,
  folderHasChanges,
  showFor,
} from './codeShow';
import {
  ChevronRightIcon,
  FileIcon,
  FolderIcon,
  PanelLeftIcon,
  RefreshIcon,
} from './icons';
import { languageFor, type monaco } from './monaco';
import { usePersistentFlag } from './usePersistentFlag';

// The Projects view of one project: its files, what the agents changed since
// the last commit, and each file in Monaco (read-only). A change shows as the
// whole file with the changes marked, only the changed parts, or old and new
// side by side.

function savedMode(): CodeMode {
  try {
    const saved = localStorage.getItem('vo-code-mode');
    return saved === 'changes' || saved === 'side' ? saved : 'full';
  } catch {
    return 'full';
  }
}

function useDark(): boolean {
  const query = '(prefers-color-scheme: dark)';
  const [dark, setDark] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const update = () => setDark(media.matches);
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  return dark;
}

const EDITOR_OPTIONS = {
  readOnly: true,
  domReadOnly: true,
  minimap: { enabled: false },
  scrollBeyondLastLine: false,
  fontSize: 12.5,
  lineNumbersMinChars: 4,
  renderLineHighlight: 'none' as const,
  automaticLayout: true,
};

// Monaco's diff editor, read-only. @monaco-editor/react disposes the two
// texts before the diff editor that shows them when it unmounts, which
// Monaco reports as an error; it keeps them here and they're disposed just
// after the editor is gone.
function ReadOnlyDiff(props: DiffEditorProps) {
  const models = useRef<monaco.editor.IDiffEditorModel | null>(null);
  useEffect(
    () => () => {
      const held = models.current;
      setTimeout(() => {
        held?.original.dispose();
        held?.modified.dispose();
      });
    },
    [],
  );
  return (
    <DiffEditor
      {...props}
      keepCurrentOriginalModel
      keepCurrentModifiedModel
      onMount={(editor) => {
        models.current = editor.getModel();
      }}
    />
  );
}

export default function CodeView({
  project,
  busy,
}: {
  project: string;
  // Whether one of the project's agents is working: the view refreshes when
  // they're all done.
  busy: boolean;
}) {
  const [changes, setChanges] = useState<ChangedFile[]>([]);
  const [isGit, setIsGit] = useState(true);
  const [folders, setFolders] = useState<Record<string, FileEntry[]>>({});
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<string>();
  const [file, setFile] = useState<FileView>();
  const [problem, setProblem] = useState<string>();
  const [mode, setMode] = useState<CodeMode>(savedMode);
  // The file tree folded to a thin strip, so the code gets the whole width.
  const [treeFolded, setTreeFolded] = usePersistentFlag('vo-fold-code-tree');
  const dark = useDark();
  // Answers for a project you've since left are dropped.
  const current = useRef(project);
  current.current = project;

  const loadFolder = useCallback(
    async (dir: string) => {
      const entries = await window.api.listFiles(project, dir);
      if (current.current === project)
        setFolders((f) => ({ ...f, [dir]: entries }));
    },
    [project],
  );

  const loadFile = useCallback(
    async (path: string) => {
      try {
        const view = await window.api.readFile(project, path);
        if (current.current !== project) return;
        setFile(view);
        setProblem(undefined);
      } catch (err) {
        if (current.current !== project) return;
        setFile(undefined);
        setProblem(err instanceof Error ? err.message : String(err));
      }
    },
    [project],
  );

  const loadChanges = useCallback(async () => {
    const result = await window.api.changedFiles(project);
    if (current.current !== project) return [];
    setIsGit(result.git);
    const sorted = [...result.files].sort((a, b) =>
      a.path.localeCompare(b.path),
    );
    setChanges(sorted);
    return sorted;
  }, [project]);

  // A new project: start over, and open its first changed file.
  useEffect(() => {
    setFolders({});
    setOpen(new Set());
    setSelected(undefined);
    setFile(undefined);
    setProblem(undefined);
    void loadFolder('').catch((err) => setProblem(String(err)));
    void loadChanges().then((list) => {
      if (list[0]) setSelected(list[0].path);
    });
  }, [loadFolder, loadChanges]);

  useEffect(() => {
    if (selected) void loadFile(selected);
  }, [selected, loadFile]);

  const refresh = useCallback(() => {
    void loadChanges();
    for (const dir of ['', ...open]) void loadFolder(dir).catch(() => {});
    if (selected) void loadFile(selected);
  }, [loadChanges, loadFolder, loadFile, open, selected]);

  // Refresh once the project's agents finish a turn.
  const wasBusy = useRef(busy);
  useEffect(() => {
    if (wasBusy.current && !busy) refresh();
    wasBusy.current = busy;
  }, [busy, refresh]);

  const pickMode = (next: CodeMode) => {
    setMode(next);
    try {
      localStorage.setItem('vo-code-mode', next);
    } catch {
      // Not remembered; fine.
    }
  };

  const toggleFolder = (dir: string) => {
    setOpen((was) => {
      const next = new Set(was);
      if (next.has(dir)) next.delete(dir);
      else {
        next.add(dir);
        if (!folders[dir]) void loadFolder(dir).catch(() => {});
      }
      return next;
    });
  };

  const statusOf = new Map(changes.map((c) => [c.path, c.status]));

  const tree = (dir: string, depth: number): ReactNode =>
    (folders[dir] ?? []).map((entry) => {
      const indent = { paddingLeft: 8 + depth * 12 };
      if (entry.dir) {
        const isOpen = open.has(entry.path);
        return (
          <div key={entry.path}>
            <button
              type="button"
              className={`code-row${entry.heavy ? ' code-row--heavy' : ''}`}
              style={indent}
              onClick={() => toggleFolder(entry.path)}
              aria-expanded={isOpen}
              data-testid={`code-folder-${entry.path}`}
            >
              <ChevronRightIcon
                size={12}
                className={`code-chevron${isOpen ? ' open' : ''}`}
              />
              <FolderIcon size={13} />
              <span className="code-row-name">{entry.name}</span>
              {folderHasChanges(entry.path, changes) && (
                <span className="code-dot" aria-label="Has changes" />
              )}
            </button>
            {isOpen && tree(entry.path, depth + 1)}
          </div>
        );
      }
      const status = statusOf.get(entry.path);
      return (
        <button
          key={entry.path}
          type="button"
          className={`code-row${selected === entry.path ? ' selected' : ''}`}
          style={{ ...indent, paddingLeft: indent.paddingLeft + 16 }}
          onClick={() => setSelected(entry.path)}
          data-testid={`code-file-${entry.path}`}
        >
          <FileIcon size={13} />
          <span
            className={`code-row-name${status ? ` code-status-${status}` : ''}`}
          >
            {entry.name}
          </span>
          {status && (
            <span
              className={`code-badge code-status-${status}`}
              title={STATUS_LABEL[status]}
            >
              {status}
            </span>
          )}
        </button>
      );
    });

  const show =
    file && file.path === selected
      ? showFor(file, statusOf.get(file.path))
      : undefined;
  const language = selected ? languageFor(selected) : 'plaintext';
  const theme = dark ? 'vs-dark' : 'vs';

  return (
    <div
      className={`code-view${treeFolded ? ' code-view--tree-folded' : ''}`}
      data-testid="code-view"
    >
      {treeFolded ? (
        <div className="fold-strip">
          <button
            type="button"
            className="panel-toggle"
            onClick={() => setTreeFolded(false)}
            aria-label="Show the files"
            title="Show the files"
            data-testid="unfold-code-tree"
          >
            <PanelLeftIcon size={15} />
          </button>
        </div>
      ) : (
        <aside className="code-tree" aria-label="Files">
          <div className="code-tree-head">
            <span>Changes{isGit ? ` · ${changes.length}` : ''}</span>
            <span className="code-tree-actions">
              <button
                type="button"
                className="code-refresh"
                onClick={() => setTreeFolded(true)}
                aria-label="Hide the files"
                title="Hide the files"
                data-testid="fold-code-tree"
              >
                <PanelLeftIcon size={13} />
              </button>
              <button
                type="button"
                className="code-refresh"
                onClick={refresh}
                aria-label="Refresh"
                title="Refresh"
                data-testid="code-refresh"
              >
                <RefreshIcon size={13} />
              </button>
            </span>
          </div>
          {!isGit ? (
            <p className="code-tree-note">
              Not a git project, so changes aren't tracked.
            </p>
          ) : changes.length === 0 ? (
            <p className="code-tree-note">No changes since the last commit.</p>
          ) : (
            changes.map((c) => (
              <button
                key={c.path}
                type="button"
                className={`code-row${selected === c.path ? ' selected' : ''}`}
                onClick={() => setSelected(c.path)}
                title={`${c.path} · ${STATUS_LABEL[c.status]}`}
                data-testid={`code-change-${c.path}`}
              >
                <FileIcon size={13} />
                <span className={`code-row-name code-status-${c.status}`}>
                  {c.path.split('/').pop()}
                </span>
                <span className="code-row-dir">
                  {c.path.includes('/')
                    ? c.path.slice(0, c.path.lastIndexOf('/'))
                    : ''}
                </span>
                <span className={`code-badge code-status-${c.status}`}>
                  {c.status}
                </span>
              </button>
            ))
          )}
          <div className="code-tree-head">
            <span>Files</span>
          </div>
          {tree('', 0)}
        </aside>
      )}

      <section className="code-main">
        <header className="code-main-head">
          <span className="code-path" title={selected}>
            {selected ?? 'Pick a file'}
          </span>
          {show?.kind === 'diff' && (
            <div
              className="code-modes"
              role="tablist"
              aria-label="How to show changes"
            >
              {CODE_MODES.map(({ mode: m, label }) => (
                <button
                  key={m}
                  type="button"
                  role="tab"
                  aria-selected={mode === m}
                  className={`view-switch-btn${mode === m ? ' active' : ''}`}
                  onClick={() => pickMode(m)}
                  data-testid={`code-mode-${m}`}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
          {show?.kind === 'plain' && show.note && (
            <span className="code-note">{show.note}</span>
          )}
        </header>
        <div className="code-editor">
          {problem ? (
            <p className="code-empty">{problem}</p>
          ) : !selected ? (
            <p className="code-empty">
              Pick a file on the left to see it, and what changed.
            </p>
          ) : !show ? (
            <p className="code-empty">Loading…</p>
          ) : show.kind === 'note' ? (
            <p className="code-empty">{show.note}</p>
          ) : show.kind === 'plain' ? (
            <Editor
              value={show.text}
              language={language}
              theme={theme}
              options={EDITOR_OPTIONS}
            />
          ) : (
            <ReadOnlyDiff
              original={show.before}
              modified={show.after}
              language={language}
              theme={theme}
              options={{
                ...EDITOR_OPTIONS,
                originalEditable: false,
                renderSideBySide: mode === 'side',
                useInlineViewWhenSpaceIsLimited: false,
                renderMarginRevertIcon: false,
                hideUnchangedRegions: {
                  enabled: mode === 'changes',
                  contextLineCount: 3,
                  minimumLineCount: 3,
                  revealLineCount: 20,
                },
              }}
            />
          )}
        </div>
      </section>
    </div>
  );
}
