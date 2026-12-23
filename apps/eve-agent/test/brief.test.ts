import { describe, expect, it } from 'vitest';
import { BUILTIN_LABS, Engine } from '@netbench/engine';
import { briefBuild, briefConfig, briefPatch, briefState } from '../agent/lib/brief.ts';

function campus() {
  const engine = Engine.fromLab(BUILTIN_LABS.find((l) => l.id === 'lab-6-ospf-area0')!);
  const check = engine.check();
  return { state: engine.getState() as unknown as Record<string, unknown> & { packets: { drop?: boolean }[] }, check };
}
const size = (v: unknown) => JSON.stringify(v).length;

describe('what the model reads of an API answer', () => {
  it('keeps the verdict of a build and the ids that the next call needs', () => {
    const { state, check } = campus();
    const brief = briefBuild({ labId: 'x', lab: { devices: [] }, startupErrors: [], check, summary: '6 devices', state });
    expect(brief).toMatchObject({ labId: 'x', startupErrors: [], check, summary: '6 devices' });
    expect(brief['devices']).toContain('R1 router id=r1');
    expect(brief).not.toHaveProperty('lab');
  });

  it('keeps the output and the new configuration after a change, not the whole lab', () => {
    const { state } = campus();
    expect(briefConfig({ outputs: [{ line: 'end' }], runningConfig: 'hostname R1', state })).toEqual({ outputs: [{ line: 'end' }], runningConfig: 'hostname R1' });
    const patch = briefPatch({ ok: true, applied: ['remove r1'], state });
    expect(patch).toMatchObject({ ok: true, applied: ['remove r1'] });
    expect(size(patch)).toBeLessThan(size(state) / 20);
  });

  it('keeps interfaces, links and the last drops of the lab state', () => {
    const { state } = campus();
    const brief = briefState({ ...state, packets: Array.from({ length: 80 }, (_, i) => ({ n: i, drop: i % 10 === 0 })) });
    expect(brief['links']).toEqual(state['links']);
    expect((brief['devices'] as { ifaces: unknown[] }[])[0]!.ifaces.length).toBeGreaterThan(0);
    expect(brief['recentDrops']).toHaveLength(5);
    expect(size(brief)).toBeLessThan(size(state) / 2);
  });
});
