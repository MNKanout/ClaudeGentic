import { describe, expect, it } from 'vitest';
import { ITEMS, NAMES, itemFor, nameCandidates } from '../shared/agentLook';
import { AgentManager } from './agentManager';
import { normalise, parseAnswer, parseModeCommand } from './permissions';
import { fakeQuery } from './testing';

const ALL = ITEMS.flatMap((item) => NAMES[item]);

describe('agent names', () => {
  it('are all different, and none is a word the app listens for', () => {
    expect(new Set(ALL.map((n) => normalise(n))).size).toBe(ALL.length);
    const agents = ['billing', 'web'];
    for (const name of ALL) {
      expect(parseAnswer(name, agents), name).toBeUndefined();
      expect(parseModeCommand(name, agents), name).toBeUndefined();
    }
  });

  it("start with the bot's own names, then every other", () => {
    for (const id of ['billing', 'billing#2', 'web', 'api']) {
      const candidates = nameCandidates(id);
      expect(NAMES[itemFor(id)]).toContain(candidates[0]);
      expect(new Set(candidates)).toEqual(new Set(ALL));
    }
  });

  it('gives each agent its own name, matching its bot', () => {
    const { queryFn } = fakeQuery();
    const manager = new AgentManager(queryFn);
    manager.start('billing', '/dev/billing', 'one');
    manager.start('billing', '/dev/billing', 'two', { newAgent: true });
    manager.start('web', '/dev/web', 'three');
    const names = manager.list().map((a) => a.name);
    expect(new Set(names).size).toBe(3);
    // The first agent always gets the first of its bot's names.
    expect(manager.get('billing')!.name).toBe(nameCandidates('billing')[0]);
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

  it('never gives a name twice, even when the bots look alike', () => {
    const { queryFn } = fakeQuery();
    const manager = new AgentManager(queryFn, {
      globalMode: 'manual',
      projectModes: {},
      maxAgents: () => 100,
    });
    for (let i = 0; i < 40; i++) manager.start(`p${i}`, `/dev/p${i}`, 'task');
    const names = manager.list().map((a) => a.name);
    expect(new Set(names).size).toBe(40);
    // Past the 32 made-up names, a number tells them apart.
    expect(names.filter((n) => / \d+$/.test(n))).toHaveLength(8);
  });
});
