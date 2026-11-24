import { describe, expect, it } from 'vitest';
import { folderHasChanges, showFor } from './codeShow';

describe('code view helpers', () => {
  it('shows a diff for changed, new and deleted files', () => {
    expect(
      showFor({ path: 'a.ts', text: 'new', before: 'old', inRepo: true }, 'M'),
    ).toEqual({ kind: 'diff', before: 'old', after: 'new' });
    expect(showFor({ path: 'c.ts', text: 'new', inRepo: true }, 'A')).toEqual({
      kind: 'diff',
      before: '',
      after: 'new',
    });
    expect(
      showFor({ path: 'b.ts', text: '', before: 'old', deleted: true }, 'D'),
    ).toEqual({ kind: 'diff', before: 'old', after: '' });
  });

  it('shows the file alone when nothing changed, git ignores it, or git is not used', () => {
    expect(
      showFor({ path: 'a.ts', text: 'same', before: 'same', inRepo: true }),
    ).toMatchObject({
      kind: 'plain',
      text: 'same',
      note: expect.stringContaining('No changes'),
    });
    // An ignored file (.env, build output): in the repository, never
    // committed, and not in the changes list. Not a new file.
    expect(
      showFor({ path: '.env', text: 'KEY=1', inRepo: true }),
    ).toMatchObject({ kind: 'plain', note: 'Not tracked by git.' });
    expect(showFor({ path: 'n.txt', text: 'hi' })).toMatchObject({
      kind: 'plain',
      note: expect.stringContaining('Not a git project'),
    });
  });

  it("says so for files it can't show", () => {
    expect(showFor({ path: 'b', text: '', tooLarge: true }, 'M').kind).toBe(
      'note',
    );
    expect(showFor({ path: 'b', text: '', binary: true }).kind).toBe('note');
  });

  it('marks folders that hold changes, not ones with a similar name', () => {
    const changes = [{ path: 'src/a.ts', status: 'M' as const }];
    expect(folderHasChanges('src', changes)).toBe(true);
    expect(folderHasChanges('sr', changes)).toBe(false);
    expect(folderHasChanges('src2', changes)).toBe(false);
  });
});
