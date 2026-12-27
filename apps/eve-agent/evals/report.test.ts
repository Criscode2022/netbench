import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { summarize, type AttemptResult, type CaseResult } from './report.ts';
import { breach, type MachineState } from './watchdog.ts';
import { isRunning, memoryRequested } from './yield.ts';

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

  it('allows the model 4 GB of swap while it wakes, and counts the run from there', () => {
    expect(breach({ ...start, swapMb: 6900 }, start, 0, 4096)).toBeNull();
    expect(breach({ ...start, swapMb: 7200 }, start, 0, 4096)).toBe('swap grew by 4200 MB');
    expect(breach({ ...start, swapMb: 8300 }, start, 0, undefined, 6900)).toBeNull();
    expect(breach({ ...start, swapMb: 8500 }, start, 0, undefined, 6900)).toBe('swap grew by 1600 MB');
  });
});

describe('making room for another program', () => {
  it('sees a program by its exact name', () => {
    const child = spawn('sleep', ['30']);
    try {
      expect(isRunning('sleep')).toBe(true);
      expect(isRunning('no-such-program-here')).toBe(false);
    } finally {
      child.kill();
    }
  });

  // Linux cuts process names at 15 characters; the runner's Mac does not.
  it.skipIf(process.platform !== 'darwin')('tells a long name from its beginning, and a name from an argument', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eval-yield-'));
    writeFileSync(join(dir, 'wait.c'), '#include <unistd.h>\nint main(void) { sleep(30); }');
    execFileSync('cc', [join(dir, 'wait.c'), '-o', join(dir, 'StandInGame-Mac-Shipping')]);
    copyFileSync(join(dir, 'StandInGame-Mac-Shipping'), join(dir, 'StandInReporter'));
    const children = [spawn(join(dir, 'StandInGame-Mac-Shipping')), spawn(join(dir, 'StandInReporter'), ['StandInEditor', '/x/StandInEditor'])];
    try {
      await Promise.all(children.map((c) => once(c, 'spawn')));
      expect(isRunning('StandInGame-Mac-Shipping')).toBe(true);
      expect(isRunning('StandInReporter')).toBe(true);
      expect(isRunning('StandInGame')).toBe(false);
      expect(isRunning('StandInEditor')).toBe(false);
    } finally {
      children.forEach((c) => c.kill());
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const file = join(tmpdir(), `eval-yield-${process.pid}`);
  afterEach(() => rmSync(file, { force: true }));

  it('stops for a fresh request, and not for a missing or forgotten one', () => {
    expect(memoryRequested(file)).toBe(false);
    writeFileSync(file, '');
    const modified = statSync(file).mtimeMs;
    expect(memoryRequested(file, modified + 4 * 60_000)).toBe(true);
    expect(memoryRequested(file, modified + 6 * 60_000)).toBe(false);
  });
});
