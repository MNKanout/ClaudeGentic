import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Dropdown } from './Dropdown';
import { Stepper } from './Stepper';

const OPTIONS = [
  { value: '', label: 'Default' },
  { value: 'opus', label: 'Opus' },
  { value: 'haiku', label: 'Haiku' },
];

describe('dropdown', () => {
  const html = renderToStaticMarkup(
    <Dropdown
      label="Agent model"
      value="opus"
      options={OPTIONS}
      onChange={() => {}}
      testId="m"
    />,
  );

  it('is a button that shows the current choice and says it opens a list', () => {
    expect(html).toMatch(
      /<button type="button" class="dropdown-trigger" aria-haspopup="listbox" aria-expanded="false" aria-label="Agent model" data-testid="m" data-value="opus"><span class="dropdown-value">Opus<\/span>/,
    );
  });

  it('keeps its menu closed until opened, with the current choice marked', () => {
    expect(html).toMatch(/role="listbox"[^>]*hidden=""/);
    expect(html.match(/role="option"/g)).toHaveLength(3);
    expect(html).toMatch(
      /aria-selected="true" class="dropdown-option selected" data-testid="m-option-opus"/,
    );
    expect(html).toMatch(
      /aria-selected="false"[^>]*data-testid="m-option-haiku"/,
    );
    // The check mark only on the current choice.
    expect(html.match(/<svg/g)).toHaveLength(2); // the chevron and one check
  });

  it('shows the value itself when it is not one of the choices', () => {
    const odd = renderToStaticMarkup(
      <Dropdown
        label="x"
        value="custom-1"
        options={OPTIONS}
        onChange={() => {}}
      />,
    );
    expect(odd).toContain('<span class="dropdown-value">custom-1</span>');
  });
});

describe('stepper', () => {
  const render = (value: number) =>
    renderToStaticMarkup(
      <Stepper
        label="Agents at once"
        value={value}
        min={1}
        max={12}
        onChange={() => {}}
        testId="s"
      />,
    );

  it('shows the number as a spin button with its range', () => {
    expect(render(4)).toMatch(
      /role="spinbutton" tabindex="0" aria-label="Agents at once" aria-valuenow="4" aria-valuemin="1" aria-valuemax="12"[^>]*>4</,
    );
  });

  it('can not go below the minimum or above the maximum', () => {
    expect(render(1)).toMatch(
      /disabled=""[^>]*aria-label="Fewer agents at once"/,
    );
    expect(render(1)).not.toMatch(
      /disabled=""[^>]*aria-label="More agents at once"/,
    );
    expect(render(12)).toMatch(
      /disabled=""[^>]*aria-label="More agents at once"/,
    );
  });
});
