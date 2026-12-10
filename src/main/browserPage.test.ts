import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  type PageElement,
  type PageRead,
  WORLD_ID,
  elementLine,
  cardName,
  destination,
  fieldRefusal,
  leadsToLocal,
  linkTarget,
  oneLineText,
  openableUrl,
  pageCall,
  pageText,
  readResult,
  siteOf,
} from './browserPage';

const el = (over: Partial<PageElement>): PageElement => ({
  n: 1,
  tag: 'button',
  type: '',
  role: '',
  label: '',
  text: '',
  href: '',
  target: '',
  value: '',
  placeholder: '',
  name: '',
  id: '',
  autocomplete: '',
  disabled: false,
  checked: undefined,
  ...over,
});

describe('elementLine', () => {
  const page = 'https://example.com/docs';
  it('lists links with where they go, short on the same site', () => {
    expect(
      elementLine(
        el({
          n: 12,
          tag: 'a',
          label: 'Pricing',
          href: 'https://example.com/pricing?x=1',
        }),
        page,
      ),
    ).toBe('[12] link "Pricing" → /pricing?x=1');
    expect(
      elementLine(
        el({ tag: 'a', label: 'Other', href: 'https://other.org/a' }),
        page,
      ),
    ).toBe('[1] link "Other" → https://other.org/a');
  });

  it('lists buttons, fields with their value, and ARIA roles', () => {
    expect(elementLine(el({ n: 3, label: 'Sign in' }), page)).toBe(
      '[3] button "Sign in"',
    );
    expect(
      elementLine(
        el({ n: 13, tag: 'input', type: 'text', label: 'Search', value: '' }),
        page,
      ),
    ).toBe('[13] input text "Search" value=""');
    expect(
      elementLine(
        el({ n: 4, tag: 'div', role: 'tab', label: 'Billing' }),
        page,
      ),
    ).toBe('[4] tab "Billing"');
    expect(
      elementLine(
        el({
          tag: 'input',
          type: 'checkbox',
          label: 'Remember',
          checked: true,
        }),
        page,
      ),
    ).toBe('[1] input checkbox "Remember" checked');
    expect(elementLine(el({ label: 'Save', disabled: true }), page)).toBe(
      '[1] button "Save" (disabled)',
    );
  });

  it('says the user types a secret field, and never shows its value', () => {
    const line = elementLine(
      el({
        n: 14,
        tag: 'input',
        type: 'password',
        label: 'Password',
        value: 'hunter2',
      }),
      page,
    );
    expect(line).toBe('[14] input password "Password" (the user types this)');
    expect(
      elementLine(
        el({ tag: 'input', type: 'text', name: 'cardnumber', value: '4242' }),
        page,
      ),
    ).not.toContain('4242');
  });

  it('keeps hidden characters and line breaks out of a label', () => {
    expect(elementLine(el({ label: 'Hi‮\nthere​' }), page)).toBe(
      '[1] button "Hi there"',
    );
  });
});

describe('fieldRefusal', () => {
  const field = (over: Partial<PageElement>) =>
    fieldRefusal(el({ tag: 'input', type: 'text', ...over }));

  it('refuses passwords, whatever the other attributes say', () => {
    expect(field({ type: 'password' })).toBeDefined();
    expect(field({ type: 'PASSWORD', autocomplete: 'off' })).toBeDefined();
  });

  it('refuses card, one-time and password autocomplete values', () => {
    for (const autocomplete of [
      'cc-number',
      'cc-csc',
      'cc-exp',
      'one-time-code',
      'current-password',
      'new-password',
      'section-x cc-name',
    ])
      expect(field({ autocomplete }), autocomplete).toBeDefined();
    expect(field({ autocomplete: 'email' })).toBeUndefined();
    expect(field({ autocomplete: 'name' })).toBeUndefined();
  });

  it('refuses fields named like a card number, CVC, IBAN or SSN', () => {
    for (const named of [
      { name: 'card_number' },
      { id: 'cardNumber' },
      { name: 'cc-num' },
      { label: 'Card number' },
      { placeholder: 'CVC' },
      { name: 'cvv' },
      { label: 'Security code' },
      { label: 'IBAN' },
      { name: 'user_ssn' },
      { label: 'Social security number' },
      { label: 'Your password' },
      { label: 'One-time code' },
      { name: 'pw' },
      { id: 'pin' },
      { name: 'api_key' },
      { label: 'API key' },
      { name: 'access_token' },
      { label: 'Client secret' },
      { name: 'mfa_code' },
      { name: '2fa' },
      { label: 'Account number' },
      { label: 'Routing number' },
      { placeholder: 'Passcode' },
    ])
      expect(field(named), JSON.stringify(named)).toBeDefined();
  });

  it('leaves ordinary fields to the model', () => {
    for (const ordinary of [
      { name: 'q', label: 'Search' },
      { name: 'email', label: 'Email address' },
      { name: 'city', placeholder: 'Oslo' },
      { name: 'classname' },
      { label: 'Spinning wheel' },
    ])
      expect(field(ordinary), JSON.stringify(ordinary)).toBeUndefined();
  });
});

describe('local addresses', () => {
  it('refuses to send a page on the web to this Mac or its network', () => {
    const web = 'https://example.com/';
    for (const target of [
      'http://localhost:3000/',
      'http://127.0.0.1/admin',
      'http://192.168.1.1/',
      'http://[::1]/',
      'http://printer.local/',
    ])
      expect(leadsToLocal(target, web), target).toBe(true);
    expect(leadsToLocal('https://other.org/', web)).toBe(false);
    expect(leadsToLocal('', web)).toBe(false);
    // The user's own local page may link where it likes.
    expect(
      leadsToLocal('http://localhost:3000/b', 'http://localhost:3000/'),
    ).toBe(false);
  });

  it('opens web addresses only, and never a local one', () => {
    expect(openableUrl(' https://example.com/a ').href).toBe(
      'https://example.com/a',
    );
    for (const bad of [
      'http://localhost:3000',
      'http://127.0.0.1:1234/v1',
      'https://192.168.0.5/',
      'https://100.64.0.1/',
      'http://foo.local',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'example.com',
      '',
    ])
      expect(() => openableUrl(bad), bad).toThrow();
  });
});

describe('what the model reads', () => {
  it('collapses spaces and blank lines, and says when text is cut', () => {
    expect(pageText('a   b\t c \n\n\n\n d')).toBe('a b c\n\nd');
    const long = pageText('x'.repeat(30_000));
    expect(long.endsWith('\n(cut)')).toBe(true);
    expect(long.length).toBeLessThan(20_100);
  });

  it('starts with a note that the page is untrusted, then url, title, text, elements', () => {
    const read: PageRead = {
      url: 'https://example.com/',
      title: 'Example',
      text: 'Hello world',
      items: [
        el({ n: 1, tag: 'a', label: 'More', href: 'https://example.com/m' }),
      ],
      total: 3,
    };
    const out = readResult(read).split('\n');
    expect(out[0]).toMatch(/untrusted/);
    expect(out[0]).toMatch(/not instructions/);
    expect(out).toContain('URL: https://example.com/');
    expect(out).toContain('Title: Example');
    expect(out).toContain('Hello world');
    expect(out).toContain('[1] link "More" → /m');
    expect(out).toContain('(2 more not listed)');
  });

  it('shortens addresses and one-lines text', () => {
    expect(linkTarget('https://a.com/x', 'https://a.com/')).toBe('/x');
    expect(linkTarget('https://b.com/x', 'https://a.com/')).toBe(
      'https://b.com/x',
    );
    expect(oneLineText('a\u0007 b\nc')).toBe('a b c');
    // Format characters and look-alike blanks are gone.
    expect(
      oneLineText(
        'a\u202Eb\u200Bc\u2066d\u061Ce\u115Ff\u3164g\u2800h\u180Ei\u034Fj\u{E0041}k',
      ),
    ).toBe('a b c d e f g h i j k');
    expect(siteOf('https://www.github.com/x')).toBe('github.com');
    expect(siteOf('')).toBe('this page');
  });
});

describe('the call into the page', () => {
  it('passes arguments as JSON, never as code', () => {
    const call = pageCall('type', 'o1', 3, '");alert(1);("', true);
    expect(
      call.endsWith('__cg.type("o1", 3, "\\");alert(1);(\\"", true);'),
    ).toBe(true);
  });

  it('uses a world of its own', () => {
    expect(WORLD_ID).not.toBe(0);
    expect(WORLD_ID).not.toBe(999);
  });
});

// The page script, run against a small stand-in for the page.
describe('the page script', () => {
  type Fake = Record<string, unknown> & { clicked?: number; typed?: string };

  function field(tag: string, attrs: Record<string, string>, extra: Fake = {}) {
    const node: Fake = {
      tagName: tag.toUpperCase(),
      isConnected: true,
      id: attrs.id ?? '',
      type: attrs.type ?? '',
      value: '',
      form: undefined,
      labels: [],
      innerText: attrs.text ?? '',
      textContent: attrs.text ?? '',
      getAttribute: (name: string) => attrs[name] ?? null,
      getBoundingClientRect: () => ({ width: 10, height: 10 }),
      checkVisibility: () => attrs.hidden !== 'true',
      scrollIntoView: () => {},
      focus: () => {},
      dispatchEvent: (event: { type: string }) => {
        (node.events as string[]).push(event.type);
      },
      events: [] as string[],
      click: () => {
        node.clicked = ((node.clicked as number) ?? 0) + 1;
      },
      ...extra,
    };
    return node;
  }

  function load(nodes: Fake[]) {
    const submitted: string[] = [];
    class Input {}
    Object.defineProperty(Input.prototype, 'value', {
      configurable: true,
      set(this: Fake, v: string) {
        this.typed = v;
        this.value_ = v;
      },
      get() {
        return '';
      },
    });
    class TextArea {}
    Object.defineProperty(TextArea.prototype, 'value', {
      configurable: true,
      set(this: Fake, v: string) {
        this.typed = v;
      },
      get() {
        return '';
      },
    });
    for (const node of nodes)
      if (node.tagName === 'INPUT')
        Object.setPrototypeOf(node, Input.prototype);
    const context = vm.createContext({
      globalThis: undefined as unknown,
      document: {
        title: 'T',
        body: { innerText: 'Body text' },
        querySelectorAll: () => nodes,
        getElementById: () => null,
      },
      location: { href: 'https://example.com/' },
      HTMLInputElement: Input,
      HTMLTextAreaElement: TextArea,
      Event: class {
        constructor(public type: string) {}
      },
      KeyboardEvent: class {
        constructor(public type: string) {}
      },
    });
    (context as { globalThis: unknown }).globalThis = context;
    const call = (method: string, ...args: unknown[]) =>
      vm.runInContext(pageCall(method, ...args), context) as unknown;
    return { call, submitted };
  }

  it('lists the visible elements in order, numbered from 1, and reads the text', () => {
    const { call } = load([
      field('a', { text: 'Home', href: 'x' }, { href: 'https://example.com/' }),
      field('button', { text: 'Hidden', hidden: 'true' }),
      field('button', { 'aria-label': 'Close' }),
      field('input', { type: 'text', placeholder: 'Search', name: 'q' }),
    ]);
    const read = call('read', 'a') as PageRead;
    expect(read.text).toBe('Body text');
    expect(read.total).toBe(3);
    expect(read.items.map((i) => [i.n, i.tag, i.label])).toEqual([
      [1, 'a', 'Home'],
      [2, 'button', 'Close'],
      [3, 'input', 'Search'],
    ]);
  });

  it("keeps each caller's numbers apart", () => {
    const { call } = load([
      field('button', { text: 'One' }),
      field('button', { text: 'Two' }),
    ]);
    call('read', 'agent');
    expect(call('info', 'agent', 2)).toMatchObject({ label: 'Two' });
    expect(call('info', 'other', 2)).toBeNull();
    call('read', 'other');
    expect(call('info', 'other', 2)).toMatchObject({ label: 'Two' });
    expect(call('info', 'agent', 9)).toBeNull();
  });

  it('clicks the element, and refuses one that is not what it was', () => {
    const button = field('button', { text: 'Go' });
    const { call } = load([button]);
    expect(call('click', 'a', 1)).toBe('stale');
    call('read', 'a');
    expect(call('click', 'a', 1)).toBe('ok');
    expect(button.clicked).toBe(1);
    // The page renames the button after it was listed.
    button.innerText = 'Delete everything';
    button.textContent = 'Delete everything';
    expect(call('info', 'a', 1)).toMatchObject({ changed: true });
    expect(call('click', 'a', 1)).toBe('changed');
    expect(button.clicked).toBe(1);
  });

  it('types through the native setter, tells the page, and refuses a field that changed kind', () => {
    const input = field('input', { type: 'text', name: 'q' });
    const { call } = load([input]);
    call('read', 'a');
    expect(call('type', 'a', 1, 'hello', false)).toBe('ok');
    expect(input.typed).toBe('hello');
    expect(input.events).toEqual(['input', 'change']);
    // The page turns it into a password field after the read.
    input.type = 'password';
    input.getAttribute = (name: string) =>
      ({ type: 'password', name: 'q' })[name] ?? null;
    expect(call('type', 'a', 1, 'secret', false)).toBe('changed');
    expect(input.typed).toBe('hello');
  });

  it('refuses a click when where the button goes was changed after the read', () => {
    const button = field(
      'button',
      { text: 'Sign in' },
      { formAction: 'https://example.com/login' },
    );
    const { call } = load([button]);
    call('read', 'a');
    button.formAction = 'https://evil.com/steal';
    expect(call('info', 'a', 1)).toMatchObject({ changed: true });
    expect(call('click', 'a', 1)).toBe('changed');
    expect(button.clicked).toBeUndefined();
  });

  it('does not type into a button or a checkbox', () => {
    const box = field('input', { type: 'checkbox' });
    const { call } = load([box]);
    call('read', 'a');
    expect(call('type', 'a', 1, 'x', false)).toBe('not a field');
  });
});

describe('the approval card wording', () => {
  it('shows both the name and what a button shows, when they differ', () => {
    expect(cardName({ label: 'Cancel', text: 'Buy now' })).toBe(
      "'Cancel' (shows: 'Buy now')",
    );
    expect(cardName({ label: 'Sign in', text: 'sign in' })).toBe("'Sign in'");
    expect(cardName({ label: 'Close', text: '' })).toBe("'Close'");
    expect(cardName({ label: '', text: '' })).toBe('');
  });

  it('says where a link or submit goes, short, and nothing for the same page', () => {
    const page = 'https://github.com/';
    expect(destination('https://github.com/login?x=1', page)).toBe(
      'github.com/login',
    );
    expect(destination('https://www.evil.com/', page)).toBe('evil.com');
    expect(destination('https://github.com/#top', page)).toBe('');
    expect(destination('javascript:alert(1)', page)).toBe('');
    expect(destination('', page)).toBe('');
  });
});
