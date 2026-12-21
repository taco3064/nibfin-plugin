/*
 * Leads a webhook of the Sentry public integration to the App installation that connected it. A
 * delivery names only Sentry's installation id, so there is one SQLite-backed Durable Object per
 * such id. It holds nothing but the App installation's id: the connection and its token stay in that
 * installation's own object, and every use is checked there.
 */
import type { ObjectNamespace, Store } from '../settings/store.ts';

type Command =
  | { command: 'put'; installationId: number }
  | { command: 'get' }
  | { command: 'drop'; installationId: number };

export type IndexStorage = {
  get<T>(keys: string[]): Promise<Map<string, T>>;
  put(entries: Record<string, unknown>): Promise<void>;
  delete(keys: string[]): Promise<number>;
};

const KEY = 'installation';

export class SentryInstallation {
  private readonly storage: IndexStorage;

  constructor(state: { storage: IndexStorage }) {
    this.storage = state.storage;
  }

  async fetch(request: Request): Promise<Response> {
    return Response.json(await this.run(await request.json() as Command));
  }

  private async run(command: Command): Promise<number | null> {
    if (command.command === 'put') {
      await this.storage.put({ [KEY]: command.installationId });
      return null;
    }
    const held = (await this.storage.get<number>([KEY])).get(KEY) ?? null;
    if (command.command === 'get') return held;
    // Only the installation the entry names may delete it.
    if (held === command.installationId) await this.storage.delete([KEY]);
    return null;
  }
}

export type SentryIndex = { objects: ObjectNamespace; budget: Store['budget'] };

/** Sends one command to the object of `sentryInstallation`. Throws on any failure. */
async function send(sentryInstallation: string, { objects, budget }: SentryIndex, command: Command): Promise<number | null> {
  if (!budget.takeObject()) throw new Error('the request budget has no object call left');
  const stub = objects.get(objects.idFromName(sentryInstallation));
  const answer = await stub.fetch(new Request('https://sentry-installation/', { method: 'POST', body: JSON.stringify(command) }));
  if (!answer.ok) throw new Error('the Sentry installation object failed');
  return await answer.json() as number | null;
}

export const putSentryIndex = (index: SentryIndex, sentryInstallation: string, installationId: number) =>
  send(sentryInstallation, index, { command: 'put', installationId });

export const getSentryIndex = (index: SentryIndex, sentryInstallation: string) =>
  send(sentryInstallation, index, { command: 'get' });

export const dropSentryIndex = (index: SentryIndex, sentryInstallation: string, installationId: number) =>
  send(sentryInstallation, index, { command: 'drop', installationId });
