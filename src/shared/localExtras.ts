// What a local agent can have on top of its lean start (Settings, "Local
// models"). All off by default: each one adds to the prompt a small local
// model has to read before the user speaks.
export type LocalExtras = {
  web: boolean;
  helpers: boolean;
  claudeMd: boolean;
  skills: boolean;
  plugins: boolean;
  browser: boolean;
};

export const DEFAULT_LOCAL_EXTRAS: Readonly<LocalExtras> = Object.freeze({
  web: false,
  helpers: false,
  claudeMd: false,
  skills: false,
  plugins: false,
  browser: false,
});

export const LOCAL_EXTRAS: {
  key: keyof LocalExtras;
  label: string;
  description: string;
  size: string;
}[] = [
  {
    key: 'web',
    label: 'Web fetch',
    description: 'Read a web page by its address.',
    size: '+0.3k tokens',
  },
  {
    key: 'helpers',
    label: 'Helpers',
    description: 'Let a lead start helper agents.',
    size: '+1.7k tokens',
  },
  {
    key: 'claudeMd',
    label: 'Your instructions (CLAUDE.md)',
    description: 'Load your CLAUDE.md files.',
    size: '+1.1k tokens',
  },
  {
    key: 'skills',
    label: 'Skills',
    description:
      'Load your skills and let agents use them. Also loads CLAUDE.md.',
    size: '+3.2k tokens',
  },
  {
    key: 'plugins',
    label: 'Allowed plugins',
    description:
      'Plugins you allowed, such as their tools. Size depends on the plugin.',
    size: 'varies',
  },
  {
    key: 'browser',
    label: 'Browser',
    description:
      'See and use the built-in browser. Reading and screenshots are free; opening, clicking and typing ask first (unless the project runs in Bypass).',
    size: '+0.6k tokens',
  },
];
