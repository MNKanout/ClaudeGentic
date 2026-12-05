import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Summarizer, spokenSummary } from './summarizer';
import { fakeQuery, tick } from './testing';

describe('spoken summaries', () => {
  it('asks a tool-less call on the fast model, on the app login, and says its plain sentences', async () => {
    const { queryFn, sessions } = fakeQuery();
    const dir = path.join(os.tmpdir(), 'vo-summarizer-test');
    const summarizer = new Summarizer(queryFn, dir, 'haiku', () => undefined);
    const pending = summarizer.summarize('A very long answer.');
    await tick();
    const { options } = sessions[0];
    expect(options).toMatchObject({
      model: 'haiku',
      tools: [],
      settingSources: [],
      strictMcpConfig: true,
      persistSession: false,
      maxTurns: 1,
    });
    expect(options.env?.CLAUDE_CONFIG_DIR).toBe(dir);
    sessions[0].emit({ type: 'system', subtype: 'init', apiKeySource: 'none' });
    sessions[0].emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result:
        '**Fixed** the test. Everything passes. You could add CI. And more.',
    });
    expect(await pending).toBe(
      'Fixed the test. Everything passes. You could add CI.',
    );
    expect(sessions[0].closed).toBe(true);
  });

  it('gives no summary on a failure, or when the settings would bill another backend', async () => {
    const { queryFn, sessions } = fakeQuery();
    const failing = new Summarizer(
      queryFn,
      undefined,
      'haiku',
      () => undefined,
    ).summarize('x');
    await tick();
    sessions[0].emit({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
    });
    expect(await failing).toBeUndefined();
    const billed = new Summarizer(
      queryFn,
      undefined,
      'haiku',
      () => 'an API key is set',
    );
    expect(await billed.summarize('x')).toBeUndefined();
    expect(sessions).toHaveLength(1); // never started
  });

  it('keeps a summary to a few short sentences', () => {
    expect(spokenSummary('')).toBeUndefined();
    expect(spokenSummary('- One\n- Two\n- Three\n- Four')).toBe(
      'One. Two. Three.',
    );
  });
});

describe('spoken summaries in Local mode', () => {
  const LOCAL = { url: 'http://localhost:1234', model: 'qwen/qwen3.5-2b' };

  it('runs on the local model with the dummy token, named, and says its sentences', async () => {
    const { queryFn, sessions } = fakeQuery();
    const summarizer = new Summarizer(
      queryFn,
      undefined,
      'haiku',
      () => undefined,
      LOCAL,
    );
    const pending = summarizer.summarize('A very long answer.');
    sessions[0].account = {
      apiProvider: 'firstParty',
      tokenSource: 'ANTHROPIC_AUTH_TOKEN',
    };
    await tick();
    const { options } = sessions[0];
    expect(options).toMatchObject({
      model: LOCAL.model,
      title: 'Summary',
      tools: [],
      maxTurns: 1,
    });
    expect(options.env).toMatchObject({
      ANTHROPIC_BASE_URL: LOCAL.url,
      ANTHROPIC_AUTH_TOKEN: 'lmstudio',
    });
    sessions[0].emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'Fixed the test.',
    });
    expect(await pending).toBe('Fixed the test.');
  });

  it('gives no summary when it would reach the local model with the Max login', async () => {
    const { queryFn, sessions } = fakeQuery();
    const pending = new Summarizer(
      queryFn,
      undefined,
      'haiku',
      () => undefined,
      LOCAL,
    ).summarize('x');
    // The fake's default: the Max login's own token.
    await tick();
    sessions[0].emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'Should not be said.',
    });
    expect(await pending).toBeUndefined();
    expect(sessions[0].prompt).toEqual([]);
  });
});
