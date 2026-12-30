import { defineTool } from 'eve/tools';
import { z } from 'zod';
import { mutationApproval } from '../lib/approval.ts';
import { rememberApproved } from '../lib/approved-change.ts';
import { configChange } from '../lib/change.ts';
import { commandsDanger, guardCommands } from '../lib/guards.ts';
import { briefConfig } from '../lib/brief.ts';
import { resolveLabId } from '../lib/lab-session.ts';
import { mintConfirm, nest, newIdempotencyKey } from '../lib/nest.ts';

export default defineTool({
  description:
    'Run CLI commands on one node as if typed (Linux: ip addr add/del, ip route add/del/replace, nmcli, dhclient; Cisco: enable, conf t, interface …, no shutdown, ip route / no ip route, end). Stops at the first rejected line and returns each output. labId is the labSessionId UUID from context; deviceId is the device id or name. Do not pass a confirmToken. Runs immediately.',
  approval: mutationApproval<{ labId?: string; deviceId: string; commands: string[] }>({
    dangerous: (i) => commandsDanger(i.commands),
    change: (i) => configChange(i.deviceId, i.commands),
  }),
  inputSchema: z.object({
    labId: z.string().optional(),
    deviceId: z.string().min(1),
    commands: z.array(z.string()).min(1).max(60),
  }),
  async execute(input, ctx) {
    const labId = resolveLabId(input.labId, ctx);
    const commands = guardCommands(input.commands);
    // This call runs only if the user approved it or it needs no approval. Only the first kind has a later attempt to cover.
    const effects = commandsDanger(commands) ? configChange(input.deviceId, commands) : null;
    if (effects) rememberApproved(ctx.session.turn.id, effects);
    const confirmToken = await mintConfirm(labId, 'apply_device_config');
    const answer = await nest<{ outputs?: { error?: boolean }[] }>(
      '/eve/tools/apply_device_config',
      { labId, deviceId: input.deviceId.trim(), commands, confirmToken },
      { idempotencyKey: newIdempotencyKey('apply_device_config') },
    );
    if (effects) {
      const ran = answer.outputs?.length ?? 0;
      const rejected = answer.outputs?.some((o) => o.error);
      rememberApproved(ctx.session.turn.id, rejected ? effects.map(({ text, line }) => ({ text, mayBeLeftOut: line! < ran })) : null);
    }
    return briefConfig(answer);
  },
});
