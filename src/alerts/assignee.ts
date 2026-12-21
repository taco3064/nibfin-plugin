/*
 * Who a new alert request is assigned to: the first Assignee of the Nibfin Issue whose merged pull
 * request brought in one of the alerts' commits.
 */
import { failedCall } from '../filing/client.ts';
import { githubRequest } from '../github/app.ts';

/** The branch a Nibfin pull request delivers an Issue from. */
const ISSUE_BRANCH = /^nibfin\/issue-([1-9]\d{0,9})$/;

type Pull = { merged_at?: unknown; head?: { ref?: unknown; repo?: { id?: unknown } | null } | null };
type Issue = { number?: unknown; pull_request?: unknown; assignees?: { login?: unknown }[] };
type Delivered = { issue: number; mergedAt: number };

type Repository = { fullName: string; repositoryId: number };

/** The data of a read; null when it answers one of the `absent` statuses, and a throw for any other failure. */
async function read<T>(token: string, path: string, absent: number[]): Promise<T | null> {
  const answer = await githubRequest({ step: 'filing', method: 'GET', path, bearer: token });
  if (answer.ok) return answer.data as T;
  if (answer.status !== null && absent.includes(answer.status)) return null;
  throw failedCall('GET', path, answer);
}

/**
 * The merged Nibfin pull requests that hold `commit`. A fork's branch is left out, so that its
 * name cannot choose the Assignee. An unknown commit (404 or 422) has none.
 */
async function deliveredBy(token: string, { fullName, repositoryId }: Repository, commit: string): Promise<Delivered[]> {
  const pulls = await read<Pull[]>(token, `/repos/${fullName}/commits/${commit}/pulls?per_page=100`, [404, 422]);
  return (pulls ?? []).flatMap(({ merged_at: mergedAt, head }) => {
    const issue = ISSUE_BRANCH.exec(String(head?.ref))?.[1];
    if (typeof mergedAt !== 'string' || head?.repo?.id !== repositoryId || !issue) return [];
    return [{ issue: Number(issue), mergedAt: Date.parse(mergedAt) }];
  });
}

/**
 * The first Assignee of the Issue of the pull request merged last among those of `commits`, or
 * null when there is none: no such pull request, or an Issue that is missing, deleted,
 * transferred, a pull request or unassigned. Throws when GitHub cannot be read.
 */
export async function alertAssignee(token: string, repository: Repository, commits: string[]): Promise<string | null> {
  const delivered: Delivered[] = [];
  for (const commit of commits) delivered.push(...await deliveredBy(token, repository, commit));
  const last = delivered.sort((a, b) => b.mergedAt - a.mergedAt)[0];
  if (!last) return null;
  const issue = await read<Issue>(token, `/repos/${repository.fullName}/issues/${last.issue}`, [404, 410]);
  // A transferred Issue is answered by a redirect to its new number.
  if (!issue || issue.number !== last.issue || issue.pull_request) return null;
  const login = issue.assignees?.[0]?.login;
  return typeof login === 'string' ? login : null;
}
