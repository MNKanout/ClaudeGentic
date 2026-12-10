import { describe, expect, it } from 'vitest';
import { addLoginPath, mergePath, readLoginPath } from './loginPath';

const answering = (stdout: string) => async () => ({ stdout });

describe('readLoginPath', () => {
  it('reads the PATH between the markers, ignoring shell noise', async () => {
    const run = answering(
      'Last login: today\n__CLAUDEGENTIC_PATH_START__/opt/homebrew/bin:/usr/bin__CLAUDEGENTIC_PATH_END__\nbye',
    );
    expect(await readLoginPath('/bin/zsh', run)).toBe(
      '/opt/homebrew/bin:/usr/bin',
    );
  });

  it('runs the user shell with a fixed script and a timeout', async () => {
    const calls: unknown[][] = [];
    await readLoginPath('/bin/bash', async (...args) => {
      calls.push(args);
      return { stdout: '' };
    });
    const [file, args, options] = calls[0] as [string, string[], object];
    expect(file).toBe('/bin/bash');
    expect(args[0]).toBe('-ilc');
    expect(args[1]).not.toContain('/bin/bash');
    expect(options).toEqual({ timeout: 3000, killSignal: 'SIGKILL' });
  });

  it('runs only an absolute shell path, else zsh', async () => {
    const files: string[] = [];
    const run = async (file: string) => {
      files.push(file);
      return { stdout: '' };
    };
    await readLoginPath('zsh; rm -rf /', run);
    // Not undefined: that would fall back to this machine's own $SHELL.
    await readLoginPath('', run);
    expect(files).toEqual(['/bin/zsh', '/bin/zsh']);
  });

  it('stops waiting at the timeout even if the shell never answers', async () => {
    const never = () => new Promise<{ stdout: string }>(() => {});
    expect(await readLoginPath('/bin/zsh', never, 20)).toBeUndefined();
  });

  it('gives undefined when the shell fails, times out or prints no markers', async () => {
    const fail = async () => {
      throw new Error('timed out');
    };
    expect(await readLoginPath('/bin/zsh', fail)).toBeUndefined();
    expect(await readLoginPath('/bin/zsh', answering('hello'))).toBeUndefined();
  });
});

describe('mergePath', () => {
  it('keeps the current folders first and adds the new ones once', () => {
    expect(mergePath('/usr/bin:/bin', '/opt/homebrew/bin:/usr/bin')).toBe(
      '/usr/bin:/bin:/opt/homebrew/bin',
    );
    expect(mergePath('', '/a')).toBe('/a');
    expect(mergePath('/usr/bin', '.:bin::/opt/x')).toBe('/usr/bin:/opt/x');
  });
});

describe('addLoginPath', () => {
  it('merges into env.PATH', async () => {
    const env: NodeJS.ProcessEnv = { SHELL: '/bin/zsh', PATH: '/usr/bin' };
    await addLoginPath(
      env,
      answering(
        '__CLAUDEGENTIC_PATH_START__/opt/homebrew/bin__CLAUDEGENTIC_PATH_END__',
      ),
    );
    expect(env.PATH).toBe('/usr/bin:/opt/homebrew/bin');
  });

  it('keeps the PATH when the shell cannot be read', async () => {
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin' };
    await addLoginPath(env, async () => {
      throw new Error('no shell');
    });
    expect(env.PATH).toBe('/usr/bin');
  });
});
