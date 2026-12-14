/** A crash this soon after the previous one is treated as a loop: ask the user instead of reloading again. */
export const RENDERER_RELOAD_WINDOW_MS = 10_000;

/**
 * Decides how the main window reacts when its workspace renderer goes away.
 *
 * - A clean exit is ordinary teardown and needs no action.
 * - The first crash, or one at least RENDERER_RELOAD_WINDOW_MS after the previous crash, reloads the window.
 * - A crash sooner than that after the previous one prompts, so a crash loop never reloads without a user choice.
 *
 * `previousCrashAt` is the timestamp (ms) of the last crash that was acted on, or undefined when there was none.
 */
export function decideMainRendererRecovery({ reason, now, previousCrashAt }) {
  if (reason === 'clean-exit') return 'ignore';
  if (typeof previousCrashAt === 'number' && now - previousCrashAt < RENDERER_RELOAD_WINDOW_MS) return 'prompt';
  return 'reload';
}
