import { beforeEach, describe, expect, it, vi } from 'vitest';

const stateStore = vi.hoisted(() => new Map<string, unknown>());
const nest = vi.hoisted(() => vi.fn());

vi.mock('../agent/lib/nest.ts', () => ({ nest, mintConfirm: async () => 'token', newIdempotencyKey: () => 'key' }));
vi.mock('eve/context', () => ({
  defineState: <T>(name: string, initial: () => T) => ({
    get: () => (stateStore.has(name) ? (stateStore.get(name) as T) : initial()),
    update: (fn: (v: T) => T) => {
      const next = fn(stateStore.has(name) ? (stateStore.get(name) as T) : initial());
      stateStore.set(name, next);
    },
  }),
}));

import {
  boundLabSession,
  extractLabSessionId,
  rememberLabSession,
  resetLabSessions,
  resolveLabId,
  resolveOptionalLabId,
} from '../agent/lib/lab-session.ts';
import { GuardError } from '../agent/lib/guards.ts';
import { labSessionHook } from '../agent/hooks/lab-session.ts';
import getLabState from '../agent/tools/get_lab_state.ts';
import getDevice from '../agent/tools/get_device.ts';
import applyDeviceConfig from '../agent/tools/apply_device_config.ts';

const UUID = '412a336c-3ab5-4d74-937e-824608a615fd';
const UUID_2 = '9fb49e30-ee1e-4a07-8262-b24cad58fe15';

beforeEach(() => {
  stateStore.clear();
  resetLabSessions();
  nest.mockReset();
});

describe('labSessionId extraction and propagation', () => {
  it('extracts UUID from a [NetBench context] message and ignores placeholders', () => {
    expect(extractLabSessionId(`[NetBench context]\nlabSessionId=${UUID}\nlabId=${UUID}\nlabName=Test`)).toBe(UUID);
    expect(extractLabSessionId('labId: "default"')).toBeNull();
    expect(extractLabSessionId('labSessionId=<uuid>')).toBeNull();
    expect(extractLabSessionId('no lab id here')).toBeNull();
  });

  it('captures labSessionId on root message.received and inherits into a subagent via parent session', async () => {
    const onReceived = (labSessionHook.events as Record<string, (e: unknown, c: unknown) => void>)['message.received']!;
    const rootCtx = { session: { id: 'sess_root', turn: { id: 'turn_1' } } };
    onReceived({ type: 'message.received', data: { message: `[NetBench context]\nlabSessionId=${UUID}\nFix it.`, sequence: 0, turnId: 'turn_1' } }, rootCtx);

    // Simulate a fresh subagent context with empty durable state and no labSessionId in the delegated prompt.
    stateStore.clear();
    const childCtx = {
      session: { id: 'sess_child', parent: { sessionId: 'sess_root', rootSessionId: 'sess_root' }, turn: { id: 'turn_0' } },
    };
    onReceived({ type: 'message.received', data: { message: 'Inspect FW1 drop reason.', sequence: 0, turnId: 'turn_0' } }, childCtx);

    expect(boundLabSession(childCtx)).toBe(UUID);
    expect(resolveLabId('default', childCtx)).toBe(UUID);
    expect(resolveLabId(undefined, childCtx)).toBe(UUID);
  });

  it('resolves placeholder or omitted labId inside read and write tools using the parent session', async () => {
    rememberLabSession(UUID, { session: { id: 'sess_root' } });
    stateStore.clear();

    const childCtx = {
      session: { id: 'sess_explainer', parent: { sessionId: 'sess_root', rootSessionId: 'sess_root' }, turn: { id: 'turn_0' } },
    };
    nest.mockResolvedValue({ devices: [], packets: [] });

    await (getLabState as unknown as { execute: (i: unknown, c: unknown) => Promise<unknown> }).execute({ labId: 'default' }, childCtx);
    expect(nest).toHaveBeenLastCalledWith('/eve/tools/get_lab_state', { labId: UUID });

    await (getDevice as unknown as { execute: (i: unknown, c: unknown) => Promise<unknown> }).execute({ deviceId: 'fw1' }, childCtx);
    expect(nest).toHaveBeenLastCalledWith('/eve/tools/get_device', { deviceId: 'fw1', labId: UUID });

    nest.mockResolvedValue({ outputs: [{ line: 'no shut', output: '' }] });
    await (applyDeviceConfig as unknown as { execute: (i: unknown, c: unknown) => Promise<unknown> }).execute(
      { labId: 'default', deviceId: 'SW1', commands: ['enable', 'conf t', 'int Gi0/2', 'no shut', 'end'] },
      childCtx,
    );
    expect(nest.mock.lastCall![0]).toBe('/eve/tools/apply_device_config');
    expect(nest.mock.lastCall![1]).toMatchObject({ labId: UUID, deviceId: 'SW1' });
  });

  it('prefers an explicit valid labId over an older bound session and updates the binding', () => {
    const ctx = { session: { id: 'sess_1' } };
    rememberLabSession(UUID, ctx);
    expect(resolveLabId(UUID_2, ctx)).toBe(UUID_2);
    expect(boundLabSession(ctx)).toBe(UUID_2);
  });

  it('throws GuardError for placeholders when no lab session is bound, while resolveOptionalLabId returns undefined', () => {
    const ctx = { session: { id: 'sess_unbound' } };
    expect(() => resolveLabId('default', ctx)).toThrow(GuardError);
    expect(() => resolveLabId(undefined, ctx)).toThrow(GuardError);
    expect(resolveOptionalLabId('default', ctx)).toBeUndefined();
    expect(resolveOptionalLabId(undefined, ctx)).toBeUndefined();
  });
});
