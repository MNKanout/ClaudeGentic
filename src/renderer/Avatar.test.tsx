import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { AgentView } from '../shared/types';
import { Avatar, ITEMS, PALETTES, avatarLook, avatarState } from './Avatar';
import { ProjectTiles } from './ProjectsView';

const agent = (overrides: Partial<AgentView> = {}): AgentView => ({
  id: 'billing',
  name: 'Whirly',
  project: 'billing',
  task: 'Fix the test',
  status: 'working',
  startedAt: 1,
  activity: [],
  mode: 'manual',
  modeSource: 'global',
  defaultMode: 'manual',
  approvals: [],
  ...overrides,
});

describe('voxel-bot avatars', () => {
  it('give an id the same look every time, and most ids a different one', () => {
    expect(avatarLook('billing')).toEqual(avatarLook('billing'));
    const ids = ['billing', 'billing#2', 'billing#3', 'website', 'api', 'docs'];
    const looks = new Set(
      ids.map((id) => {
        const { palette, item } = avatarLook(id);
        return `${PALETTES.indexOf(palette)}-${item}`;
      }),
    );
    expect(looks.size).toBeGreaterThanOrEqual(5);
    for (const id of ids) expect(ITEMS).toContain(avatarLook(id).item);
  });

  it('make the orchestrator the boss bot with a crown', () => {
    expect(avatarLook('orchestrator', true).item).toBe('crown');
    expect(
      renderToStaticMarkup(<Avatar id="orchestrator" boss state="idle" />),
    ).toContain('-crown');
  });

  it('follow the agent: waiting, working, idle, stopped, failed', () => {
    const approval = {
      id: 'a',
      action: 'run npm',
      detail: '',
      full: '',
      time: 1,
    };
    expect(avatarState(agent({ approvals: [approval] }))).toBe('waiting');
    expect(avatarState(agent({ status: 'starting' }))).toBe('working');
    expect(avatarState(agent({ status: 'idle' }))).toBe('idle');
    expect(avatarState(agent({ status: 'stopped' }))).toBe('stopped');
    expect(avatarState(agent({ status: 'error' }))).toBe('error');

    const waiting = renderToStaticMarkup(
      <Avatar id="billing" state="waiting" />,
    );
    expect(waiting).toContain('avatar--waiting');
    expect(waiting).toContain('avatar-bubble');
    expect(
      renderToStaticMarkup(<Avatar id="billing" state="working" />),
    ).not.toContain('avatar-bubble');
    expect(
      renderToStaticMarkup(<Avatar id="billing" state="stopped" />),
    ).toContain('avatar--stopped');
  });
});

describe('project tiles', () => {
  it("show each project's bots and an Add project tile", () => {
    const html = renderToStaticMarkup(
      <ProjectTiles
        projects={[
          { name: 'billing', path: '/Users/me/dev/billing' },
          { name: 'old', path: '/Volumes/x/old', missing: true },
        ]}
        agents={[agent(), agent({ id: 'billing#2', status: 'idle' })]}
        onPick={() => {}}
      />,
    );
    expect(html).toContain('data-testid="project-tile-billing"');
    expect(html).toContain('data-testid="avatar-billing#2"');
    expect(html).toContain('2 running');
    expect(html).toContain('Folder missing');
    expect(html).toContain('data-testid="project-tile-add"');
  });
});
