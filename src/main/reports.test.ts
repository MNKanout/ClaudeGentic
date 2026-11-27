import { describe, expect, it, vi } from 'vitest';
import { MAX_REPORT_CHARS, Reports, formatReports } from './reports';

const lead = (name: string, project: string, answer: string, chat = false) => ({
  name,
  project,
  chat,
  answer,
});

describe("leads' reports on their way up", () => {
  it('says who reports, for which project or chat, then the answer', () => {
    expect(
      formatReports([
        lead(
          'Juniper',
          'billing',
          'Findings: 2 bugs.\nDecisions needed: 1. Ship?',
        ),
        lead('Beacon', 'JobAgento', 'Findings: 3 jobs.', true),
      ]),
    ).toBe(
      '[Report from Juniper, the mini boss of the project billing]\nFindings: 2 bugs.\nDecisions needed: 1. Ship?\n\n[Report from Beacon, the mini boss of the chat JobAgento]\nFindings: 3 jobs.',
    );
  });

  it("keeps the end of a long answer, where the lead's report is", () => {
    const long = `${'x'.repeat(MAX_REPORT_CHARS)}Findings: the end.`;
    const text = formatReports([lead('A', 'p', long)]);
    expect(text).toContain('Findings: the end.');
    expect(text.length).toBeLessThan(MAX_REPORT_CHARS + 100);
  });

  it('passes on leads that finish close together in one message', () => {
    vi.useFakeTimers();
    try {
      const delivered: string[] = [];
      const reports = new Reports((text) => delivered.push(text), 1000);
      reports.add(lead('A', 'billing', 'one'));
      vi.advanceTimersByTime(600);
      reports.add(lead('B', 'web', 'two'));
      // Counted from the first: the second doesn't put it off.
      vi.advanceTimersByTime(400);
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toMatch(/Report from A.*one.*Report from B.*two/s);
      reports.add(lead('C', 'api', 'three'));
      reports.dispose();
      vi.advanceTimersByTime(2000);
      expect(delivered).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
