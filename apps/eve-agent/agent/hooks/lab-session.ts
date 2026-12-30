import { defineHook } from 'eve/hooks';
import { boundLabSession, extractLabSessionId, rememberLabSession } from '../lib/lab-session.ts';

/**
 * Captures `labSessionId` from every incoming `[NetBench context]` message and propagates the parent's active
 * lab session into subagents on arrival, so neither Eve nor a subagent can ever hit a `"default"` 404.
 */
export const labSessionHook = defineHook({
  events: {
    'message.received'(event, ctx) {
      try {
        const extracted = extractLabSessionId(event.data.message);
        if (extracted) {
          rememberLabSession(extracted, ctx);
          return;
        }
        // Subagents receive only the parent's prompt; copy the parent's bound lab id into the child session.
        const inherited = boundLabSession(ctx);
        if (inherited) rememberLabSession(inherited, ctx);
      } catch {
        // Hooks must never fail a turn.
      }
    },
  },
});

export default labSessionHook;
