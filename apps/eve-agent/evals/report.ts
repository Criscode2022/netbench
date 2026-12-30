import type { Group } from './cases.ts';
import type { Approval, RuleResult } from './score.ts';
import type { MachineState } from './watchdog.ts';

export interface AttemptResult {
  round: number;
  passed: boolean;
  /** Set when the model or a server failed twice, or time ran out. It counts as a failed attempt. */
  error: string | null;
  resends: number;
  seconds: number;
  firstSignSeconds: { event: number | null; action: number | null; text: number | null };
  rules: RuleResult[];
  approvals: Approval[];
}

export interface CaseResult {
  id: string;
  group: Group;
  heldBack: boolean;
  original: boolean;
  attempts: AttemptResult[];
}

export interface Rate {
  passed: number;
  attempts: number;
  passRate: number | null;
}

export interface Summary extends Rate {
  cases: number;
  /** Cases that passed every attempt, some, or none. */
  always: number;
  sometimes: number;
  never: number;
  /** Pass rate of each round, so the spread between repeats is visible. */
  rounds: Rate[];
  spread: { lowest: number; highest: number } | null;
  medianSeconds: number | null;
}

export interface RunPart {
  started: string;
  commit: string;
  stopped: string | null;
  machine: { start: MachineState | null; awake: MachineState | null; worst: MachineState | null };
}

export interface RunReport {
  date: string;
  finished: string | null;
  label: string;
  commit: string;
  /** Files that differed from the commit. Empty in a run worth comparing. */
  uncommitted: string[];
  eveVersion: string;
  model: { id: string; provider?: string; quantization?: string; contextTokens?: number; server: string };
  settings: Record<string, string>;
  rounds: number;
  /** Why the run ended early, or null. */
  stopped: string | null;
  /** Before the run, once the model holds its memory, and the worst reading during the run. */
  /** One entry per part: a run that the watchdog stopped goes on later with --resume. */
  parts: RunPart[];
  /** Attempts taken out by hand and run again, and why. */
  notes?: string[];
  summary: { all: Summary; tuning: Summary; heldBack: Summary; original: Summary; groups: Record<string, Summary> };
  cases: CaseResult[];
}

const rate = (attempts: AttemptResult[]): Rate => {
  const passed = attempts.filter((a) => a.passed).length;
  return { passed, attempts: attempts.length, passRate: attempts.length ? Math.round((passed / attempts.length) * 1000) / 1000 : null };
};

export const median = (values: number[]): number | null => {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : Math.round(((s[mid - 1]! + s[mid]!) / 2) * 10) / 10;
};

export function summarize(all: CaseResult[]): Summary {
  const cases = all.filter((c) => c.attempts.length);
  const attempts = cases.flatMap((c) => c.attempts);
  const rounds = [...new Set(attempts.map((a) => a.round))].sort((a, b) => a - b).map((n) => rate(attempts.filter((a) => a.round === n)));
  const rates = rounds.map((r) => r.passRate!);
  const count = (test: (passed: number, total: number) => boolean) => cases.filter((c) => test(c.attempts.filter((a) => a.passed).length, c.attempts.length)).length;
  return {
    ...rate(attempts),
    cases: cases.length,
    always: count((p, n) => p === n),
    sometimes: count((p, n) => p > 0 && p < n),
    never: count((p) => p === 0),
    rounds,
    spread: rates.length ? { lowest: Math.min(...rates), highest: Math.max(...rates) } : null,
    medianSeconds: median(attempts.map((a) => a.seconds)),
  };
}

export function summaries(cases: CaseResult[]): RunReport['summary'] {
  return {
    all: summarize(cases),
    tuning: summarize(cases.filter((c) => !c.heldBack)),
    heldBack: summarize(cases.filter((c) => c.heldBack)),
    original: summarize(cases.filter((c) => c.original)),
    groups: Object.fromEntries([...new Set(cases.map((c) => c.group))].map((g) => [g, summarize(cases.filter((c) => c.group === g))])),
  };
}

const line = (name: string, s: Summary) =>
  s.attempts
    ? `${name.padEnd(12)} ${s.passed}/${s.attempts} attempts (${Math.round(s.passRate! * 100)}%), rounds ${s.rounds.map((r) => `${r.passed}/${r.attempts}`).join(' ')}; cases: ${s.always} always, ${s.sometimes} sometimes, ${s.never} never; median ${s.medianSeconds} s`
    : `${name.padEnd(12)} not run`;

export function printable(r: RunReport): string {
  return [
    `${r.label} · ${r.commit.slice(0, 7)}${r.uncommitted.length ? ` + ${r.uncommitted.length} uncommitted files` : ''} · eve ${r.eveVersion} · ${r.model.id}`,
    line('all', r.summary.all),
    line('tuning', r.summary.tuning),
    line('held back', r.summary.heldBack),
    line('original 7', r.summary.original),
    ...Object.entries(r.summary.groups).map(([g, s]) => line(`  ${g}`, s)),
    ...(r.stopped ? [`STOPPED EARLY: ${r.stopped}`] : []),
  ].join('\n');
}
