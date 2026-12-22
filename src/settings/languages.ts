/*
 * The records of Language security updates that one installation's object keeps (Proposal R13.24,
 * R13.10): one record for each release raised for a repository, so that the same release is never
 * raised twice, and the number of the request last written there. They are deleted when the
 * function is turned off and when the repository or installation is removed.
 */
import type { ObjectStorage } from './store.ts';

/** A security release of a language, as raised. */
export type RaisedRelease = { language: string; version: string };

/** What the job reads before it decides: the releases already raised, as `<language>:<version>`. */
export type Raised = { releases: string[]; request: number | null };

const recordPrefix = (repositoryId: number) => `language:${repositoryId}:`;
const requestKey = (repositoryId: number) => `language-request:${repositoryId}`;

export class LanguageRecords {
  private readonly storage: ObjectStorage;

  constructor(storage: ObjectStorage) {
    this.storage = storage;
  }

  async raised(repositoryId: number): Promise<Raised> {
    const prefix = recordPrefix(repositoryId);
    const found = await this.storage.list({ prefix });
    const request = (await this.storage.get<number>([requestKey(repositoryId)])).get(requestKey(repositoryId));
    return { releases: [...found.keys()].map((key) => key.slice(prefix.length)), request: request ?? null };
  }

  /** Records the releases, and the request when one was written. */
  async record(repositoryId: number, releases: RaisedRelease[], request: number | null): Promise<null> {
    const at = new Date().toISOString();
    const writes: Record<string, unknown> = Object.fromEntries(releases
      .map(({ language, version }) => [`${recordPrefix(repositoryId)}${language}:${version}`, { at }]));
    if (request !== null) writes[requestKey(repositoryId)] = request;
    await this.storage.put(writes);
    return null;
  }

  /** The keys of the records of the repositories `covers` names. */
  async keys(covers: (repositoryId: number) => boolean): Promise<string[]> {
    const keys: string[] = [];
    for (const prefix of ['language:', 'language-request:']) {
      keys.push(...[...(await this.storage.list({ prefix })).keys()].filter((key) => covers(Number(key.split(':')[1]))));
    }
    return keys;
  }
}
