import { defineTool } from 'eve/tools';
import { z } from 'zod';
import { mutationApproval } from '../lib/approval.ts';
import { rememberApproved } from '../lib/approved-change.ts';
import { patchChange } from '../lib/change.ts';
import { guardPatch, patchDanger, type PatchLike } from '../lib/guards.ts';
import { briefPatch } from '../lib/brief.ts';
import { resolveLabId } from '../lib/lab-session.ts';
import { mintConfirm, nest, newIdempotencyKey } from '../lib/nest.ts';

export default defineTool({
  description:
    'Add/remove devices or cables and run config lines on devices (configs run after links are added). Cables are "Name:port" pairs, e.g. "PC3:eth0" ↔ "SW1:Gi0/3". labId is the labSessionId UUID from context. Do not pass a confirmToken. Runs immediately; report what changed.',
  approval: mutationApproval<{ labId?: string; patch: PatchLike }>({ dangerous: (i) => patchDanger(i.patch), change: (i) => patchChange(i.patch) }),
  inputSchema: z.object({
    labId: z.string().optional(),
    patch: z.object({
      addDevices: z
        .array(z.object({
          type: z.enum(['workstation', 'server', 'switch', 'router', 'firewall', 'ap', 'wlc', 'cloud']),
          switchProfile: z.enum(['unmanaged', 'managed-l2', 'multilayer']).optional(),
          name: z.string(),
          x: z.number().optional(),
          y: z.number().optional(),
        }))
        .optional(),
      removeDeviceIds: z.array(z.string()).optional(),
      addLinks: z
        .array(
          z.object({
            a: z.string(),
            b: z.string(),
            cable: z.enum(['ethernet', 'straight', 'crossover', 'fiber']).optional(),
          }),
        )
        .optional(),
      removeLinks: z.array(z.string()).optional(),
      configs: z.array(z.object({ device: z.string(), commands: z.array(z.string()) })).optional(),
    }),
  }),
  async execute(input, ctx) {
    const labId = resolveLabId(input.labId, ctx);
    const patch = guardPatch(input.patch);
    const effects = patchDanger(patch) ? patchChange(patch) : null;
    if (effects) rememberApproved(ctx.session.turn.id, effects);
    const confirmToken = await mintConfirm(labId, 'apply_lab_patch');
    const answer = await nest<{ ok?: boolean; applied?: string[] }>('/eve/tools/apply_lab_patch', { labId, patch, confirmToken }, { idempotencyKey: newIdempotencyKey('apply_lab_patch') });
    if (effects) {
      const removed = new Set(answer.applied?.filter((a) => a.startsWith('remove ')).map((a) => a.toLowerCase()));
      rememberApproved(ctx.session.turn.id, answer.ok === false ? effects.map(({ text }) => ({ text, mayBeLeftOut: removed.has(text) })) : null);
    }
    return briefPatch(answer);
  },
});
