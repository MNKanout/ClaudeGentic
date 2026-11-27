// Reports up the chain: when a lead (a project's or chat's mini boss)
// finishes and the user isn't talking to it directly, its answer goes to the
// main orchestrator, which tells the user what came in and asks for the
// decisions it needs (orchestrator.ts). Leads that finish close together are
// passed on in one message, so the user hears one update, not several.
//
// A report is a lead's own text: the orchestrator answers it with its
// acting tools refused (tools.ts), so it can tell the user, never act.

export type LeadReport = {
  // The lead's made-up name ("Juniper") and its project or chat.
  name: string;
  project: string;
  chat: boolean;
  answer: string;
};

// The most of one lead's answer passed on: its report is at the end.
export const MAX_REPORT_CHARS = 6000;

// How long to wait for other leads before passing reports on.
const GATHER_MS = 1500;

function clip(answer: string): string {
  const text = answer.trim();
  return text.length <= MAX_REPORT_CHARS
    ? text
    : `…${text.slice(text.length - MAX_REPORT_CHARS)}`;
}

// The message the orchestrator gets.
export function formatReports(reports: LeadReport[]): string {
  return reports
    .map(
      (r) =>
        `[Report from ${r.name}, the mini boss of ${r.chat ? 'the chat' : 'the project'} ${r.project}]\n${clip(r.answer)}`,
    )
    .join('\n\n');
}

export class Reports {
  private pending: LeadReport[] = [];
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    private deliver: (text: string) => void,
    private gatherMs = GATHER_MS,
  ) {}

  add(report: LeadReport): void {
    this.pending.push(report);
    // From the first report: later ones join it, without putting it off.
    this.timer ??= setTimeout(() => this.flush(), this.gatherMs);
  }

  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const reports = this.pending.splice(0);
    if (reports.length) this.deliver(formatReports(reports));
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = [];
  }
}
