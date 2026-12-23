/*
 * The records of Language version upgrades that one installation's object keeps (Proposal R13.32,
 * R13.10): one record for each target line raised for a repository and language, with the request
 * number and the declared lines that had already ended when it was raised. They tell that a target
 * is raised once, and that it is raised again only for a line whose support ended since. They are
 * deleted when the function is turned off and when the repository or installation is removed.
 */
import type { ObjectStorage } from './store.ts';

/** What is kept of one raised target. `ends` are the lines (`<line>`) already ended then. */
export type UpgradeRecord = { at: string; request: number; ends: string[] };

/** The records of a repository by `<language>:<target line>`. */
export type UpgradeRaised = Record<string, UpgradeRecord>;

const PREFIX = 'upgrade-raised:';
const prefixOf = (repositoryId: number) => `${PREFIX}${repositoryId}:`;

export class UpgradeRecords {
  private readonly storage: ObjectStorage;

  constructor(storage: ObjectStorage) {
    this.storage = storage;
  }

  async raised(repositoryId: number): Promise<UpgradeRaised> {
    const prefix = prefixOf(repositoryId);
    const found = await this.storage.list<UpgradeRecord>({ prefix });
    return Object.fromEntries([...found].map(([key, record]) => [key.slice(prefix.length), record]));
  }

  /** Writes the record; one already there for the same target keeps the union of the ended lines. */
  async record(repositoryId: number, language: string, target: string, ends: string[], request: number): Promise<null> {
    const key = `${prefixOf(repositoryId)}${language}:${target}`;
    const known = (await this.storage.get<UpgradeRecord>([key])).get(key);
    const union = [...new Set([...(known?.ends ?? []), ...ends])];
    await this.storage.put({ [key]: { at: new Date().toISOString(), request, ends: union } satisfies UpgradeRecord });
    return null;
  }

  /** The keys of the records of the repositories `covers` names. */
  async keys(covers: (repositoryId: number) => boolean): Promise<string[]> {
    const found = await this.storage.list({ prefix: PREFIX });
    return [...found.keys()].filter((key) => covers(Number(key.split(':')[1])));
  }
}
