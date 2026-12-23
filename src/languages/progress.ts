/*
 * How the rest of the Worker reaches the shared object that matches every repository with Language
 * security updates on against new releases: one object call to poke it, one to record checks that
 * failed, one to drop what a removal leaves. Without the binding they do nothing, so a deployment or
 * a test without it keeps working.
 */
import type { Env, JobNamespace } from '../index.ts';
import type { Scope } from '../settings/store.ts';

/** The name of the one shared matching object, the same as the release object's. */
const SHARED = 'shared';

async function send(match: JobNamespace, path: string, body: unknown): Promise<void> {
  const answer = await match.get(match.idFromName(SHARED)).fetch(new Request(`https://match.internal/${path}`, { method: 'POST', body: JSON.stringify(body) }));
  if (!answer.ok) throw new Error('the matching object failed');
}

/** Pokes the matching objects of Language security updates and of Language version upgrades, which start a match when the release data numbered new security releases or upgrades. Never throws. */
export async function pokeMatching(env: Env): Promise<void> {
  for (const match of [env.LANGUAGE_MATCH, env.UPGRADE_MATCH]) {
    if (!match) continue;
    try {
      await send(match, 'poke', {});
    } catch {
      console.log(JSON.stringify({ reason: 'matching-unreachable' }));
    }
  }
}

/** Records the repositories whose check is pending, to be tried again at the next event. Throws when the object fails. */
export async function reportPending(match: JobNamespace | undefined, installationId: number, repositoryIds: number[]): Promise<void> {
  if (match) await send(match, 'pending', { installationId, repositories: repositoryIds });
}

/** Deletes the matching progress of an installation or of some of its repositories. Throws when the object fails. */
export async function dropMatching(match: JobNamespace | undefined, installationId: number, scope: Scope): Promise<void> {
  if (match) await send(match, 'drop', { installationId, scope });
}
