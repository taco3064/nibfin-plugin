/*
 * What the filing modules share: the limits and text helpers, the types of a filing, the API paths
 * and the read of one Issue.
 */

import type { FilingClient } from './client.ts';

/** The label of the Issues filing creates and reuses. */
export const REQUEST_LABEL = 'request';
export const MAX_REASON = 4000;
export const MAX_BODY = 60000;

/** Caps untrusted text before it is fenced. */
export function cap(text: string, max = MAX_REASON): string {
  return text.length > max ? `${text.slice(0, max)}\n… (truncated, ${text.length - max} more characters)` : text;
}

/** Puts untrusted text in a code fence longer than any backtick run inside it, so it renders only as text. */
export function fence(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const f = '`'.repeat(Math.max(3, longest + 1));
  return `${f}text\n${text}\n${f}`;
}

export interface RequestIssue {
  number: number;
  title: string;
  html_url: string;
  state: string;
  body?: string | null;
  labels?: (string | { name?: string })[];
  assignees?: { login?: string }[];
  pull_request?: unknown;
}

export interface Filed {
  title: string;
  decision: 'created' | 'commented' | 'already filed' | 'already commented' | 'failed';
  number?: number;
  url?: string;
  reason: string;
  /** The login the subject named for a new request that could not be assigned, so the owner was. */
  notAssignable?: string;
}

/** The run whose subjects are filed. */
export interface Run {
  /**
   * Hidden marker, a one-line HTML comment, put in every body and comment of this run so that a
   * redo of the same run recognizes its own writes.
   */
  marker: string;
  /** When the run started, bounding the reads of comments and of this run's Issues. */
  since: string;
}

/** The text of a leg-built request for one subset of its platforms. */
export interface LegText {
  platforms: string[];
  text: string;
}

export interface Legs {
  /** The platforms of the failure's occurrences. */
  platforms: string[];
  /** For each platform, the hidden marker that records that this run filed that leg. */
  markers: Record<string, string>;
  /** The text for every non-empty subset of the platforms, each in the order of `platforms`. */
  texts?: LegText[];
  /**
   * Instead of `texts`: the body of each platform, from which the text of any subset is built as
   * one section per platform.
   */
  sections?: Record<string, string>;
}

/** The Issue a subject becomes a comment on, instead of a request under its title. */
export interface CommentTarget {
  /** The `owner/repo` of the Issue. */
  repository: string;
  number: number;
  /** Hidden marker that tells this subject's comments from other comments of the run. */
  marker: string;
}

export interface Subject {
  title: string;
  /** Body of a new request. */
  body: string;
  /** Comment on an open request with the same title; defaults to the body. */
  comment?: string;
  /** Labels a new request gets besides `request`; an Issue that is reused keeps its own. */
  labels?: string[];
  /**
   * The login a new request is assigned to, if it can be assigned; otherwise the filing's
   * assignee is. An Issue that is reused keeps its own assignees.
   */
  assignee?: string;
  /**
   * For a failure built from per-platform results. Filing then writes only the legs this run has
   * not yet marked on an Issue with this title, in any state.
   */
  legs?: Legs;
  commentOn?: CommentTarget;
}

/** One write filing made. */
export interface Write {
  /** The run marker it was written under. */
  marker: string;
  /** The title of the subject it was written for. */
  title: string;
  number: number;
  /** The repository of a covering Issue; absent for an Issue with the title in the target repository. */
  cover?: string;
  /** Whether the write created the Issue rather than commented on it. */
  created: boolean;
  /** The platforms whose leg markers the write carried; empty for a subject without legs. */
  legs: string[];
}

/**
 * The successful writes of earlier filings, kept in memory and handed to later ones so that they
 * count even while GitHub's issue and comment lists do not show them yet. Start with no records.
 */
export interface Carry {
  records: Write[];
}

/** What earlier filings of the carry wrote under this run's marker for the titles of the subjects. */
export interface Carried {
  /** Issues of the target repository this run commented on. */
  commented: Set<number>;
  /** Issues this run created, as re-read, by title. */
  created: Map<string, RequestIssue[]>;
  /** Comments on covering Issues. */
  covers: Write[];
}

/** Where and for which run filing writes. */
export interface Target {
  gh: FilingClient;
  /** The `owner/repo` the requests are filed in. */
  repository: string;
  /** The login assigned to a new request whose subject names none that can be assigned. */
  assignee: string;
  run: Run;
  /**
   * The admin who saved the setting that files this run. When set, comments outside the filing
   * repository go only where they are still its admin. It is unset only in a job stored by an
   * earlier version of Plus, which could file without a saved setting.
   */
  setter?: Setter;
}

export interface Setter {
  id: number;
  login: string;
}

/** Everything filing needs, read once per run. */
export interface FilingContext extends Target {
  /** Open `request` Issues by exact title, the lowest number first. */
  open: Map<string, RequestIssue>;
  /**
   * Issues of any state that this run already wrote to (its run marker in the body or in a comment
   * since the run started), by title, with the legs marked on them. Read only for the titles of
   * the subjects, so a request a leg filed and Scope then closed is not filed again.
   */
  runIssues: Map<string, RunIssue[]>;
  /**
   * By title, the numbers of the Issues seen or created under it. When a create is resent, an
   * Issue with one of these numbers is never taken to be the one the lost send created.
   */
  known: Map<string, Set<number>>;
  /**
   * `request` Issues of every state by exact title, the highest number first. Read once, and only
   * when a covering lookup needs it (see `coveringIssues`).
   */
  requests?: Promise<Map<string, RequestIssue[]>>;
  /** Where this filing records its successful writes for later ones. */
  carry?: Carry;
  /** What the carry held when this context was built; this filing's own writes are not in it. */
  carried?: Carried;
  /** When set, the earlier requests are kept only for these titles (the titles of the whole run). */
  keep?: ReadonlySet<string>;
  /** How the read of the earlier requests ended, once it has; `requests` is unset until it is read. */
  settled?: { ok: true; map: Map<string, RequestIssue[]> } | { failed: string };
  /** Whether filing may write to a repository, by lower-cased `owner/repo`, once asked. */
  writable?: Map<string, Promise<boolean>>;
}

export interface RunIssue {
  issue: RequestIssue;
  /** Platforms whose leg marker this run wrote on the Issue, in its body or a comment. */
  legs: Set<string>;
}

export interface Comment {
  body?: string | null;
}

export const issuesPath = (repo: string) => `/repos/${repo}/issues`;
export const commentsPath = (repo: string, number: number) => `${issuesPath(repo)}/${number}/comments`;
export const sinceQuery = (run: Run) => `since=${encodeURIComponent(run.since)}`;
/**
 * Whether `text` is one the run wrote under its marker for a request of a title. A comment on an
 * Issue that an entry named carries the marker too, with one of its own that this tells apart.
 */
export const runText = (text: string | null | undefined, marker: string) =>
  (text ?? '').includes(marker) && !(text ?? '').includes(marker.replace(' -->', ' entry '));
export const containsAll = (text: string | null | undefined, markers: readonly string[]) =>
  markers.every((m) => (text ?? '').includes(m));

/** An Issue of this run, with the texts (its body and comments since the run started) that carry the run marker. */
export interface RunIssueTexts {
  issue: RequestIssue;
  texts: string[];
}

/**
 * What the filing of a whole run reads once, so that its batches need not read it again. The
 * Issues here are the target repository's, as they were when the snapshot was read.
 */
export interface SharedReads {
  /** Every title the run files, in all its batches. */
  titles: string[];
  /** The lowest open `request` for each of those titles that has one. */
  open: RequestIssue[];
  /** This run's Issues with one of those titles, in the order GitHub lists them. */
  issues: RunIssueTexts[];
  /** The `request` Issues of every state for those titles, as `earlierRequests` reads them; set once a lookup read them. */
  earlier?: [string, RequestIssue[]][];
}

export const labelNames = (issue: RequestIssue) =>
  (issue.labels ?? []).map((l) => (typeof l === 'string' ? l : (l.name ?? '')));

export async function readIssue(ctx: FilingContext, number: number, repo = ctx.repository): Promise<RequestIssue> {
  return (await ctx.gh.rest<RequestIssue>('GET', `${issuesPath(repo)}/${number}`)).data;
}
