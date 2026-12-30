import { defineTool } from 'eve/tools';
import { z } from 'zod';
import { resolveLabId } from '../lib/lab-session.ts';
import { nest } from '../lib/nest.ts';

export default defineTool({
  description: 'Pulse the named devices on the canvas.',
  inputSchema: z.object({ labId: z.string().optional(), deviceIds: z.array(z.string()) }),
  async execute(input, ctx) {
    return nest('/eve/tools/highlight_devices', { ...input, labId: resolveLabId(input.labId, ctx) });
  },
});
