import { describe, expect, it } from 'vitest';
import { NAMES } from '../shared/agentLook';
import { AgentManager } from './agentManager';
import { normalise, parseAnswer, parseModeCommand } from './permissions';
import { fakeQuery } from './testing';

describe('agent names', () => {
  it('are 100, all different, and none is a word the app listens for', () => {
    expect(NAMES).toHaveLength(100);
    expect(new Set(NAMES.map((n) => normalise(n))).size).toBe(NAMES.length);
    const agents = ['billing', 'web'];
    for (const name of NAMES) {
      expect(parseAnswer(name, agents), name).toBeUndefined();
      expect(parseModeCommand(name, agents), name).toBeUndefined();
    }
  });

  it('go out in turn from where the run starts', () => {
    const { queryFn } = fakeQuery();
    const manager = new AgentManager(queryFn, {
      globalMode: 'manual',
      projectModes: {},
      nameStart: 98,
    });
    manager.start('billing', '/dev/billing', 'one');
    manager.start('billing', '/dev/billing', 'two', { newAgent: true });
    manager.start('web', '/dev/web', 'three');
    expect(manager.list().map((a) => a.name)).toEqual([
      NAMES[98],
      NAMES[99],
      NAMES[0],
    ]);
  });

  it("don't always give the first agent the same name", () => {
    const first = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const { queryFn } = fakeQuery();
      const manager = new AgentManager(queryFn);
      manager.start('billing', '/dev/billing', 'one');
      first.add(manager.get('billing')!.name);
    }
    expect(first.size).toBeGreaterThan(1);
  });

  it('keeps an agent its name when it starts again', () => {
    const { queryFn } = fakeQuery();
    const manager = new AgentManager(queryFn);
    manager.start('billing', '/dev/billing', 'one');
    const name = manager.get('billing')!.name;
    manager.stopAgent('billing');
    manager.restart('billing', '/dev/billing');
    expect(manager.get('billing')!.name).toBe(name);
  });

  it('never gives a name twice, numbering them past the 100', () => {
    const { queryFn } = fakeQuery();
    const manager = new AgentManager(queryFn, {
      globalMode: 'manual',
      projectModes: {},
      maxAgents: () => 200,
    });
    for (let i = 0; i < 104; i++) manager.start(`p${i}`, `/dev/p${i}`, 'task');
    const names = manager.list().map((a) => a.name);
    expect(new Set(names).size).toBe(104);
    expect(names.filter((n) => / \d+$/.test(n))).toHaveLength(4);
  });
});
