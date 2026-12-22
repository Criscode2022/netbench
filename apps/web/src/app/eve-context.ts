import type { CheckResult, DeviceState, LabCheck, LabState, PacketEvent } from './api';

export interface EveContextInput {
  /** The session's own UUID, the only id that Eve's tools accept. */
  sessionId: string;
  state: LabState | null;
  selected: DeviceState | null;
  selectedPacket: PacketEvent | null;
  lastCheck: CheckResult | null;
  trace: { ok: boolean; label: string; dropDevice?: string; reason: string } | null;
  checkLabel: (check: LabCheck) => string;
}

const MAX_DEVICES = 40;
const MAX_DROPS = 3;

/** Default gateway of a host or managed switch, read from its running-config. */
export function gatewayOf(d: DeviceState): string | null {
  const m = d.runningConfig.match(/^ip route 0\.0\.0\.0 0\.0\.0\.0 (\S+)/m) ?? d.runningConfig.match(/^ip default-gateway (\S+)/m);
  return m?.[1] ?? null;
}

function deviceLine(d: DeviceState): string {
  const ips = d.ifaces.filter((i) => i.ipv4?.ip).map((i) => `${i.name}=${i.ipv4!.ip}/${i.ipv4!.prefix}`).join(',');
  const gw = gatewayOf(d);
  const ports = d.ifaces
    .filter((i) => i.peer && !i.isRadio && !i.name.includes('.') && !i.name.toLowerCase().startsWith('vlan'))
    .map((i) => `${i.name}→${i.peer!.device}${i.operUp ? '' : `(${i.status ?? (i.adminUp ? 'down' : 'disabled')})`}`)
    .join(',');
  return `- ${d.name} ${d.kind}${d.switchProfile ? ` profile=${d.switchProfile}${d.ipRouting ? ' ip-routing=on' : ''}` : ''} id=${d.id}${ips ? ` ip:${ips}` : ''}${gw ? ` gw:${gw}` : ''}${d.associatedSsid ? ` wifi:${d.associatedSsid}` : ''}${ports ? ` ports:${ports}` : ' ports:none'}`;
}

/**
 * Context block prepended to every message to Eve. Engine facts only (addresses, gateways, port state, last check,
 * recent drops) so the model rarely needs a get_lab_state round trip. Capped so a 40-device lab stays compact.
 *
 * Pure and free of Angular: the agent evals (apps/eve-agent/evals) build the same block, so they test what the web sends.
 */
export function buildEveContext(input: EveContextInput): string {
  const { state: st, selected: sel, selectedPacket: pkt, trace } = input;
  const lines = [
    '[NetBench context]',
    `labSessionId=${input.sessionId}`,
    `labId=${input.sessionId}`,
    `labName=${st?.name ?? ''}`,
    st?.goal ? `goal=${st.goal}` : '',
    sel ? `selectedDevice=${sel.name} id=${sel.id} kind=${sel.kind}${sel.switchProfile ? ` switchProfile=${sel.switchProfile}` : ''}` : 'selectedDevice=none',
    pkt ? `selectedPacket=${pkt.proto} ${pkt.srcIp ?? ''} → ${pkt.dstIp ?? ''} reason=${pkt.reason}` : 'selectedPacket=none',
  ];
  if (st) {
    lines.push(`devices(${st.devices.length}):`);
    for (const d of st.devices.slice(0, MAX_DEVICES)) lines.push(deviceLine(d));
    const last = input.lastCheck ?? st.lastCheck;
    if (last) lines.push(`lastCheck=${last.ok ? 'PASS' : 'FAIL'} ${last.results.map((r) => `${r.ok ? 'ok' : 'FAIL'}:${input.checkLabel(r.check)}${r.ok ? '' : ` (${r.reason})`}`).join('; ')}`);
    else lines.push('lastCheck=not run yet');
    const drops = st.packets.filter((p) => p.drop).slice(-MAX_DROPS);
    if (drops.length) lines.push(`recentDrops=${drops.map((p) => `${p.proto} ${p.srcIp ?? p.srcMac}→${p.dstIp ?? p.dstMac} at ${p.from.device}:${p.from.iface} "${p.reason}"`).join(' | ')}`);
    if (trace && !trace.ok) lines.push(`lastTrace=${trace.label}: dropped at ${trace.dropDevice ?? '?'} "${trace.reason}"`);
  }
  lines.push(
    'Use labId=labSessionId (the value above, verbatim) on every tool. Never pass confirmToken; the host mints it and mutating tools run immediately. Eight device kinds only. OSPF area 0. No BGP/MPLS/VXLAN/802.1X.',
  );
  return lines.filter(Boolean).join('\n');
}
