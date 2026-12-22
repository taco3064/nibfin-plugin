/*
 * The hourly piggyback: every signed GitHub webhook pokes the shared release object once its answer
 * is decided. The object itself decides whether an hour has passed since the last read.
 */
import type { Context, Env } from '../index.ts';

/** The one object that holds the shared release data. */
export const SHARED = 'shared';

const unreachable = (): void => console.log(JSON.stringify({ reason: 'releases-unreachable' }));

/**
 * Pokes the release object in the background. Nothing is lost when it cannot be reached: the time of
 * the last read did not move, so the next event pokes again. Without the binding it does nothing.
 */
export function checkReleases(env: Env, ctx: Context): void {
  const releases = env.LANGUAGE_RELEASES;
  if (!releases) return;
  ctx.waitUntil((async () => {
    try {
      const answer = await releases.get(releases.idFromName(SHARED)).fetch(new Request('https://releases.internal/poke', { method: 'POST' }));
      if (!answer.ok) unreachable();
    } catch {
      unreachable();
    }
  })());
}
