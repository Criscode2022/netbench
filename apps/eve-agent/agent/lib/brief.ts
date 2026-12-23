/**
 * What the model reads of an API answer. The API sends the whole lab state after every change, packets included: 24,000
 * characters for a six-device lab. The model needs 20 s to read that and a third of its context to keep it.
 */

interface Device {
  id: string;
  name: string;
  kind: string;
  runningConfig?: string;
}
interface State {
  devices?: Device[];
  packets?: { drop?: boolean }[];
  activity?: unknown;
}
type Answer = Record<string, unknown> & { state?: State };

const DROPS = 5;

const names = (state: State | undefined) => state?.devices?.map((d) => `${d.name} ${d.kind} id=${d.id}`);

/** `apply_device_config`: the output of each line and that device's new configuration. */
export function briefConfig({ state: _state, ...rest }: Answer): Record<string, unknown> {
  return rest;
}

/** `apply_lab_patch`: what was applied and which devices the lab has now. */
export function briefPatch({ state, ...rest }: Answer): Record<string, unknown> {
  return { ...rest, devices: names(state) };
}

/** `build_lab`: the model wrote the lab itself, so only the verdict comes back. */
export function briefBuild({ state, lab: _lab, ...rest }: Answer): Record<string, unknown> {
  return { ...rest, devices: names(state) };
}

/** `get_lab_state`: everything but the packet log, of which only the last drops matter. `get_device` has the configurations. */
export function briefState({ packets, activity: _activity, devices, ...rest }: State & Record<string, unknown>): Record<string, unknown> {
  return {
    ...rest,
    devices: devices?.map(({ runningConfig: _config, ...d }) => d),
    recentDrops: packets?.filter((p) => p.drop).slice(-DROPS),
  };
}
