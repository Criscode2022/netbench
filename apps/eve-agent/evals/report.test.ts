import { describe, expect, it } from 'vitest';
import { summarize, type AttemptResult, type CaseResult } from './report.ts';
import { breach, type MachineState } from './watchdog.ts';

const attempt = (round: number, passed: boolean): AttemptResult => ({ round, passed, error: null, resends: 0, seconds: round * 10, firstSignSeconds: { event: 0, action: null, text: null }, rules: [], approvals: [] });
const entry = (id: string, ...passes: boolean[]): CaseResult => ({ id, group: 'fix', heldBack: false, original: false, attempts: passes.map((p, i) => attempt(i + 1, p)) });

describe('summarize', () => {
  it('reports the pass rate of every attempt, the spread between rounds, and which cases are unstable', () => {
    const s = summarize([entry('a', true, true, true), entry('b', true, false, true), entry('c', false, false, false)]);
    expect(s).toMatchObject({ cases: 3, passed: 5, attempts: 9, passRate: 0.556, always: 1, sometimes: 1, never: 1, medianSeconds: 20 });
    expect(s.rounds.map((r) => r.passed)).toEqual([2, 1, 2]);
    expect(s.spread).toEqual({ lowest: 0.333, highest: 0.667 });
  });

  it('leaves out cases that never ran instead of counting them either way', () => {
    expect(summarize([entry('a', true), entry('b')])).toMatchObject({ cases: 1, attempts: 1, passRate: 1 });
    expect(summarize([])).toMatchObject({ attempts: 0, passRate: null, spread: null });
  });
});

describe('the watchdog', () => {
  const start: MachineState = { freeMemoryPct: 60, pressure: 1, swapMb: 3000, freeDiskGb: 30 };
  it.each([
    ['a healthy machine', {}, 0, null],
    ['one low reading', { freeMemoryPct: 2 }, 1, null],
    ['three low readings', { freeMemoryPct: 4 }, 3, 'free memory stayed under 5%'],
    ['critical pressure', { pressure: 4 }, 0, 'memory pressure reached level 4'],
    ['swap growth', { swapMb: 4600 }, 0, 'swap grew by 1600 MB'],
    ['a full disk', { freeDiskGb: 14 }, 0, 'only 14 GB free on /'],
  ])('%s', (_name, change, low, why) => {
    expect(breach({ ...start, ...change }, start, low)).toBe(why);
  });
});
