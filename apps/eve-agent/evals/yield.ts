import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';

/** A request older than this is one that somebody forgot to take back. */
export const REQUEST_LASTS_MS = 5 * 60_000;

/**
 * Whether another program is asking for the Mac's memory: `file` exists and was modified in the last 5 minutes. The
 * runner only looks at the file; its owner makes it, keeps it fresh and deletes it.
 */
export function memoryRequested(file: string, now = Date.now()): boolean {
  const modified = statSync(file, { throwIfNoEntry: false })?.mtimeMs;
  return modified !== undefined && now - modified < REQUEST_LASTS_MS;
}

/**
 * Whether a program with exactly this name runs now. Its arguments do not count: a crash reporter left behind by a game
 * carries the game's name there. A Mac that cannot answer counts as yes, so nobody's
 * game suffers.
 */
export function isRunning(program: string): boolean {
  try {
    execFileSync('pgrep', ['-x', program], { stdio: 'ignore' });
    return true;
  } catch (e) {
    return (e as { status?: number }).status !== 1;
  }
}
