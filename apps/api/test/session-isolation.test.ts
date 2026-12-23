import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { attachWs, createApp } from '../src/create-app.ts';

const BUILTIN = 'lab-1-first-ipv4-ping';
const ANA_KEY = 'lab-ana0browser0key';

/** Every Eve tool that takes a lab, with arguments that would work on the built-in lab. */
const TOOLS: [string, Record<string, unknown>][] = [
  ['confirm', { purpose: 'apply_device_config' }],
  ['get_lab_state', {}],
  ['get_device', { deviceId: 'PC1' }],
  ['get_path', { src: 'PC1', dst: '10.0.0.20' }],
  ['run_check', {}],
  ['highlight_devices', { deviceIds: ['pc1'] }],
  ['apply_device_config', { deviceId: 'PC1', commands: ['hostname HACKED'], confirmToken: 'x' }],
  ['apply_lab_patch', { patch: { addDevices: [] }, confirmToken: 'x' }],
  ['build_lab', { spec: 'two PCs and a switch', confirmToken: 'x' }],
];

describe('two visitors with the same built-in lab open', () => {
  let app: INestApplication;
  let server: ReturnType<INestApplication['getHttpServer']>;
  let port: number;
  let ana: string;
  let ben: string;

  const guest = async () => (await request(server).post('/api/auth/guest').send({}).expect(201)).body.token as string;
  const open = async (body: object): Promise<string> =>
    (await request(server).post('/api/sessions').set({ Authorization: `Bearer ${await guest()}` }).send(body).expect(201)).body.sessionId;
  const tool = (name: string, body: object) => request(server).post(`/api/eve/tools/${name}`).send(body);
  const state = async (id: string) => (await request(server).get(`/api/sessions/${id}/state`).expect(200)).body;
  const names = async (id: string) => (await state(id)).devices.map((d: { hostname: string }) => d.hostname) as string[];
  const configure = async (id: string, line: string) => {
    const { confirmToken } = (await tool('confirm', { labId: id, purpose: 'apply_device_config' }).expect(201)).body;
    return tool('apply_device_config', { labId: id, deviceId: 'PC1', commands: [line], confirmToken });
  };

  beforeAll(async () => {
    app = await createApp();
    attachWs(app);
    await app.listen(0);
    server = app.getHttpServer();
    port = (server.address() as AddressInfo).port;
  });

  // Ana opens last, so a lookup by anything but the id would find her session.
  beforeEach(async () => {
    ben = await open({ labId: BUILTIN });
    ana = await open({ labId: BUILTIN, labKey: ANA_KEY });
  });

  afterAll(async () => {
    await app.close();
  });

  it.each(TOOLS)('%s refuses every id that is not a session id', async (name, args) => {
    const before = await state(ana);
    for (const ref of [BUILTIN, ANA_KEY, before.name, ana.slice(0, 8), ana.toUpperCase(), '', undefined, { id: ana }, [ana]]) {
      const r = await tool(name, { ...args, labId: ref });
      expect([400, 404], `${name} with ${JSON.stringify(ref)}: ${r.status}`).toContain(r.status);
      expect(r.body).not.toHaveProperty('sessionId');
      expect(r.body).not.toHaveProperty('confirmToken');
      if (ref === BUILTIN || ref === ANA_KEY) expect(r.text).not.toContain(ana);
    }
    const after = await state(ana);
    expect(after.devices).toEqual(before.devices);
  });

  it('the session routes and the socket refuse the built-in id too', async () => {
    await request(server).get(`/api/sessions/${BUILTIN}/state`).expect(404);
    for (const route of ['cli', 'check', 'solution', 'cancel', 'save', 'ping', 'path', 'confirm', 'edit', 'patch', 'config', 'build', 'highlight']) {
      await request(server).post(`/api/sessions/${BUILTIN}/${route}`).send({}).expect(404);
    }
    const code = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?sessionId=${BUILTIN}`);
      ws.on('close', resolve);
      ws.on('error', reject);
    });
    expect(code).toBe(4404);
  });

  it('every Eve tool works with the exact session id, and answers with that id only', async () => {
    const st = await tool('get_lab_state', { labId: ben }).expect(201);
    expect(st.body).toMatchObject({ id: BUILTIN, labId: ben, sessionId: ben });
    expect((await tool('get_device', { labId: ben, deviceId: 'PC1' }).expect(201)).body.name).toBe('PC1');
    expect((await tool('get_path', { labId: ben, src: 'PC1', dst: '10.0.0.20' }).expect(201)).body.ok).toBe(true);
    expect((await tool('run_check', { labId: ben }).expect(201)).body.ok).toBe(true);
    await tool('highlight_devices', { labId: ben, deviceIds: ['pc1'] }).expect(201);

    expect((await configure(ben, 'hostname BEN')).status).toBe(201);
    const patchToken = (await tool('confirm', { labId: ben, purpose: 'apply_lab_patch' }).expect(201)).body;
    expect(patchToken.labId).toBe(ben);
    const patch = { addDevices: [{ type: 'workstation', name: 'PC9' }] };
    await tool('apply_lab_patch', { labId: ben, patch, confirmToken: patchToken.confirmToken }).expect(201);
    expect(await names(ben)).toEqual(expect.arrayContaining(['BEN', 'PC9']));

    const { confirmToken } = (await tool('confirm', { labId: ben, purpose: 'build_lab' }).expect(201)).body;
    const built = await tool('build_lab', { labId: ben, spec: 'two PCs and a switch', confirmToken }).expect(201);
    expect(built.body.labId).toBe(ben);
    // The session keeps its id when its lab changes; the new lab's id opens nothing.
    expect((await tool('get_lab_state', { labId: ben }).expect(201)).body.id).toBe(built.body.lab.id);
    await tool('get_lab_state', { labId: built.body.lab.id }).expect(404);

    // None of it reached Ana's copy of the same lab.
    expect(await names(ana)).not.toEqual(expect.arrayContaining(['BEN']));
    expect(await names(ana)).not.toEqual(expect.arrayContaining(['PC9']));
    expect((await state(ana)).id).toBe(BUILTIN);
  });

  it("a confirmToken for one session does not change another visitor's", async () => {
    const { confirmToken } = (await tool('confirm', { labId: ben, purpose: 'apply_device_config' }).expect(201)).body;
    await tool('apply_device_config', { labId: ana, deviceId: 'PC1', commands: ['hostname BEN'], confirmToken }).expect(403);
    expect(await names(ana)).not.toContain('BEN');
  });
});
