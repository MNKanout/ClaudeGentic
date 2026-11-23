import type { ChangedFile, FileView } from '../shared/types';

// How the code view shows a change: the whole file with the changes marked,
// only the changed parts, or the old and new versions side by side.
export type CodeMode = 'full' | 'changes' | 'side';

export const CODE_MODES: { mode: CodeMode; label: string }[] = [
  { mode: 'full', label: 'Full file' },
  { mode: 'changes', label: 'Changes only' },
  { mode: 'side', label: 'Side by side' },
];

export const STATUS_LABEL: Record<ChangedFile['status'], string> = {
  M: 'Modified',
  A: 'Added',
  D: 'Deleted',
};

// What to show for an opened file: a diff (old and new), the file alone, or
// just a note when it can't be shown.
export type FileShow =
  | { kind: 'diff'; before: string; after: string }
  | { kind: 'plain'; text: string; note?: string }
  | { kind: 'note'; note: string };

// The changed-files list decides what is a change: a file git ignores (.env,
// build output) is in the repository too, but must not look like something
// an agent wrote.
export function showFor(
  file: FileView,
  status?: ChangedFile['status'],
): FileShow {
  if (file.tooLarge)
    return { kind: 'note', note: 'This file is too large to show.' };
  if (file.binary)
    return { kind: 'note', note: "This is a binary file; it can't be shown." };
  if (status === 'D' || file.deleted)
    return { kind: 'diff', before: file.before ?? '', after: '' };
  if (status)
    return { kind: 'diff', before: file.before ?? '', after: file.text };
  return {
    kind: 'plain',
    text: file.text,
    note: !file.inRepo
      ? "Not a git project, so changes aren't tracked."
      : file.before !== undefined
        ? 'No changes since the last commit.'
        : 'Not tracked by git.',
  };
}

// Whether a folder holds any changed file, to mark it in the tree.
export function folderHasChanges(dir: string, changes: ChangedFile[]): boolean {
  return changes.some((c) => c.path.startsWith(`${dir}/`));
}
