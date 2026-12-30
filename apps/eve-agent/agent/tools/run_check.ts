import { defineTool } from 'eve/tools';
import { z } from 'zod';
import { resolveLabId } from '../lib/lab-session.ts';
import { nest } from '../lib/nest.ts';

export default defineTool({
  description: 'Run built-in lab assertions or report ping failures with exact reasons.',
  inputSchema: z.object({ labId: z.string().optional() }),
  async execute({ labId }, ctx) {
    return nest('/eve/tools/run_check', { labId: resolveLabId(labId, ctx) });
  },
});
