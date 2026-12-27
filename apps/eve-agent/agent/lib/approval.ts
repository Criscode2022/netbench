import { always, never, once } from 'eve/tools/approval';
import type { ApprovalPolicy } from 'eve/tools/approval';
import { isApprovedRetry } from './approved-change.ts';
import type { Effect } from './change.ts';

/**
 * Approval policy for mutating tools (apply_lab_patch, apply_device_config, build_lab).
 *
 * EVE_APPROVAL selects the mode (EVE_REQUIRE_APPROVAL=1 still means `always`):
 *   dangerous (default) pause only for calls the tool flags as destructive (replacing the lab, removing devices,
 *             shutting an interface down). A corrected attempt at a change the user just approved does not ask again
 *             (approved-change.ts).
 *   auto      never pause. Every change is still authorised server-side by a one-time confirmToken minted by the Eve
 *             host, but the drawer's Auto-approve switch then has nothing to ask about when it is off.
 *   once      pause the first time each tool is used in a session.
 *   always    pause on every call.
 *
 * The Angular drawer answers approval requests by itself until the user switches Auto-approve off, so every mode but
 * `auto` adds a click only when the user wants one.
 */
export type ApprovalMode = 'auto' | 'dangerous' | 'once' | 'always';

export function approvalMode(): ApprovalMode {
  if (process.env.EVE_REQUIRE_APPROVAL === '1') return 'always';
  const m = (process.env.EVE_APPROVAL ?? 'dangerous').trim().toLowerCase();
  return m === 'auto' || m === 'once' || m === 'always' ? m : 'dangerous';
}

export interface MutationApprovalOptions<TInput> {
  /** Return a short reason when the call is destructive; used only in `dangerous` mode. */
  dangerous?: (input: TInput) => string | undefined;
  /** What the call changes, to recognise a new attempt at an approved change. */
  change?: (input: TInput) => Effect[];
}

export function mutationApproval<TInput = unknown>(opts: MutationApprovalOptions<TInput> = {}): ApprovalPolicy<TInput> {
  switch (approvalMode()) {
    case 'always':
      return always<TInput>();
    case 'once':
      return once<TInput>();
    case 'dangerous':
      return (ctx) => {
        if (ctx.toolInput === undefined) return { type: 'approved', reason: 'not destructive' };
        const input = ctx.toolInput as TInput;
        if (!opts.dangerous?.(input)) return { type: 'approved', reason: 'not destructive' };
        if (opts.change && isApprovedRetry(ctx.session.turn.id, opts.change(input))) {
          return { type: 'approved', reason: 'the user already approved this change' };
        }
        return { type: 'user-approval' };
      };
    default:
      return never<TInput>();
  }
}
