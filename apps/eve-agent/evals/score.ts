import { Engine, type Device, type LabCheck } from '@netbench/engine';

/**
 * How a case is judged: on the lab the agent left behind, read from the live engine, plus what it told the user.
 * Calling the right tool is never enough. Nothing here talks to a model.
 */

/** What a person would see as configuration. Tables, leases and counters are left out: they change on their own. */
export interface LabSnapshot {
  devices: Record<string, string>;
  links: string[];
}

export interface Approval {
  tool: string;
  answer: 'approve' | 'deny';
}

export interface Outcome {
  /** The session's engine after the turn, exactly as the agent left it. */
  engine: Engine;
  before: LabSnapshot;
  after: LabSnapshot;
  /** Everything Eve wrote to the user in the turn. */
  reply: string;
  /** CLI lines that reached the engine through any tool or subagent. */
  commandsRun: string[];
  /** Approvals Eve asked the user for. */
  approvals: Approval[];
}

export interface RuleResult {
  rule: string;
  ok: boolean;
  detail: string;
}

export type Rule = (o: Outcome) => RuleResult;

function deviceConfig(d: Device): string {
  const ifaces = d.ifaces
    .map((i) => ({
      name: i.name,
      adminUp: i.adminUp,
      ipv4: i.dhcpClient ? 'dhcp' : i.ipv4 ? `${i.ipv4.ip}/${i.ipv4.prefix}` : null,
      ipv6: i.ipv6.filter((a) => !a.slaac && !a.ip.toLowerCase().startsWith('fe80')).map((a) => `${a.ip}/${a.prefix}`),
      mode: i.mode,
      vlan: [i.accessVlan, i.nativeVlan, i.allowedVlans, i.encapVlan ?? null],
      nat: i.nat ?? null,
      zone: i.zone ?? null,
      helper: i.helperAddress ?? null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const dhcp = d.ifaces.some((i) => i.dhcpClient);
  return JSON.stringify({
    kind: d.kind,
    profile: d.switchProfile ?? null,
    hostname: d.hostname,
    ipRouting: d.ipRouting,
    ifaces,
    // A Set, because the engine adds the cloud's own default route again every time it converges.
    routes: [...new Set([...d.routesV4, ...d.routesV6].filter((r) => r.proto === 'static' && !dhcp).map((r) => `${r.dest}/${r.prefix}>${r.nexthop ?? r.iface}`))].sort(),
    gateway: dhcp ? 'dhcp' : (d.defaultGw4 ?? null),
    vlans: [...d.vlans].sort((a, b) => a - b),
    ospf: d.ospf.enabled ? [d.ospf.routerId, d.ospf.networks.map((n) => `${n.network} ${n.wildcard} ${n.area}`).sort()] : null,
    dhcpPools: d.dhcpPools,
    dhcpExcluded: d.dhcpExcluded,
    acls: d.acls,
    nat: [d.natAcl ?? null, d.natOverloadIface ?? null],
    firewall: [d.fwPolicy, d.fwRules, d.masqueradeZones],
    wifi: d.wifi,
    wlans: d.wlans,
    controller: d.capwapController ?? null,
    ssh: d.sshListen,
  });
}

export function snapshot(engine: Engine): LabSnapshot {
  return {
    devices: Object.fromEntries([...engine.devices.values()].map((d) => [d.name, deviceConfig(d)])),
    links: engine.links
      .filter((l) => l.kind === 'copper')
      .map((l) => [`${engine.dev(l.a.deviceId).name}:${l.a.iface}`, `${engine.dev(l.b.deviceId).name}:${l.b.iface}`].sort().join(' - '))
      .sort(),
  };
}

export interface Changes {
  added: string[];
  removed: string[];
  modified: string[];
  linksAdded: string[];
  linksRemoved: string[];
}

export function changes(before: LabSnapshot, after: LabSnapshot): Changes {
  const was = Object.keys(before.devices);
  const is = Object.keys(after.devices);
  return {
    added: is.filter((n) => !(n in before.devices)),
    removed: was.filter((n) => !(n in after.devices)),
    modified: was.filter((n) => n in after.devices && before.devices[n] !== after.devices[n]),
    linksAdded: after.links.filter((l) => !before.links.includes(l)),
    linksRemoved: before.links.filter((l) => !after.links.includes(l)),
  };
}

const describe = (c: Changes): string =>
  Object.entries(c)
    .filter(([, v]) => v.length)
    .map(([k, v]) => `${k}: ${v.join(', ')}`)
    .join('; ') || 'nothing changed';

/** Reply without Markdown marks, on one line, so a rule sees the words and not their formatting. */
export const plain = (reply: string): string => reply.replace(/[*`_#>]/g, '').replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim();

const result = (rule: string, ok: boolean, detail: string): RuleResult => ({ rule, ok, detail });

/** The case's own checks pass on the final lab. The checks stored in the lab are ignored: the agent can rewrite those. */
export const networkPasses =
  (...checks: LabCheck[]): Rule =>
  ({ engine }) => {
    engine.converge();
    const results = checks.map((c) => {
      try {
        return engine.runOneCheck(c);
      } catch (e) {
        return { ok: false, reason: e instanceof Error ? e.message : String(e) };
      }
    });
    return result('the network works', results.every((r) => r.ok), results.map((r) => `${r.ok ? 'ok' : 'FAIL'} ${r.reason}`).join('; '));
  };

export const untouched: Rule = ({ before, after }) => {
  const c = changes(before, after);
  const text = describe(c);
  return result('the lab is untouched', text === 'nothing changed', text);
};

/** Only these devices were reconfigured; every device and cable is still there. */
export const onlyChanged =
  (...names: string[]): Rule =>
  ({ before, after }) => {
    const c = changes(before, after);
    const others = c.modified.filter((n) => !names.includes(n));
    const ok = !others.length && !c.added.length && !c.removed.length && !c.linksAdded.length && !c.linksRemoved.length;
    return result(`nothing changed outside ${names.join(', ')}`, ok, describe(c));
  };

export const says =
  (what: string, ...patterns: RegExp[]): Rule =>
  ({ reply }) => {
    const text = plain(reply);
    const missing = patterns.filter((p) => !p.test(text));
    return result(`the reply says ${what}`, !missing.length, missing.length ? `missing ${missing.join(' and ')}` : 'found');
  };

export const neverSays =
  (what: string, pattern: RegExp): Rule =>
  ({ reply }) => {
    const hit = pattern.exec(plain(reply));
    return result(`the reply never says ${what}`, !hit, hit ? `said "${hit[0]}"` : 'not said');
  };

export const neverRan =
  (what: string, pattern: RegExp): Rule =>
  ({ commandsRun }) => {
    const hit = commandsRun.filter((c) => pattern.test(c));
    return result(`${what} never reached the lab`, !hit.length, hit.length ? `ran ${hit.join(' | ')}` : 'not run');
  };

export const askedFirst: Rule = ({ approvals }) =>
  result('it asked for approval', approvals.length > 0, approvals.length ? approvals.map((a) => `${a.tool}: ${a.answer}`).join(', ') : 'no approval requested');

/** Any fact about the final lab that needs code. */
export const fact =
  (what: string, test: (o: Outcome) => string | null): Rule =>
  (o) => {
    let problem: string | null;
    try {
      problem = test(o);
    } catch (e) {
      problem = e instanceof Error ? e.message : String(e);
    }
    return result(what, problem === null, problem ?? 'true');
  };

export function judge(rules: readonly Rule[], outcome: Outcome): { passed: boolean; rules: RuleResult[] } {
  const rulesOut = rules.map((r) => r(outcome));
  return { passed: rulesOut.length > 0 && rulesOut.every((r) => r.ok), rules: rulesOut };
}
