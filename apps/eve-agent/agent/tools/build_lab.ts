import { defineTool } from 'eve/tools';
import { z } from 'zod';
import { mutationApproval } from '../lib/approval.ts';
import { rememberApproved } from '../lib/approved-change.ts';
import { buildChange, labConfigOf, type BuildLike } from '../lib/change.ts';
import { labJsonSchema } from '../lib/lab-schema.ts';
import { briefBuild } from '../lib/brief.ts';
import { resolveLabId } from '../lib/lab-session.ts';
import { mintConfirm, nest, newIdempotencyKey } from '../lib/nest.ts';

/** Building takes longer than a patch: the API validates, boots every device and converges before answering. */
const BUILD_TIMEOUT_MS = 60_000;

const namesDevice = (text: string, name: string) => new RegExp(`(^|[^\\w-])${name}([^\\w-]|$)`, 'i').test(text);

export default defineTool({
  description:
    'Replace the current lab with a new one. Load the build-lab skill first. Two modes: `lab` (full lab JSON: devices with startup config, links as "Name:port", checks) whenever the user says which devices or addresses, up to 40 devices; or `spec` (a short sentence) when the user leaves the topology open, and the engine picks devices and addresses. Switch ports are Gi0/1 to Gi0/8, router ports Gi0/0 to Gi0/3. labId is the labSessionId UUID from context, copied exactly. Do not pass confirmToken. Returns the devices, `check` (immediate result), and `startupErrors` (lines a device CLI rejected: fix and rebuild if any).',
  approval: mutationApproval<{ labId?: string } & BuildLike>({ dangerous: () => 'replaces the whole lab', change: buildChange }),
  inputSchema: z.object({
    labId: z.string().optional(),
    spec: z.string().optional(),
    lab: labJsonSchema.optional(),
  }),
  async execute(input, ctx) {
    const labId = resolveLabId(input.labId, ctx);
    if (!input.spec && !input.lab) throw new Error('Pass either spec (a sentence) or lab (full lab JSON).');
    if (input.spec && input.lab) throw new Error('Pass spec or lab, not both.');
    /** The corrected lab may differ only in the configuration of the devices that `fault` names. */
    const allowFixing = (fault: string) =>
      rememberApproved(
        ctx.session.turn.id,
        buildChange(input).map(({ text }) => {
          const device = input.lab?.devices.find((d) => text.startsWith(labConfigOf(d.name)) && namesDevice(fault, d.name));
          return { text, mustStartWith: device && labConfigOf(device.name) };
        }),
      );
    try {
      const confirmToken = await mintConfirm(labId, 'build_lab');
      const answer = await nest<{ startupErrors?: unknown[] }>(
        '/eve/tools/build_lab',
        { labId, spec: input.spec, lab: input.lab, confirmToken },
        { idempotencyKey: newIdempotencyKey('build_lab'), timeoutMs: BUILD_TIMEOUT_MS },
      );
      if (answer.startupErrors?.length) allowFixing(JSON.stringify(answer.startupErrors));
      else rememberApproved(ctx.session.turn.id, null);
      return briefBuild(answer);
    } catch (e) {
      allowFixing(e instanceof Error ? e.message : String(e));
      throw e;
    }
  },
});
