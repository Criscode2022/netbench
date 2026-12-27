import { defineState } from 'eve/context';
import type { Effect } from './change.ts';

/**
 * A change the user approved and a device then rejected, so that the corrected attempt does not ask again.
 *
 * It lives until the change works or the turn ends. The next attempt must be the same change: it may leave out what is
 * already applied and the line that was rejected, and nothing else may differ.
 */
export interface ApprovedChange {
  turnId: string;
  effects: ApprovedEffect[];
}
export interface ApprovedEffect {
  text: string;
  /** Already applied, or the very line that was rejected. */
  mayBeLeftOut?: boolean;
  /** The part that must stay the same when the API found fault with the rest. */
  mustStartWith?: string;
}

const state = defineState<ApprovedChange | null>('netbench.approved-change', () => null);

/** Remembers what is left of an approved change, or forgets it once it worked. */
export function rememberApproved(turnId: string, effects: ApprovedEffect[] | null): void {
  state.update(() => (effects?.length ? { turnId, effects } : null));
}

export function isApprovedRetry(turnId: string, next: readonly Effect[]): boolean {
  const approved = state.get();
  return approved !== null && approved.turnId === turnId && isSameChange(approved.effects, next);
}

export function isSameChange(approved: readonly ApprovedEffect[], next: readonly Effect[]): boolean {
  if (!next.length) return false;
  let n = 0;
  for (const effect of approved) {
    const text = next[n]?.text;
    const same = text !== undefined && (text === effect.text || (effect.mustStartWith !== undefined && text.startsWith(effect.mustStartWith)));
    if (same) n++;
    else if (!effect.mayBeLeftOut) return false;
  }
  return n === next.length;
}
