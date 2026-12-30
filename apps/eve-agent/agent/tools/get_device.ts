import { defineTool } from 'eve/tools';
import { z } from 'zod';
import { resolveLabId } from '../lib/lab-session.ts';
import { nest } from '../lib/nest.ts';

export default defineTool({
  description: 'Running-config, startup-config, ARP/NDP, MAC table, wifi association for one node.',
  inputSchema: z.object({ labId: z.string().optional(), deviceId: z.string() }),
  async execute(input, ctx) {
    return nest('/eve/tools/get_device', { ...input, labId: resolveLabId(input.labId, ctx) });
  },
});
