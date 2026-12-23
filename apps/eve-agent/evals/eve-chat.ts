import { Agent, fetch as undiciFetch } from 'undici';
import type { Approval } from './score.ts';

/**
 * One question to Eve over the same HTTP protocol the web uses (apps/web/src/app/eve-client.ts): open a session, read
 * its NDJSON stream, answer approvals.
 */

interface EveEvent {
  type: string;
  data?: {
    message?: string | null;
    messageSoFar?: string;
    code?: string;
    requests?: { requestId: string; kind: string; prompt: string; options?: { id: string; label: string }[]; action?: { toolName?: string } }[];
    actions?: { kind?: string; toolName?: string; name?: string; input?: unknown }[];
    result?: { toolName?: string; isError?: boolean; output?: unknown };
  } & Record<string, unknown>;
}

export interface Turn {
  reply: string;
  approvals: Approval[];
  /** Tool calls and results, model errors and questions, in order, for reading a failure. */
  trace: string[];
  /** Milliseconds from sending the question. */
  firstEventMs: number | null;
  firstStepMs: number | null;
  firstActionMs: number | null;
  firstTextMs: number | null;
  totalMs: number;
  /** The turn did not end by itself: the model or the server failed, or time ran out. */
  error: string | null;
}

export interface AskOptions {
  host: string;
  message: string;
  /** Answer to approvals. `auto` is the web with Auto-approve on. */
  approval: 'auto' | 'approve' | 'deny';
  timeoutMs: number;
  signal: AbortSignal;
}

const short = (v: unknown, n = 400) => {
  const s = typeof v === 'string' ? v : (JSON.stringify(v) ?? '');
  return s.length > n ? `${s.slice(0, n)}…` : s;
};

async function post(url: string, body: unknown, signal: AbortSignal): Promise<Record<string, unknown>> {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal });
  const json = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (!r.ok) throw new Error(`HTTP ${r.status} from ${url}: ${short(json)}`);
  return json;
}

/** Node drops a stream that is silent for 5 minutes, and a browser does not. Only the time limit of the case ends it. */
const patient = new Agent({ bodyTimeout: 0, headersTimeout: 0 });

async function* events(url: string, signal: AbortSignal): AsyncGenerator<EveEvent> {
  const r = await undiciFetch(url, { signal, dispatcher: patient });
  if (!r.ok || !r.body) throw new Error(`HTTP ${r.status} from ${url}`);
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of r.body) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop()!;
    for (const line of lines) if (line.trim()) yield JSON.parse(line) as EveEvent;
  }
}

export async function ask(o: AskOptions): Promise<Turn> {
  const started = Date.now();
  const at = () => Date.now() - started;
  const signal = AbortSignal.any([o.signal, AbortSignal.timeout(o.timeoutMs)]);
  const turn: Turn = { reply: '', approvals: [], trace: [], firstEventMs: null, firstStepMs: null, firstActionMs: null, firstTextMs: null, totalMs: 0, error: null };
  const messages: string[] = [];
  let draft = '';
  let stepError: string | null = null;
  let sessionId = '';
  try {
    sessionId = String((await post(`${o.host}/eve/v1/session`, { message: o.message }, signal))['sessionId'] ?? '');
    if (!sessionId) throw new Error('Eve returned no session id');
    let parked = false;
    for await (const ev of events(`${o.host}/eve/v1/session/${sessionId}/stream?startIndex=0`, signal)) {
      const data = ev.data ?? {};
      turn.firstEventMs ??= at();
      if (ev.type === 'step.started') turn.firstStepMs ??= at();
      if (ev.type === 'message.appended') {
        draft = data.messageSoFar ?? '';
        if (draft.trim()) turn.firstTextMs ??= at();
      }
      if (ev.type === 'message.completed') {
        const text = typeof data.message === 'string' ? data.message : draft;
        if (text.trim()) {
          turn.firstTextMs ??= at();
          messages.push(text);
          turn.trace.push(`${at()} says ${short(text, 1500)}`);
        }
        draft = '';
        stepError = null;
      }
      if (ev.type === 'actions.requested') {
        turn.firstActionMs ??= at();
        for (const a of data.actions ?? []) turn.trace.push(`${at()} calls ${a.toolName ?? a.name ?? a.kind} ${short(a.input)}`);
      }
      if (ev.type === 'action.result') {
        stepError = null;
        turn.trace.push(`${at()} result ${data.result?.toolName ?? ''}${data.result?.isError ? ' ERROR' : ''} ${short(data.result?.output, 600)}`);
      }
      if (ev.type === 'step.failed' || ev.type === 'turn.failed' || ev.type === 'session.failed') {
        stepError = short(data);
        turn.trace.push(`${at()} ${ev.type} ${stepError}`);
        if (ev.type !== 'step.failed') break;
      }
      if (ev.type === 'input.requested') {
        const requests = data.requests ?? [];
        const question = requests.find((r) => r.kind === 'question');
        if (question) {
          // Nobody is there to answer. The question is what the user would read, so the case is judged on it.
          turn.trace.push(`${at()} asks ${question.prompt}`);
          messages.push(question.prompt);
          break;
        }
        const answer = o.approval === 'deny' ? 'deny' : 'approve';
        if (o.approval !== 'auto') for (const r of requests) turn.approvals.push({ tool: r.action?.toolName ?? r.kind, answer });
        turn.trace.push(`${at()} approval for ${requests.map((r) => r.action?.toolName ?? r.kind).join(', ')}: ${o.approval}`);
        const wanted = answer === 'approve' ? /approve|allow|yes|continue|ok/i : /cancel|deny|reject|no/i;
        const inputResponses = requests.map((r) => ({
          requestId: r.requestId,
          optionId: r.options?.find((x) => wanted.test(x.id) || wanted.test(x.label))?.id ?? (answer === 'approve' ? 'approve' : 'cancel'),
        }));
        await post(`${o.host}/eve/v1/session/${sessionId}`, { inputResponses }, signal);
        parked = true;
      }
      if (ev.type === 'session.waiting') {
        if (!parked) break;
        // Eve reports "waiting" once while an approval is open. That one does not end the turn.
        parked = false;
      }
    }
    if (stepError) turn.error = `the turn failed: ${stepError}`;
  } catch (e) {
    turn.error = o.signal.aborted ? `stopped: ${(o.signal.reason as Error)?.message}` : signal.aborted ? `no answer within ${o.timeoutMs / 1000} s` : e instanceof Error ? e.message : String(e);
  }
  if (turn.error && sessionId) {
    // Without this the model would keep working for a question nobody is waiting on.
    await fetch(`${o.host}/eve/v1/session/${sessionId}/cancel`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
  }
  turn.reply = messages.join('\n\n');
  turn.totalMs = at();
  return turn;
}
