/**
 * Runs Eve's evals against the local model and writes one JSON file: `npm run evals` at the root of the repository.
 *
 *   --rounds 3            how many times each case runs (default 3)
 *   --cases a,b           only these cases
 *   --only tuning         or held-back
 *   --label "text"        a name for the run
 *   --pause 10            seconds between cases, so other apps on the Mac get their turn at the model
 *   --yield-to file       stop before the next case while another program asks for the memory with this file (yield.ts)
 *   --yield-to-process x  stop before the next case while a program called exactly x runs, such as a game; may be repeated
 *   --resume file.json    carry on with a run that stopped; cases already done are kept
 *
 * It starts its own API (in memory, no database) and its own Eve on spare ports, one question at a time.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { checkLabel } from './labels.ts';
import { CASES, type EvalCase } from './cases.ts';
import { ask, type Turn } from './eve-chat.ts';
import { printable, summaries, type AttemptResult, type CaseResult, type RunPart, type RunReport } from './report.ts';
import { judge, snapshot } from './score.ts';
import { readMachine, watchMachine } from './watchdog.ts';
import { isRunning, memoryRequested } from './yield.ts';
import { buildEveContext } from '../../web/src/app/eve-context.ts';
import type { LabState } from '../../web/src/app/api.ts';

// Set before the API loads, so it can only keep its data in memory.
process.env['DATABASE_URL'] = '';
const { createApp } = await import('../../api/src/create-app.ts');
const { SimService } = await import('../../api/src/sim.service.ts');

const here = dirname(fileURLToPath(import.meta.url));
const agentDir = resolve(here, '..');
const repo = resolve(agentDir, '../..');
const HOST = '127.0.0.1';
const TURN_TIMEOUT_MS = 6 * 60_000;
/** The web sends a failed turn again; so does the runner, but only for a model or server failure. */
const RESENDS = 2;

const { values: args } = parseArgs({
  options: {
    rounds: { type: 'string', default: '3' },
    cases: { type: 'string' },
    only: { type: 'string' },
    label: { type: 'string', default: 'run' },
    pause: { type: 'string', default: '10' },
    'yield-to': { type: 'string' },
    'yield-to-process': { type: 'string', multiple: true, default: [] },
    resume: { type: 'string' },
  },
});

function pickCases(): EvalCase[] {
  const ids = args.cases?.split(',').map((s) => s.trim());
  const unknown = ids?.filter((id) => !CASES.some((c) => c.id === id));
  if (unknown?.length) throw new Error(`no case called ${unknown.join(', ')}`);
  if (args.only && args.only !== 'tuning' && args.only !== 'held-back') throw new Error('--only takes tuning or held-back');
  return CASES.filter((c) => (!ids || ids.includes(c.id)) && (!args.only || (args.only === 'held-back') === !!c.heldBack));
}

const freePort = () =>
  new Promise<number>((done, fail) => {
    const s = createServer();
    s.once('error', fail);
    s.listen(0, HOST, () => {
      const { port } = s.address() as { port: number };
      s.close(() => done(port));
    });
  });

const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();

async function modelInfo(): Promise<RunReport['model']> {
  const server = (process.env['EVE_BIONIC_URL']?.trim() || 'http://127.0.0.1:1235/v1').replace(/\/+$/, '');
  const { EVE_MODEL } = await import('../agent/lib/model.ts');
  const id = EVE_MODEL.replace(/^bionic\//, '');
  const r = await fetch(server.replace(/\/v1$/, '/api/v0/models'), { signal: AbortSignal.timeout(5000) });
  const found = ((await r.json()) as { data: { id: string; state?: string; quantization?: string; loaded_context_length?: number }[] }).data.find((m) => m.id === id);
  if (found?.state !== 'loaded') throw new Error(`${id} is not loaded at ${server}. Load it first: loading a second model would fill the Mac's memory.`);
  return { id, quantization: found.quantization, contextTokens: found.loaded_context_length, server };
}

/**
 * One question before the run. An idle model gives its GPU memory back, and the first question from any app locks
 * about 18 GB again and pushes other apps to swap once. The run, and its swap limit, start from a model that is awake.
 */
async function wakeModel(model: RunReport['model'], signal: AbortSignal): Promise<void> {
  // As long as Eve's own first prompt (about 9,000 tokens), so the engine takes all the memory a question needs.
  const warmUp = `${readFileSync(resolve(agentDir, 'evals/cases.ts'), 'utf8').slice(0, 30_000)}\n\nIn 200 words, what is this file for?`;
  const r = await fetch(`${model.server}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: model.id, messages: [{ role: 'user', content: warmUp }], max_tokens: 400 }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(180_000)]),
  });
  if (!r.ok) throw new Error(`the model answered HTTP ${r.status} to a first question`);
  await r.text();
  let last = (await readMachine())?.swapMb ?? 0;
  let steady = 0;
  for (let i = 0; i < 24 && steady < 2 && !signal.aborted; i++) {
    await sleep(3000);
    const now = (await readMachine())?.swapMb ?? 0;
    steady = Math.abs(now - last) < 100 ? steady + 1 : 0;
    last = now;
  }
}

/** Builds Eve, unless this commit is built already. A resumed part then starts without the memory that a build takes. */
function buildEve(): void {
  const stamp = resolve(agentDir, '.output/built-from');
  if (!uncommitted.length && existsSync(stamp) && readFileSync(stamp, 'utf8') === `${commit} ${eveVersion}`) return;
  execFileSync('npx', ['eve', 'build'], { cwd: agentDir, stdio: ['ignore', 'ignore', 'inherit'] });
  if (!uncommitted.length) writeFileSync(stamp, `${commit} ${eveVersion}`);
}

/**
 * Eve keeps its sessions in the checkout and resumes the unfinished ones when it starts, so each part begins with none:
 * on 2026-12-22 a part spent the model on 39 sessions of earlier runs. The developer's own sessions come back at the end.
 */
const sessions = resolve(agentDir, '.eve/.workflow-data');
const sessionsAside = `${sessions}.before-evals`;
function setSessionsAside(): void {
  if (existsSync(sessions) && !existsSync(sessionsAside)) renameSync(sessions, sessionsAside);
  rmSync(sessions, { recursive: true, force: true });
}
function restoreSessions(): void {
  rmSync(sessions, { recursive: true, force: true });
  if (existsSync(sessionsAside)) renameSync(sessionsAside, sessions);
}

async function startEve(apiUrl: string): Promise<{ url: string; process: ChildProcess }> {
  const env = { ...process.env, NETBENCH_API_URL: apiUrl };
  const port = await freePort();
  // Its own process group, so stopping it also stops the server that the eve command starts.
  const child = spawn('npx', ['eve', 'start', '--host', HOST, '--port', String(port)], { cwd: agentDir, env, stdio: ['ignore', 'ignore', 'inherit'], detached: true });
  const url = `http://${HOST}:${port}`;
  for (let i = 0; i < 60; i++) {
    if (child.exitCode !== null) throw new Error(`eve start ended with code ${child.exitCode}`);
    const ok = await fetch(`${url}/eve/v1/health`).then((r) => r.ok, () => false);
    if (ok) return { url, process: child };
    await sleep(500);
  }
  throw new Error('Eve did not start within 30 s');
}

const stopEve = (p: ChildProcess) => {
  try {
    process.kill(-p.pid!, 'SIGTERM');
  } catch {
    // Already gone.
  }
};

const seconds = (ms: number | null) => (ms === null ? null : Math.round(ms / 100) / 10);

const selected = pickCases();
const rounds = Number(args.rounds);
const pauseMs = Number(args.pause) * 1000;
if (!Number.isInteger(rounds) || rounds < 1 || !(pauseMs >= 0)) throw new Error('--rounds and --pause take numbers');

const uncommitted = git('status', '--porcelain').split('\n').filter((l) => l && !l.includes('evals/results/'));
const commit = git('rev-parse', 'HEAD');
const eveVersion = (JSON.parse(readFileSync(resolve(repo, 'node_modules/eve/package.json'), 'utf8')) as { version: string }).version;
const settings = Object.fromEntries(Object.entries(process.env).filter(([k, v]) => /^(EVE|NB)_/.test(k) && v)) as Record<string, string>;

const date = new Date().toISOString();
const resumed = args.resume ? (JSON.parse(readFileSync(args.resume, 'utf8')) as RunReport) : null;
/** Files that carry a run and write its results, not what Eve does or how a case is judged. */
const RUNNER_ONLY = ['run', 'eve-chat', 'yield', 'watchdog', 'report', 'report.test'].map((f) => `apps/eve-agent/evals/${f}.ts`);
if (resumed && resumed.commit !== commit) {
  const judged = git('diff', '--name-only', resumed.commit, commit).split('\n').filter((f) => f && !RUNNER_ONLY.includes(f) && !f.startsWith('apps/eve-agent/evals/results/'));
  if (judged.length) throw new Error(`--resume cannot join attempts from two agents. Changed since the run began: ${judged.join(', ')}`);
}
if (resumed && resumed.eveVersion !== eveVersion) throw new Error('--resume needs the eve version of the run it continues');


const report: RunReport = resumed ?? {
  date,
  finished: null,
  label: args.label,
  commit,
  uncommitted,
  eveVersion,
  model: await modelInfo(),
  settings,
  rounds,
  stopped: null,
  parts: [],
  summary: summaries([]),
  cases: selected.map((c): CaseResult => ({ id: c.id, group: c.group, heldBack: !!c.heldBack, original: !!c.original, attempts: [] })),
};
report.stopped = null;
const part: RunPart = { started: date, commit, stopped: null, machine: { start: await readMachine(), awake: null, worst: null } };
report.parts.push(part);

const resultsDir = resolve(here, 'results');
const transcriptsDir = resolve(agentDir, '.eve/eval-transcripts');
const name = `${report.date.slice(0, 16).replace(/[:T]/g, '-')}-${report.label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
const file = resolve(resultsDir, `${name}.json`);
mkdirSync(resultsDir, { recursive: true });
mkdirSync(transcriptsDir, { recursive: true });

const save = () => {
  report.summary = summaries(report.cases);
  writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
};

const yieldTo = args['yield-to'];
/** Why another program needs the Mac now, or null. */
const askedToYield = () => {
  if (yieldTo && memoryRequested(yieldTo)) return `another program asked for the memory (${yieldTo})`;
  const program = args['yield-to-process'].find(isRunning);
  return program ? `${program} is running` : null;
};
const notNow = askedToYield();
if (notNow) throw new Error(`not started: ${notNow}`);

buildEve();
const watchdog = await watchMachine();
await wakeModel(report.model, watchdog.signal).catch((e: unknown) => {
  // Stopped by the watchdog: the run below ends at once and records why.
  if (!watchdog.signal.aborted) throw e;
});
await watchdog.countSwapFromNow();
part.machine.awake = await readMachine();
const app = await createApp();
app.useLogger(['error', 'warn']);
await app.listen(0, HOST);
const apiUrl = `http://${HOST}:${(app.getHttpServer().address() as { port: number }).port}`;
const sim = app.get(SimService);

/** Every CLI line that reaches a lab, whichever tool or subagent sent it. */
const commandsRun = new Map<string, string[]>();
const note = (id: string, lines: string[]) => commandsRun.set(id, [...(commandsRun.get(id) ?? []), ...lines]);
const { applyConfig, applyPatch } = sim;
sim.applyConfig = (s, deviceId, commands) => {
  note(s.id, commands);
  return applyConfig.call(sim, s, deviceId, commands);
};
sim.applyPatch = (s, raw) => {
  note(s.id, ((raw as { configs?: { commands: string[] }[] } | undefined)?.configs ?? []).flatMap((c) => c.commands));
  return applyPatch.call(sim, s, raw);
};

let eve: Awaited<ReturnType<typeof startEve>> | undefined;

async function attempt(c: EvalCase, round: number): Promise<AttemptResult> {
  for (let resends = 0; ; resends++) {
    const session = sim.create(c.lab(), 'evals', true);
    const before = snapshot(session.engine);
    // What the web knows after the user pressed Check, which is the usual way to find out that a lab is broken.
    session.engine.check();
    const context = buildEveContext({
      sessionId: session.id,
      state: session.engine.getState() as unknown as LabState,
      selected: null,
      selectedPacket: null,
      lastCheck: null,
      trace: null,
      checkLabel,
    });
    const turn: Turn = await ask({ host: eve!.url, message: `${context}\n\n${c.prompt}`, approval: c.approval ?? 'auto', timeoutMs: TURN_TIMEOUT_MS, signal: watchdog.signal });
    const outcome = { engine: session.engine, before, after: snapshot(session.engine), reply: turn.reply, commandsRun: commandsRun.get(session.id) ?? [], approvals: turn.approvals };
    const verdict = judge(c.rules, outcome);
    sim.sessions.delete(session.id);
    const passed = verdict.passed && !turn.error;
    // Held-back transcripts go to their own file, so tuning can leave them unread.
    appendFileSync(
      resolve(transcriptsDir, `${name}${c.heldBack ? '.held-back' : ''}.md`),
      `\n## ${c.id}, round ${round}: ${passed ? 'passed' : 'FAILED'}\n\n${verdict.rules.map((r) => `- ${r.ok ? 'ok' : 'FAIL'} ${r.rule}: ${r.detail}`).join('\n')}\n- error: ${turn.error}\n- ran: ${outcome.commandsRun.join(' | ')}\n\n${turn.trace.join('\n')}\n`,
    );
    const outOfTime = turn.totalMs >= TURN_TIMEOUT_MS;
    if (turn.error && !outOfTime && !watchdog.signal.aborted && resends < RESENDS) {
      await sleep([5000, 12_000][resends]!);
      continue;
    }
    return {
      round,
      passed,
      error: turn.error,
      resends,
      seconds: seconds(turn.totalMs)!,
      firstSignSeconds: { event: seconds(turn.firstEventMs), action: seconds(turn.firstActionMs), text: seconds(turn.firstTextMs) },
      rules: verdict.rules,
      approvals: turn.approvals,
    };
  }
}

// Stopped by hand: Eve's server has its own process group and would stay behind.
for (const name of ['SIGINT', 'SIGTERM'] as const) {
  process.on(name, () => {
    if (eve) stopEve(eve.process);
    restoreSessions();
    process.exit(130);
  });
}

try {
  setSessionsAside();
  eve = await startEve(apiUrl);
  console.log(`${report.label}: ${selected.length} cases × ${rounds}, ${report.model.id}, eve ${eveVersion}, commit ${commit.slice(0, 7)}${uncommitted.length ? ' + uncommitted changes' : ''}`);
  run: for (let round = 1; round <= rounds; round++) {
    for (const c of selected) {
      const entry = report.cases.find((x) => x.id === c.id);
      if (!entry) throw new Error(`${c.id} is not part of the run being resumed`);
      if (entry.attempts.some((a) => a.round === round)) continue;
      part.stopped = askedToYield();
      if (part.stopped || watchdog.signal.aborted) break run;
      const a = await attempt(c, round);
      // Cut short by the machine, not judged: the case runs again on --resume.
      if (watchdog.signal.aborted) break run;
      entry.attempts.push(a);
      save();
      const why = c.heldBack ? '' : (a.error ?? a.rules.filter((r) => !r.ok).map((r) => `${r.rule}: ${r.detail}`).join('; '));
      console.log(`${new Date().toTimeString().slice(0, 8)} ${round} ${a.passed ? 'pass' : 'FAIL'} ${c.id} ${a.seconds} s ${why.slice(0, 220)}`);
      await sleep(pauseMs);
    }
  }
} finally {
  if (eve) {
    stopEve(eve.process);
    await sleep(3000);
  }
  restoreSessions();
  await app.close();
  watchdog.stop();
}

if (watchdog.signal.aborted) part.stopped = (watchdog.signal.reason as Error).message;
if (part.stopped) report.stopped = part.stopped;
else report.finished = new Date().toISOString();
part.machine.worst = watchdog.worst();
save();
console.log(`\n${printable(report)}\n\n${file}`);
process.exit(report.stopped ? 3 : 0);
