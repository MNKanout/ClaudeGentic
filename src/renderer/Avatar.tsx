import type { CSSProperties } from 'react';
import type { AgentView } from '../shared/types';

// A little voxel bot for each agent: flat blocks like Job Agento's figures,
// but a robot, never a person. A hash of the agent's id picks its colors and
// one signature item, so billing and billing#2 look different and each keeps
// its look. The orchestrator is the boss bot with a crown.

export type AvatarState = 'working' | 'waiting' | 'idle' | 'stopped' | 'error';

type Palette = {
  body: string; // head and body
  shade: string; // the darker side of each block
  plate: string; // the face plate
  eye: string; // eye glow
  light: string; // chest panel and highlights
};

// Mid-tone fills that read on light and dark backgrounds alike.
export const PALETTES: Palette[] = [
  {
    body: '#5DCAA5',
    shade: '#1D9E75',
    plate: '#04342C',
    eye: '#9FE1CB',
    light: '#E1F5EE',
  },
  {
    body: '#AFA9EC',
    shade: '#7F77DD',
    plate: '#26215C',
    eye: '#FAC775',
    light: '#EEEDFE',
  },
  {
    body: '#F0997B',
    shade: '#D85A30',
    plate: '#4A1B0C',
    eye: '#FAEEDA',
    light: '#FAECE7',
  },
  {
    body: '#85B7EB',
    shade: '#378ADD',
    plate: '#042C53',
    eye: '#B5D4F4',
    light: '#E6F1FB',
  },
  {
    body: '#FAC775',
    shade: '#BA7517',
    plate: '#412402',
    eye: '#FAEEDA',
    light: '#FFF6E4',
  },
  {
    body: '#ED93B1',
    shade: '#D4537E',
    plate: '#4B1528',
    eye: '#FBEAF0',
    light: '#FBEAF0',
  },
  {
    body: '#97C459',
    shade: '#639922',
    plate: '#173404',
    eye: '#EAF3DE',
    light: '#EAF3DE',
  },
  {
    body: '#B4B2A9',
    shade: '#888780',
    plate: '#2C2C2A',
    eye: '#9FE1CB',
    light: '#F1EFE8',
  },
];

export const ITEMS = [
  'antenna',
  'cap',
  'headphones',
  'visor',
  'propeller',
  'leaf',
  'flag',
  'bow',
] as const;
export type Item = (typeof ITEMS)[number] | 'crown';

// FNV-1a: small, stable across runs and machines.
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

// The look an id always gets. The phase staggers the animations so a group
// of bots never moves in step.
export function avatarLook(id: string, boss = false) {
  const h = hash(id);
  return {
    palette: boss ? PALETTES[4] : PALETTES[h % PALETTES.length],
    item: (boss ? 'crown' : ITEMS[(h >>> 8) % ITEMS.length]) as Item,
    phaseMs: (h >>> 16) % 1600,
  };
}

export function avatarState(agent: AgentView): AvatarState {
  if (agent.approvals.length > 0) return 'waiting';
  if (agent.status === 'working' || agent.status === 'starting')
    return 'working';
  if (agent.status === 'error') return 'error';
  if (agent.status === 'stopped') return 'stopped';
  return 'idle';
}

function Hat({ item, p }: { item: Item; p: Palette }) {
  switch (item) {
    case 'crown':
      return (
        <g>
          <path
            d="M18 10 L22 2 L28 8 L32 0 L36 8 L42 2 L46 10 Z"
            fill="#EF9F27"
          />
          <rect x="18" y="9" width="28" height="4" fill="#BA7517" />
          <rect x="30" y="4" width="4" height="4" fill="#E24B4A" />
        </g>
      );
    case 'cap':
      return (
        <g>
          <rect x="16" y="7" width="32" height="7" rx="2" fill={p.shade} />
          <rect x="40" y="11" width="14" height="3" fill={p.plate} />
        </g>
      );
    case 'headphones':
      return (
        <g>
          <path
            d="M13 22 Q32 0 51 22"
            stroke={p.plate}
            strokeWidth="3"
            fill="none"
          />
          <rect x="9" y="20" width="6" height="10" rx="2" fill={p.plate} />
          <rect x="49" y="20" width="6" height="10" rx="2" fill={p.plate} />
        </g>
      );
    case 'visor':
      return <rect x="15" y="10" width="34" height="4" rx="1" fill="#E24B4A" />;
    case 'propeller':
      return (
        <g>
          <rect x="31" y="4" width="2" height="10" fill={p.plate} />
          <rect
            x="22"
            y="2"
            width="20"
            height="3"
            rx="1.5"
            fill="#378ADD"
            className="avatar-spin"
          />
        </g>
      );
    case 'leaf':
      return (
        <g>
          <rect x="31" y="6" width="2" height="8" fill="#3B6D11" />
          <path d="M33 7 Q42 0 44 6 Q38 10 33 7 Z" fill="#639922" />
        </g>
      );
    case 'flag':
      return (
        <g>
          <rect x="44" y="0" width="2" height="14" fill={p.plate} />
          <path d="M46 1 L56 4 L46 7 Z" fill="#E24B4A" />
        </g>
      );
    case 'bow':
      return (
        <g>
          <path
            d="M24 10 L30 6 L30 14 Z M40 10 L34 6 L34 14 Z"
            fill="#D4537E"
          />
          <rect x="30" y="8" width="4" height="4" fill="#993556" />
        </g>
      );
    default:
      return (
        <g>
          <rect x="31" y="4" width="2" height="10" fill={p.plate} />
          <rect
            x="29"
            y="1"
            width="6"
            height="5"
            rx="2"
            fill={p.eye}
            className="avatar-glow"
          />
        </g>
      );
  }
}

function Eyes({ state, p }: { state: AvatarState; p: Palette }) {
  if (state === 'error')
    return (
      <g stroke={p.eye} strokeWidth="2">
        <path d="M21 21 L27 27 M27 21 L21 27" />
        <path d="M37 21 L43 27 M43 21 L37 27" />
      </g>
    );
  if (state === 'stopped')
    return (
      <g fill={p.eye}>
        <rect x="20" y="24" width="8" height="2" />
        <rect x="36" y="24" width="8" height="2" />
      </g>
    );
  if (state === 'idle')
    return (
      <g stroke={p.eye} strokeWidth="2" fill="none">
        <path d="M20 26 L24 22 L28 26" />
        <path d="M36 26 L40 22 L44 26" />
      </g>
    );
  // Working and waiting: open, glowing eyes (wide while waiting).
  const tall = state === 'waiting' ? 9 : 7;
  return (
    <g fill={p.eye} className="avatar-eyes">
      <rect x="20" y={28 - tall} width="8" height={tall} />
      <rect x="36" y={28 - tall} width="8" height={tall} />
    </g>
  );
}

export function Avatar({
  id,
  state,
  size = 40,
  boss = false,
  title,
}: {
  id: string;
  state: AvatarState;
  size?: number;
  boss?: boolean;
  title?: string;
}) {
  const { palette: p, item, phaseMs } = avatarLook(id, boss);
  const style = { '--avatar-phase': `-${phaseMs}ms` } as CSSProperties;
  return (
    <svg
      className={`avatar avatar--${state}`}
      style={style}
      width={size}
      height={size * 1.1}
      viewBox="0 0 64 70"
      role="img"
      aria-label={title ?? `${id}, ${state}`}
      data-testid={`avatar-${id}`}
      data-look={`${PALETTES.indexOf(p)}-${item}`}
    >
      <title>{title ?? `${id}, ${state}`}</title>
      <g className="avatar-bot">
        <Hat item={item} p={p} />
        {/* Head: a block with a darker side, and the face plate. */}
        <rect x="12" y="12" width="40" height="26" rx="3" fill={p.body} />
        <rect x="46" y="12" width="6" height="26" rx="2" fill={p.shade} />
        <rect x="16" y="16" width="32" height="16" rx="2" fill={p.plate} />
        <Eyes state={state} p={p} />
        {/* Neck and body, with a chest panel and two lights. */}
        <rect x="28" y="38" width="8" height="4" fill={p.shade} />
        <rect x="16" y="42" width="32" height="20" rx="3" fill={p.body} />
        <rect x="42" y="42" width="6" height="20" rx="2" fill={p.shade} />
        <rect x="22" y="47" width="16" height="9" rx="1.5" fill={p.light} />
        <rect
          x="25"
          y="50"
          width="3"
          height="3"
          fill={p.shade}
          className="avatar-light"
        />
        <rect
          x="31"
          y="50"
          width="3"
          height="3"
          fill={p.shade}
          className="avatar-light avatar-light--late"
        />
        {/* Arms and feet. */}
        <rect
          x="9"
          y="44"
          width="6"
          height="12"
          rx="2"
          fill={p.shade}
          className="avatar-arm"
        />
        <rect
          x="49"
          y="44"
          width="6"
          height="12"
          rx="2"
          fill={p.shade}
          className="avatar-arm avatar-arm--right"
        />
        <rect x="19" y="62" width="9" height="5" rx="1.5" fill={p.plate} />
        <rect x="36" y="62" width="9" height="5" rx="1.5" fill={p.plate} />
      </g>
      {state === 'waiting' && (
        <g className="avatar-bubble">
          <rect x="44" y="0" width="16" height="16" rx="4" fill="#EF9F27" />
          <rect x="51" y="3" width="2" height="7" fill="#412402" />
          <rect x="51" y="11" width="2" height="2" fill="#412402" />
        </g>
      )}
    </svg>
  );
}
