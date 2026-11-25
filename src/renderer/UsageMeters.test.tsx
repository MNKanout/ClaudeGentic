import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { UsageMeters, meterTone } from './UsageMeters';

describe('usage meters', () => {
  it('shows context, 5-hour and weekly, a dash for what isn’t known', () => {
    const html = renderToStaticMarkup(
      <UsageMeters
        context={42}
        contextOf="Pixel"
        plan={{ fiveHour: { percent: 80 } }}
      />,
    );
    expect(html).toMatch(/data-testid="usage-context".*42%/s);
    expect(html).toContain('Context of Pixel: 42% full.');
    expect(html).toMatch(/usage-meter--warn[^>]*data-testid="usage-five-hour"/);
    expect(html).toMatch(/data-testid="usage-weekly".*—/s);
  });

  it('warns near a limit, then alarms', () => {
    expect(meterTone(undefined)).toBe('none');
    expect(meterTone(10)).toBe('ok');
    expect(meterTone(75)).toBe('warn');
    expect(meterTone(95)).toBe('alarm');
  });
});
