import { fileRequests } from '../../src/filing/index.ts';
import type { FilingClient } from '../../src/filing/client.ts';
import type { Filed, Subject } from '../../src/filing/types.ts';

export const E2E = 'taco3064/nibfin-e2e';
export const GH_NIBFIN = 'taco3064/gh-nibfin';
export const SINCE = '2026-11-27T09:00:00Z';

export const runMarker = (id: string) => `<!-- nibfin-e2e:run ${id} -->`;
export const legMarker = (id: string, platform: string) => `<!-- nibfin-e2e:run ${id} leg ${platform} -->`;
export const origin = (repo: string, n: number) => `Origin: https://github.com/${repo}/issues/${n}`;

/** A subject, or one whose leg markers depend on the run that files it. */
export type Draft = Subject | ((runId: string) => Subject);

/** Every non-empty subset of `items`, each in the order of `items`. */
const subsets = (items: string[]): string[][] =>
  items.reduce<string[][]>((out, item) => [...out, ...out.map((s) => [...s, item]), [item]], []);

export const legSubject = (title = 'Scenario failed: a', platforms = ['linux']) => (id: string): Subject => ({
  title,
  body: 'unused',
  legs: {
    platforms,
    markers: Object.fromEntries(platforms.map((p) => [p, legMarker(id, p)])),
    texts: subsets(platforms).map((some) => ({ platforms: some, text: `occurrences on ${some.join(', ')}` })),
  },
});

export function fileAll(client: FilingClient, runId: string, drafts: Draft[]): Promise<Filed[]> {
  return fileRequests({
    client,
    repository: E2E,
    assignee: 'taco3064',
    run: { marker: runMarker(runId), since: SINCE },
    subjects: drafts.map((d) => (typeof d === 'function' ? d(runId) : d)),
  });
}

export async function file(client: FilingClient, runId: string, draft: Draft): Promise<Filed> {
  const [filed] = await fileAll(client, runId, [draft]);
  return filed as Filed;
}
