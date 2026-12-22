/*
 * The records of Language security updates that one installation's object keeps (Proposal R13.24,
 * R13.10): one record for each release raised for a repository, so that the same release is never
 * raised twice, and the number of the request last written there. The owner action request has its
 * own records (R13.26): releases, ended version lines (one per line) and its request number. They
 * are all deleted when the function is turned off and when the repository or installation is removed.
 */
import { batches, type ObjectStorage } from './store.ts';

/** A security release of a language, as raised. */
export type RaisedRelease = { language: string; version: string };

/** What the job reads before it decides: the releases already raised, as `<language>:<version>`. */
export type Raised = {
  releases: string[];
  request: number | null;
  /** The same for the owner action request: its releases, its ended lines (`<language>:<line>`) and its request number. */
  owner: { releases: string[]; lines: string[]; request: number | null };
};

const recordPrefix = (repositoryId: number) => `language:${repositoryId}:`;
const requestKey = (repositoryId: number) => `language-request:${repositoryId}`;
const ownerPrefix = (repositoryId: number) => `language-owner:${repositoryId}:`;
const endedPrefix = (repositoryId: number) => `language-ended:${repositoryId}:`;
const ownerRequestKey = (repositoryId: number) => `language-owner-request:${repositoryId}`;

export class LanguageRecords {
  private readonly storage: ObjectStorage;

  constructor(storage: ObjectStorage) {
    this.storage = storage;
  }

  /** The names after `prefix` of the records that start with it. */
  private async names(prefix: string): Promise<string[]> {
    return [...(await this.storage.list({ prefix })).keys()].map((key) => key.slice(prefix.length));
  }

  async raised(repositoryId: number): Promise<Raised> {
    const stored = await this.storage.get<number>([requestKey(repositoryId), ownerRequestKey(repositoryId)]);
    return {
      releases: await this.names(recordPrefix(repositoryId)),
      request: stored.get(requestKey(repositoryId)) ?? null,
      owner: {
        releases: await this.names(ownerPrefix(repositoryId)),
        lines: await this.names(endedPrefix(repositoryId)),
        request: stored.get(ownerRequestKey(repositoryId)) ?? null,
      },
    };
  }

  /**
   * Records the releases, and the request when one was written. With `kind` 'owner' they go under
   * the owner action request's keys, together with the ended `lines` (`<language>:<line>`).
   */
  async record(
    repositoryId: number,
    releases: RaisedRelease[],
    request: number | null,
    kind: 'request' | 'owner' = 'request',
    lines: string[] = [],
  ): Promise<null> {
    const at = new Date().toISOString();
    const owner = kind === 'owner';
    const prefix = owner ? ownerPrefix(repositoryId) : recordPrefix(repositoryId);
    const writes: Record<string, unknown> = Object.fromEntries(releases
      .map(({ language, version }) => [`${prefix}${language}:${version}`, { at }]));
    if (owner) for (const line of lines) writes[`${endedPrefix(repositoryId)}${line}`] = { at };
    if (request !== null) writes[owner ? ownerRequestKey(repositoryId) : requestKey(repositoryId)] = request;
    // A storage call takes a limited number of keys; an old Go line can be in nearly every advisory.
    await Promise.all(batches(Object.entries(writes)).map((batch) => this.storage.put(Object.fromEntries(batch))));
    return null;
  }

  /** The keys of the records of the repositories `covers` names. */
  async keys(covers: (repositoryId: number) => boolean): Promise<string[]> {
    const keys: string[] = [];
    for (const prefix of ['language:', 'language-request:', 'language-owner:', 'language-ended:', 'language-owner-request:']) {
      keys.push(...[...(await this.storage.list({ prefix })).keys()].filter((key) => covers(Number(key.split(':')[1]))));
    }
    return keys;
  }
}
