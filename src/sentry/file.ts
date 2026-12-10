/*
 * Files one Sentry webhook delivery as a "Website error" request, or as a comment on the open
 * request with the same title. The rules around filing are those of
 * `dashboard/src/sentry-relay/file/file.ts` of taco3064/gh-nibfin at commit
 * e8f3ed12a4f44f4963d2e8de210b39b9606621cb; the writes go through `src/filing/`.
 */
import { fileRequests, openRequests, type Filed, type FilingClient } from '../filing/index.ts';
import { commentText, issueText, marker, title, TITLE_PREFIX } from './body.ts';
import type { SentryIssue } from './payload.ts';
import { verify, type VerifyConfig } from './verify.ts';

/**
 * The login a request filed from the Worker's variables is assigned to, whoever owns the target
 * repository. A saved connection assigns the admin who saved it instead.
 */
export const ASSIGNEE = 'taco3064';
/** How many new requests one UTC day may get, so that forged errors cannot file without limit. */
export const DAILY_CAP = 5;
/** How far before the receipt the delivery's own writes are looked for, to absorb clock skew. */
const SINCE_MARGIN_MS = 60_000;

export type Delivery = {
  client: FilingClient;
  /** The `owner/repo` the request is filed in. */
  target: string;
  /** The login a new request is assigned to. */
  assignee: string;
  /** How to check the error against a deployed build; without it the error is unverified. */
  verification?: VerifyConfig;
  /** Sentry's `Request-ID` of the delivery, already validated; it identifies the delivery's writes. */
  requestId: string;
  /** When the webhook arrived, in epoch milliseconds. */
  receivedAt: number;
  issue: SentryIssue;
};

export type Outcome = {
  decision: Filed['decision'] | 'daily cap reached';
  number?: number;
  /** Whether the error was verified; absent when filing ended before the check. */
  verified?: boolean;
  /** What filing did or why it failed; may quote GitHub calls, so it is not logged. */
  reason: string;
};

type ListedIssue = {
  title: string;
  created_at: string;
  pull_request?: unknown;
};

/**
 * How many "Website error" requests were created in `target` since the start of the UTC day of
 * `now`, by any author and in any state.
 */
export async function filedToday(client: FilingClient, target: string, now: number): Promise<number> {
  const start = new Date(now).setUTCHours(0, 0, 0, 0);
  const since = encodeURIComponent(new Date(start).toISOString());
  // `since` selects by update time, so the creation time is checked here.
  const issues = await client.list<ListedIssue>(`/repos/${target}/issues?state=all&labels=request&since=${since}`);
  return issues.filter(
    (i) => !i.pull_request && i.title.startsWith(TITLE_PREFIX) && Date.parse(i.created_at) >= start,
  ).length;
}

async function file({ client, target, assignee, verification, requestId, receivedAt, issue }: Delivery): Promise<Outcome> {
  const wanted = title(issue);
  const open = await openRequests(client, target);
  if (!open.has(wanted) && await filedToday(client, target, receivedAt) >= DAILY_CAP) {
    return { decision: 'daily cap reached', reason: `${DAILY_CAP} new requests were already filed today` };
  }
  const v = await verify(issue, { repository: target, github: client, config: verification });
  const [filed] = await fileRequests({
    client,
    repository: target,
    assignee,
    run: { marker: marker(requestId), since: new Date(receivedAt - SINCE_MARGIN_MS).toISOString() },
    subjects: [{
      title: wanted,
      body: issueText(issue, v),
      comment: commentText(issue, v),
      // An unverified request waits for a person, since its text may be forged.
      labels: v.verified ? [] : ['pause'],
    }],
  });
  const { decision, number, reason } = filed as Filed;
  return { decision, number, verified: v.verified, reason };
}

/** Files one delivery. It does not throw: a read that fails before filing is a `failed` outcome. */
export async function fileSentryIssue(delivery: Delivery): Promise<Outcome> {
  try {
    return await file(delivery);
  } catch (error) {
    return { decision: 'failed', reason: (error as Error).message };
  }
}
