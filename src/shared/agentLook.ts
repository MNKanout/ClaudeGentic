// What makes each agent recognisable, shared by the window (its voxel bot)
// and the main process (its name): a hash of the agent's id picks one
// signature item, and the name comes from that item, so the bot with a
// propeller is called something like Whirly and the one with a leaf Sprout.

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

// Made-up names that go with each item. None is a word the app listens for
// (yes, no, allow, deny, stop…), and none sounds like another.
export const NAMES: Record<(typeof ITEMS)[number], readonly string[]> = {
  antenna: ['Ping', 'Beacon', 'Radar', 'Sparky'],
  cap: ['Scout', 'Skipper', 'Rookie', 'Buddy'],
  headphones: ['Echo', 'Tempo', 'Remix', 'Riff'],
  visor: ['Blaze', 'Dash', 'Comet', 'Flash'],
  propeller: ['Whirly', 'Rotor', 'Breeze', 'Zephyr'],
  leaf: ['Sprout', 'Fern', 'Clover', 'Juniper'],
  flag: ['Rally', 'Banner', 'Marco', 'Atlas'],
  bow: ['Ribbon', 'Poppy', 'Bijou', 'Daisy'],
};

// FNV-1a: small, stable across runs and machines.
export function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

// The signature item an agent id always gets.
export function itemFor(id: string): (typeof ITEMS)[number] {
  return ITEMS[(hash(id) >>> 8) % ITEMS.length];
}

// The names an agent may get, best first: its item's names (starting at one
// its id picks), then every other name, for when those are taken.
export function nameCandidates(id: string): string[] {
  const item = itemFor(id);
  const own = NAMES[item];
  const start = (hash(id) >>> 16) % own.length;
  const first = [...own.slice(start), ...own.slice(0, start)];
  const rest = ITEMS.filter((i) => i !== item).flatMap((i) => NAMES[i]);
  return [...first, ...rest];
}
