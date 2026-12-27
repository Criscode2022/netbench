import { commandsDanger, type PatchLike } from './guards.ts';

/**
 * What a call changes, as a list of effects two calls can be compared by. The way a line is written does not count:
 * `int GigabitEthernet0/2` + `shut` and `interface Gi0/2` + `shutdown` are the same change.
 */
export interface Effect {
  text: string;
  /** Position of the CLI line behind it, for `apply_device_config`. */
  line?: number;
}

/** Lines that move between CLI modes or only show something. */
const CHANGES_NOTHING = /^(en(able)?|disable|conf\S*( t\S*)?|end|write( mem\S*)?|wr|copy run\S* start\S*|(do )?(show|ping\S*|traceroute\S*) .*|!.*)$/;
/** Lines that open a mode: what follows applies inside it. */
const OPENS_MODE = /^(interface|vlan|router|ip dhcp pool|ssid|wlan) /;

const canonical = (line: string): string =>
  line
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/^int(erface)? /, 'interface ')
    .replace(/^interface (?:gigabitethernet|gigabit|gige|gig|gi|g) ?(\d)/, 'interface gi$1')
    .replace(/^shut$/, 'shutdown')
    .replace(/^no shut$/, 'no shutdown')
    .replace(/^ip link set dev /, 'ip link set ');

const deviceKey = (name: string) => name.trim().toLowerCase();

export function configChange(device: string, commands: readonly string[]): Effect[] {
  const effects: Effect[] = [];
  let mode = '';
  commands.forEach((raw, line) => {
    const text = canonical(raw);
    if (!text || text === 'exit' || text === 'end') {
      mode = '';
      return;
    }
    if (CHANGES_NOTHING.test(text)) return;
    if (OPENS_MODE.test(text)) mode = text;
    effects.push({ text: `${deviceKey(device)} | ${mode} | ${text}`, line });
  });
  return effects;
}

const cable = (a: string, b: string) => [deviceKey(a), deviceKey(b)].sort().join(' - ');

export function patchChange(patch: PatchLike): Effect[] {
  return [
    ...(patch.addDevices ?? []).map((d) => ({ text: `add ${JSON.stringify({ ...d, x: undefined, y: undefined }).toLowerCase()}` })),
    ...(patch.removeDeviceIds ?? []).map((id) => ({ text: `remove ${deviceKey(id)}` })),
    ...(patch.addLinks ?? []).map((l) => ({ text: `link ${cable(l.a, l.b)}` })),
    ...(patch.removeLinks ?? []).map((id) => ({ text: `unlink ${id}` })),
    ...(patch.configs ?? []).flatMap((c) => configChange(c.device, c.commands).map(({ text }) => ({ text }))),
  ];
}

export interface BuildLike {
  spec?: string;
  lab?: {
    devices: readonly { name: string; kind: string; switchProfile?: string; startup?: readonly string[] }[];
    links?: readonly { a: string; b: string }[];
  };
}

/** The start of a device's configuration effect in a new lab. The rest is the configuration itself. */
export const labConfigOf = (device: string) => `config ${deviceKey(device)}: `;

const byText = (a: Effect, b: Effect) => (a.text < b.text ? -1 : a.text > b.text ? 1 : 0);
const deviceOf = (end: string) => end.split(':')[0]!;

/** A new lab: its devices, which ones are cabled together, and each configuration. A cable may move to another port. */
export function buildChange({ spec, lab }: BuildLike): Effect[] {
  if (!lab) return [{ text: `spec ${spec?.trim().toLowerCase() ?? ''}` }];
  return [
    ...lab.devices.map((d) => ({ text: `device ${deviceKey(d.name)} ${d.kind} ${d.switchProfile ?? ''}` })),
    ...(lab.links ?? []).map((l) => ({ text: `cable ${cable(deviceOf(l.a), deviceOf(l.b))}` })),
    ...lab.devices.flatMap((d) => {
      const lines = configChange(d.name, d.startup ?? []).map((e) => e.text);
      const shut = lines.filter((l) => commandsDanger([l.split(' | ').at(-1)!]));
      return [{ text: `${labConfigOf(d.name)}${lines.join('\n')}` }, ...shut.map((l) => ({ text: `shuts ${l}` }))];
    }),
  ].sort(byText);
}
