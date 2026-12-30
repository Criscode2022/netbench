import { defineTool } from 'eve/tools';
import { z } from 'zod';
import { briefState } from '../lib/brief.ts';
import { resolveLabId } from '../lib/lab-session.ts';
import { nest } from '../lib/nest.ts';

export default defineTool({
  description: 'Read devices, links, wifi associations, iface up/down, addressing, VLAN mode, OSPF neighbors, last check.',
  inputSchema: z.object({ labId: z.string().optional() }),
  async execute({ labId }, ctx) {
    return briefState(await nest<Record<string, unknown>>('/eve/tools/get_lab_state', { labId: resolveLabId(labId, ctx) }));
  },
});
