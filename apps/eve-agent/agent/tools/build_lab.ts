import { defineTool } from 'eve/tools';
import { z } from 'zod';
import { mutationApproval } from '../lib/approval.ts';
import { guardLabId } from '../lib/guards.ts';
import { labJsonSchema } from '../lib/lab-schema.ts';
import { briefBuild } from '../lib/brief.ts';
import { mintConfirm, nest, newIdempotencyKey } from '../lib/nest.ts';

/** Building takes longer than a patch: the API validates, boots every device and converges before answering. */
const BUILD_TIMEOUT_MS = 60_000;

export default defineTool({
  description:
    'Replace the current lab with a new one. Load the build-lab skill first. Two modes: `lab` (full lab JSON: devices with startup config, links as "Name:port", checks) whenever the user says which devices or addresses, up to 40 devices; or `spec` (a short sentence) when the user leaves the topology open, and the engine picks devices and addresses. Switch ports are Gi0/1 to Gi0/8, router ports Gi0/0 to Gi0/3. labId is the labSessionId UUID from context, copied exactly. Do not pass confirmToken. Returns the devices, `check` (immediate result), and `startupErrors` (lines a device CLI rejected: fix and rebuild if any).',
  approval: mutationApproval<{ labId: string; spec?: string; lab?: unknown }>({ dangerous: () => 'replaces the whole lab' }),
  inputSchema: z.object({
    labId: z.string(),
    spec: z.string().optional(),
    lab: labJsonSchema.optional(),
  }),
  async execute(input) {
    const labId = guardLabId(input.labId);
    if (!input.spec && !input.lab) throw new Error('Pass either spec (a sentence) or lab (full lab JSON).');
    if (input.spec && input.lab) throw new Error('Pass spec or lab, not both.');
    const confirmToken = await mintConfirm(labId, 'build_lab');
    return briefBuild(await nest<Record<string, unknown>>(
      '/eve/tools/build_lab',
      { labId, spec: input.spec, lab: input.lab, confirmToken },
      { idempotencyKey: newIdempotencyKey('build_lab'), timeoutMs: BUILD_TIMEOUT_MS },
    ));
  },
});
