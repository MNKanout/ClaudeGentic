// What makes each agent recognisable, shared by the window (its voxel bot)
// and the main process (its name): a hash of the agent's id picks one
// signature item for its bot, and its name comes from a pool of 100.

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

// The names agents go by: made up, friendly, none a word the app listens
// for (yes, no, allow, deny, stop, a mode…) and none like another. The app
// hands them out in turn from a random place each run, so the first agent
// isn't called the same thing every time.
export const NAMES: readonly string[] = [
  'Ping',
  'Beacon',
  'Radar',
  'Sparky',
  'Scout',
  'Skipper',
  'Rookie',
  'Buddy',
  'Echo',
  'Tempo',
  'Remix',
  'Riff',
  'Blaze',
  'Dash',
  'Comet',
  'Flash',
  'Whirly',
  'Rotor',
  'Breeze',
  'Zephyr',
  'Sprout',
  'Fern',
  'Clover',
  'Juniper',
  'Rally',
  'Banner',
  'Marco',
  'Atlas',
  'Ribbon',
  'Poppy',
  'Bijou',
  'Daisy',
  'Pixel',
  'Nova',
  'Orbit',
  'Pebble',
  'Mochi',
  'Biscuit',
  'Noodle',
  'Pickle',
  'Waffle',
  'Sprocket',
  'Gizmo',
  'Widget',
  'Bolt',
  'Ziggy',
  'Zippy',
  'Nimbus',
  'Cosmo',
  'Astro',
  'Rocket',
  'Taffy',
  'Maple',
  'Hazel',
  'Willow',
  'Aspen',
  'Cedar',
  'Birch',
  'Olive',
  'Basil',
  'Pepper',
  'Ginger',
  'Nutmeg',
  'Cocoa',
  'Mango',
  'Kiwi',
  'Plum',
  'Berry',
  'Lemon',
  'Coral',
  'Indigo',
  'Saffron',
  'Marble',
  'Domino',
  'Puzzle',
  'Kazoo',
  'Banjo',
  'Bongo',
  'Cello',
  'Piccolo',
  'Tango',
  'Salsa',
  'Rumba',
  'Polka',
  'Disco',
  'Yoyo',
  'Pogo',
  'Jigsaw',
  'Lantern',
  'Compass',
  'Anchor',
  'Harbor',
  'Meadow',
  'Glacier',
  'Canyon',
  'Summit',
  'Pancake',
  'Muffin',
  'Truffle',
  'Sundae',
];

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

// What the user calls an agent's role: each project's or chat's lead is a
// "mini boss" (the orchestrator is the main boss), shown beside its name,
// as in "Bijou · mini boss".
export const MINI_BOSS = 'mini boss';
