import { beforeEach, describe, expect, it, vi } from 'vitest';

const nest = vi.hoisted(() => vi.fn());
vi.mock('../agent/lib/nest.ts', () => ({ nest, mintConfirm: async () => 'token', newIdempotencyKey: () => 'key' }));
vi.mock('eve/context', () => ({
  defineState: <T>(_name: string, initial: () => T) => {
    let value = initial();
    return { get: () => value, update: (fn: (v: T) => T) => void (value = fn(value)) };
  },
}));

import applyConfig from '../agent/tools/apply_device_config.ts';
import applyPatch from '../agent/tools/apply_lab_patch.ts';
import buildLab from '../agent/tools/build_lab.ts';
import { rememberApproved } from '../agent/lib/approved-change.ts';

const LAB = '00000000-0000-4000-8000-000000000001';
interface Tool {
  approval: (ctx: unknown) => { type: string };
  execute: (input: unknown, ctx: unknown) => Promise<unknown>;
}
const tools = { config: applyConfig, patch: applyPatch, build: buildLab } as unknown as Record<'config' | 'patch' | 'build', Tool>;

let turn = 'turn_1';
const asks = (tool: keyof typeof tools, input: object) =>
  tools[tool].approval({ toolInput: { labId: LAB, ...input }, session: { turn: { id: turn } } }).type === 'user-approval';
/** The user said yes, so the call runs and the API gives this answer. */
const run = async (tool: keyof typeof tools, input: object, answer: object | Error) => {
  nest.mockImplementationOnce(async () => {
    if (answer instanceof Error) throw answer;
    return answer;
  });
  await tools[tool].execute({ labId: LAB, ...input }, { session: { turn: { id: turn } } }).catch(() => {});
};

const sw1 = (...commands: string[]) => ({ deviceId: 'SW1', commands });
const ran = (...lines: string[]) => ({ outputs: lines.map((line) => ({ line, output: '' })) });
const rejectedAt = (n: number) => ({ outputs: Array.from({ length: n + 1 }, (_, i) => ({ output: '', error: i === n || undefined })) });

const SHUT = sw1('enable', 'conf t', 'interface Gi0/2', 'shutdown', 'end');

beforeEach(() => {
  turn = 'turn_1';
  rememberApproved(turn, null);
});

describe('one change asks once', () => {
  it('a shutdown rejected and written again, twice', async () => {
    const first = sw1('configure terminal', 'interface GigabitEthernet0/2', 'shutdown', 'end');
    expect(asks('config', first)).toBe(true);
    await run('config', first, rejectedAt(0));
    expect(asks('config', sw1('enable', 'configure terminal', 'int g0/2', 'shut', 'end'))).toBe(false);
    await run('config', sw1('enable', 'configure terminal', 'int g0/2', 'shut', 'end'), rejectedAt(2));
    expect(asks('config', { ...SHUT, deviceId: 'sw1' })).toBe(false);
  });

  it('leaves out a line that was rejected or already ran', async () => {
    await run('config', sw1('enable', 'conf t', 'hostname CORE', 'interface Gi0/2', 'description old', 'shutdown'), rejectedAt(4));
    expect(asks('config', SHUT)).toBe(false);
  });

  it('a request that never got an answer', async () => {
    await run('config', SHUT, new Error('timeout'));
    expect(asks('config', SHUT)).toBe(false);
  });

  it('a patch that failed after removing the device', async () => {
    const configs = [{ device: 'SW1', commands: ['enable', 'conf t', 'int Gi0/1', 'shut'] }];
    await run('patch', { patch: { removeDeviceIds: ['r1'], configs } }, { ok: false, error: 'SW1: % Invalid input', applied: ['remove r1'] });
    expect(asks('patch', { patch: { configs } })).toBe(false);
    expect(asks('config', sw1('enable', 'conf t', 'interface Gi0/1', 'shutdown'))).toBe(false);
  });

  const lab = (startup: string[], port = 'Gi0/1') => ({
    lab: {
      name: 'Two PCs',
      devices: [{ kind: 'switch', name: 'SW1' }, { kind: 'workstation', name: 'PC1', startup }, { kind: 'workstation', name: 'PC2', startup: ['ip addr add 10.0.0.2/24 dev eth0'] }],
      links: [{ a: 'PC1:eth0', b: `SW1:${port}` }, { a: 'PC2:eth0', b: 'SW1:Gi0/2' }],
    },
  });

  it('a new lab whose cable or startup line was rejected', async () => {
    await run('build', lab(['ip addr add 10.0.0.1/24 dev eth0'], 'Gi0/24'), new Error('invalid lab: link b: SW1 has no port Gi0/24'));
    expect(asks('build', lab(['ip addr add 10.0.0.1/24 dev eth0']))).toBe(false);
    await run('build', lab(['ip address 10.0.0.1/24']), { startupErrors: [{ device: 'PC1', line: 'ip address 10.0.0.1/24', error: 'unknown' }] });
    expect(asks('build', lab(['ip addr add 10.0.0.1/24 dev eth0']))).toBe(false);
  });

  it('but not for a different or bigger lab', async () => {
    const wrong = lab(['ip address 10.0.0.1/24']);
    const fixed = lab(['ip addr add 10.0.0.1/24 dev eth0']);
    await run('build', wrong, { startupErrors: [{ device: 'PC1', line: 'ip address 10.0.0.1/24', error: 'unknown' }] });
    expect(asks('build', { lab: { ...fixed.lab, devices: [...fixed.lab.devices, { kind: 'router', name: 'R1' }] } })).toBe(true);
    expect(asks('build', { lab: { ...fixed.lab, links: fixed.lab.links.slice(1) } })).toBe(true);
    // PC2 was not at fault, so its configuration must stay.
    expect(asks('build', { lab: { ...fixed.lab, devices: fixed.lab.devices.map((d) => (d.name === 'PC2' ? { ...d, startup: ['ip addr add 10.9.9.9/24 dev eth0'] } : d)) } })).toBe(true);
    // Nor may the corrected device shut a port the user never saw.
    expect(asks('build', lab(['ip addr add 10.0.0.1/24 dev eth0', 'ip link set eth0 down']))).toBe(true);
    expect(asks('build', { spec: 'two PCs and a switch' })).toBe(true);
  });
});

describe('a different or bigger change still asks', () => {
  beforeEach(() => run('config', SHUT, rejectedAt(0)));

  it.each([
    ['another port', sw1('enable', 'conf t', 'interface Gi0/3', 'shutdown')],
    ['another device', { ...SHUT, deviceId: 'SW2' }],
    ['a second port', sw1('enable', 'conf t', 'interface Gi0/2', 'shutdown', 'interface Gi0/3', 'shutdown')],
    ['an extra harmless line', sw1('enable', 'conf t', 'interface Gi0/2', 'shutdown', 'exit', 'hostname X')],
    ['the shutdown outside its port', sw1('enable', 'conf t', 'shutdown')],
  ])('%s', (_what, input) => {
    expect(asks('config', input)).toBe(true);
  });

  it('a patch with a removal added', () => {
    expect(asks('patch', { patch: { removeDeviceIds: ['r1'], configs: [{ device: 'SW1', commands: SHUT.commands }] } })).toBe(true);
  });

  it('a retry that drops a line nobody rejected', async () => {
    const bounce = sw1('enable', 'conf t', 'interface Gi0/2', 'shutdown', 'no shutdown');
    await run('config', bounce, rejectedAt(1));
    expect(asks('config', SHUT)).toBe(true);
  });
});

describe('the approval ends', () => {
  it('when the change works', async () => {
    await run('config', SHUT, ran(...SHUT.commands));
    expect(asks('config', SHUT)).toBe(true);
  });

  it('with the turn', async () => {
    await run('config', SHUT, rejectedAt(0));
    turn = 'turn_2';
    expect(asks('config', SHUT)).toBe(true);
  });
});

describe('what reaches the device', () => {
  it('starts with enable and names ports the way the device does', async () => {
    await run('config', sw1('configure terminal', 'interface GigabitEthernet0/2', 'shutdown'), ran());
    expect(nest.mock.lastCall![1].commands).toEqual(['enable', 'configure terminal', 'interface Gi0/2', 'shutdown']);
    await run('config', { deviceId: 'PC1', commands: ['ip link set eth0 up'] }, ran());
    expect(nest.mock.lastCall![1].commands).toEqual(['ip link set eth0 up']);
  });
});
