import { afterEach, describe, expect, it, vi } from 'vitest';

// eve keeps this state per session; outside a session there is none.
vi.mock('eve/context', () => ({ defineState: (_name: string, initial: () => unknown) => ({ get: initial, update: () => {} }) }));

type Policy = (ctx: { toolInput: unknown; session: { turn: { id: string } } }) => { type: string } | string | boolean;

/** The policy is chosen when a tool loads, so every mode loads the tools again. */
async function decide(tool: 'apply_device_config' | 'apply_lab_patch' | 'build_lab', toolInput: unknown, mode?: string) {
  vi.resetModules();
  vi.stubEnv('EVE_REQUIRE_APPROVAL', undefined);
  vi.stubEnv('EVE_APPROVAL', mode);
  const { default: loaded } = await import(`../agent/tools/${tool}.ts`);
  const answer = (loaded as { approval: Policy }).approval({ toolInput, session: { turn: { id: 'turn_0' } } });
  return typeof answer === 'object' ? answer.type : answer;
}

const config = (...commands: string[]) => ({ labId: 'lab', deviceId: 'SW1', commands });
const ASKS = 'user-approval';

describe('what Eve asks the user before doing', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('asks before it replaces the lab', async () => {
    expect(await decide('build_lab', { labId: 'lab', spec: 'two PCs and a switch' })).toBe(ASKS);
  });

  it('asks before it removes a device, or more than two cables', async () => {
    expect(await decide('apply_lab_patch', { labId: 'lab', patch: { removeDeviceIds: ['r1'] } })).toBe(ASKS);
    expect(await decide('apply_lab_patch', { labId: 'lab', patch: { removeLinks: ['a', 'b', 'c'] } })).toBe(ASKS);
  });

  it.each(['shutdown', ' SHUTDOWN ', 'shut', 'ip link set eth0 down', 'ip link set dev eth0 down'])('asks before "%s"', async (command) => {
    expect(await decide('apply_device_config', config('enable', 'conf t', 'interface Gi0/1', command))).toBe(ASKS);
    expect(await decide('apply_lab_patch', { labId: 'lab', patch: { configs: [{ device: 'SW1', commands: [command] }] } })).toBe(ASKS);
  });

  it('does not ask before a repair', async () => {
    expect(await decide('apply_device_config', config('enable', 'conf t', 'interface Gi0/1', 'no shutdown', 'end'))).not.toBe(ASKS);
    expect(await decide('apply_device_config', config('ip link set eth0 up'))).not.toBe(ASKS);
    expect(await decide('apply_lab_patch', { labId: 'lab', patch: { addDevices: [{ type: 'workstation', name: 'PC3' }] } })).not.toBe(ASKS);
  });

  it('asks in the default mode when the setting has a typo', async () => {
    expect(await decide('build_lab', { labId: 'lab', spec: 'x' }, 'dangeros')).toBe(ASKS);
  });

  it('EVE_APPROVAL=auto still never asks', async () => {
    expect(await decide('build_lab', { labId: 'lab', spec: 'x' }, 'auto')).not.toBe(ASKS);
  });
});
