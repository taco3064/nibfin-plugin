/*
 * The records of Dependency updates that one installation's object keeps (Proposal R13.10, R13.19):
 * when, and as which Issue, Plus last filed the request of a repository, so that the 30 days are
 * counted and the request is found even while GitHub's lists do not show it. They are deleted with
 * the repository or the installation. This class also writes `gateLost` into the function's section.
 */
import { repositoryKey, type ObjectStorage, type RepositoryEntry } from './store.ts';
import type { GateMissing, UpdatesSection } from './updates.ts';

/** The request Plus last filed for a repository. */
export type UpdatesFiled = { at: string; number: number };

const recordKey = (repositoryId: number) => `updates-filed:${repositoryId}`;

export class UpdatesRecords {
  private readonly storage: ObjectStorage;

  constructor(storage: ObjectStorage) {
    this.storage = storage;
  }

  async filed(repositoryId: number): Promise<UpdatesFiled | null> {
    return (await this.storage.get<UpdatesFiled>([recordKey(repositoryId)])).get(recordKey(repositoryId)) ?? null;
  }

  private async section(repositoryId: number): Promise<{ entry: RepositoryEntry; choice: UpdatesSection } | null> {
    const entry = (await this.storage.get<RepositoryEntry>([repositoryKey(repositoryId)])).get(repositoryKey(repositoryId));
    const choice = entry?.sections.updates as UpdatesSection | undefined;
    return entry && choice && !choice.off ? { entry, choice } : null;
  }

  /** Records the request just filed; 'off' while the function is not on, so no record outlives a turn-off or a removal. */
  async record(repositoryId: number, number: number): Promise<'off' | 'recorded'> {
    if (!await this.section(repositoryId)) return 'off';
    await this.storage.put({ [recordKey(repositoryId)]: { at: new Date().toISOString(), number } satisfies UpdatesFiled });
    return 'recorded';
  }

  /**
   * Writes (a list) or removes (null) `gateLost`, only while the function is on and its choice is
   * still the one saved at `setAt`: a newer choice of an admin is never overwritten.
   */
  async gate(repositoryId: number, setAt: string, missing: GateMissing[] | null): Promise<'written' | 'changed'> {
    const found = await this.section(repositoryId);
    if (!found || found.choice.setAt !== setAt) return 'changed';
    const next: UpdatesSection = { ...found.choice };
    delete next.gateLost;
    if (missing) next.gateLost = { missing, at: new Date().toISOString() };
    await this.storage.put({
      [repositoryKey(repositoryId)]: { ...found.entry, sections: { ...found.entry.sections, updates: next } } satisfies RepositoryEntry,
    });
    return 'written';
  }

  /** The keys of the records of the repositories `covers` names. */
  async keys(covers: (repositoryId: number) => boolean): Promise<string[]> {
    return [...(await this.storage.list({ prefix: 'updates-filed:' })).keys()].filter((key) => covers(Number(key.split(':')[1])));
  }
}
