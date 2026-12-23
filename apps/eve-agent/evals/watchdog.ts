import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const sh = promisify(execFile);

export interface MachineState {
  freeMemoryPct: number;
  /** macOS memory pressure: 1 normal, 2 warning, 4 critical. */
  pressure: number;
  swapMb: number;
  freeDiskGb: number;
}

export const LIMITS = { freeMemoryPct: 5, pressure: 4, swapGrowthMb: 1536, freeDiskGb: 15 };
/** While the model wakes, macOS moves 2 to 4 GB of other apps to swap, once. */
const WAKING_SWAP_MB = 4096;
/** Free memory dips for a second or two while a model answers. Only a low that lasts this many readings counts. */
const LOW_READINGS = 3;
const EVERY_MS = 5_000;

const number = (text: string, re: RegExp): number => {
  const m = re.exec(text);
  if (!m) throw new Error(`cannot read ${re} in: ${text.slice(0, 120)}`);
  return Number(m[1]);
};

/** null outside macOS, where the local model does not run either. */
export async function readMachine(): Promise<MachineState | null> {
  if (process.platform !== 'darwin') return null;
  const [memory, sysctl, disk] = await Promise.all([
    sh('memory_pressure', ['-Q']),
    sh('sysctl', ['vm.swapusage', 'kern.memorystatus_vm_pressure_level']),
    sh('df', ['-g', '/']),
  ]);
  return {
    freeMemoryPct: number(memory.stdout, /free percentage: (\d+)%/),
    pressure: number(sysctl.stdout, /pressure_level: (\d+)/),
    swapMb: number(sysctl.stdout, /used = ([\d.]+)M/),
    freeDiskGb: Number(disk.stdout.trim().split('\n').at(-1)!.split(/\s+/)[3]),
  };
}

/** Why the run must stop, or null. `low` is how many readings in a row had too little free memory, this one included. */
export function breach(now: MachineState, start: MachineState, low: number, maxGrowthMb = LIMITS.swapGrowthMb, swapFromMb = start.swapMb): string | null {
  if (now.pressure >= LIMITS.pressure) return `memory pressure reached level ${now.pressure}`;
  if (low >= LOW_READINGS) return `free memory stayed under ${LIMITS.freeMemoryPct}%`;
  if (now.swapMb - swapFromMb > maxGrowthMb) return `swap grew by ${Math.round(now.swapMb - swapFromMb)} MB`;
  if (now.freeDiskGb < LIMITS.freeDiskGb) return `only ${now.freeDiskGb} GB free on /`;
  return null;
}

export interface Watchdog {
  signal: AbortSignal;
  worst: () => MachineState | null;
  /** Counts swap growth from now on. For the end of the warm-up, when the model has taken its memory. */
  countSwapFromNow: () => Promise<void>;
  stop: () => void;
}

/** Aborts `signal` when the machine runs short. It ends this run only; it never touches the model or another app. */
export async function watchMachine(): Promise<Watchdog> {
  const abort = new AbortController();
  const start = await readMachine();
  if (!start) return { signal: abort.signal, worst: () => null, countSwapFromNow: async () => undefined, stop: () => undefined };
  const worst = { ...start };
  let swapFrom: number | null = null;
  let low = 0;
  const timer = setInterval(async () => {
    let now: MachineState | null;
    try {
      now = await readMachine();
    } catch (e) {
      abort.abort(new Error(`the machine cannot be measured: ${e instanceof Error ? e.message : String(e)}`));
      return;
    }
    if (!now) return;
    low = now.freeMemoryPct < LIMITS.freeMemoryPct ? low + 1 : 0;
    worst.freeMemoryPct = Math.min(worst.freeMemoryPct, now.freeMemoryPct);
    worst.pressure = Math.max(worst.pressure, now.pressure);
    worst.swapMb = Math.max(worst.swapMb, now.swapMb);
    worst.freeDiskGb = Math.min(worst.freeDiskGb, now.freeDiskGb);
    const why = breach(now, start, low, swapFrom === null ? WAKING_SWAP_MB : LIMITS.swapGrowthMb, swapFrom ?? start.swapMb);
    if (why) abort.abort(new Error(why));
  }, EVERY_MS);
  const already = breach(start, start, 0);
  if (already) abort.abort(new Error(already));
  const countSwapFromNow = async () => {
    swapFrom = (await readMachine())?.swapMb ?? start.swapMb;
  };
  return { signal: abort.signal, worst: () => worst, countSwapFromNow, stop: () => clearInterval(timer) };
}
