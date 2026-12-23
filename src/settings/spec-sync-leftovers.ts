/*
 * Deletes what the removed Specification sync stored in an installation's object: the Notion
 * authorizations, the `paused:proposal:` pauses, any mapping named `notion` or `proposal`, and the
 * `notion` and `proposal` sections of the repository entries. An entry left without any section is
 * deleted too, which includes one a removal once kept back for its Notion section.
 *
 * It runs before the first command or alarm an object answers, so nothing that is left is read or
 * shown. It only reads, deletes and rewrites what it finds, so it can be repeated after a failure,
 * and it writes nothing when nothing is found.
 */
import { batches, type ObjectStorage, type RepositoryEntry } from './store.ts';

const REMOVED_SECTIONS = ['notion', 'proposal'];
const REMOVED_PREFIXES = ['notion-auth:', 'paused:proposal:', 'mapping:notion:', 'mapping:proposal:'];

export async function dropSpecSyncLeftovers(storage: ObjectStorage): Promise<void> {
  const doomed: string[] = [];
  for (const prefix of REMOVED_PREFIXES) doomed.push(...(await storage.list({ prefix })).keys());
  const rewritten: Record<string, RepositoryEntry> = {};
  for (const [key, { fullName, sections }] of await storage.list<RepositoryEntry>({ prefix: 'repo:' })) {
    const names = Object.keys(sections);
    const kept = names.filter((name) => !REMOVED_SECTIONS.includes(name));
    if (kept.length === names.length) continue;
    if (kept.length === 0) doomed.push(key);
    else rewritten[key] = { fullName, sections: Object.fromEntries(kept.map((name) => [name, sections[name as keyof typeof sections]])) };
  }
  await Promise.all(batches(doomed).map((batch) => storage.delete(batch)));
  for (const batch of batches(Object.keys(rewritten))) {
    await storage.put(Object.fromEntries(batch.map((key) => [key, rewritten[key]])));
  }
}
