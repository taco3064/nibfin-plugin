/*
 * What Plus keeps of a Sentry `issue` webhook. Ported from `dashboard/src/sentry-relay/file/payload.ts`
 * of taco3064/gh-nibfin at commit e8f3ed12a4f44f4963d2e8de210b39b9606621cb.
 */

export const MAX_TEXT = 512;
export const TRUNCATED = '… (truncated)';

export const ACTIONS = ['created', 'unresolved'] as const;
export const LEVELS = ['fatal', 'error', 'warning', 'info', 'debug', 'sample'] as const;

export type Action = (typeof ACTIONS)[number];
export type Level = (typeof LEVELS)[number];

export type SentryIssue = {
  id: string;
  shortId: string;
  action: Action;
  level: Level;
  title: string;
  culprit: string;
  permalink: string;
  count: string;
  userCount: number;
  firstSeen: string;
  lastSeen: string;
};

const SHORT_ID = /^[A-Z0-9][A-Z0-9-]{0,63}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|\+00:00)$/;
const ID_MAX = 20;
const COUNT_MAX = 15;

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Accepts a digit string or a non-negative safe integer and returns its decimal string, or null.
 * Sentry's docs show id and count as strings and userCount as a number only in an example, so
 * either form is accepted.
 */
export function digits(value: unknown, maxLen: number): string | null {
  let s: string;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    s = String(value);
  } else if (typeof value === 'string' && /^[0-9]+$/.test(value)) {
    s = value;
  } else {
    return null;
  }
  return s.length <= maxLen ? s : null;
}

/** Shortens text over `MAX_TEXT` characters and marks the cut. */
export function cap(s: string): string {
  const chars = Array.from(s);
  if (chars.length <= MAX_TEXT) return s;
  return chars.slice(0, MAX_TEXT - Array.from(TRUNCATED).length).join('') + TRUNCATED;
}

/** Accepts an https URL on sentry.io or one of its subdomains. */
export function isSentryURL(s: string): boolean {
  // Only URL characters with no space, angle bracket or backtick, so the Issue body can put it
  // in a Markdown autolink as it is.
  if (s.length > MAX_TEXT || !/^[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+$/.test(s)) return false;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.username !== '' || u.password !== '' || u.port !== '') return false;
  return u.hostname === 'sentry.io' || u.hostname.endsWith('.sentry.io');
}

function isTimestamp(v: unknown): v is string {
  return typeof v === 'string' && v.length <= 40 && ISO_UTC.test(v) && !Number.isNaN(Date.parse(v));
}

function oneOf<T extends string>(list: readonly T[], v: unknown): v is T {
  return typeof v === 'string' && (list as readonly string[]).includes(v);
}

/** Picks the fields from a webhook's `data.issue`, or returns null when one is missing or malformed. */
export function buildPayload(action: unknown, issue: unknown): SentryIssue | null {
  if (!isRecord(issue) || !oneOf(ACTIONS, action)) return null;
  const id = digits(issue.id, ID_MAX);
  const count = digits(issue.count, COUNT_MAX);
  const users = digits(issue.userCount, COUNT_MAX);
  const userCount = users === null ? NaN : Number(users);
  const permalink = typeof issue.permalink === 'string' ? issue.permalink : issue.web_url;
  const culprit = issue.culprit ?? '';
  if (
    id === null
    || count === null
    || !Number.isSafeInteger(userCount)
    || typeof issue.shortId !== 'string'
    || !SHORT_ID.test(issue.shortId)
    || !oneOf(LEVELS, issue.level)
    || typeof issue.title !== 'string'
    || typeof culprit !== 'string'
    || typeof permalink !== 'string'
    || !isSentryURL(permalink)
    || !isTimestamp(issue.firstSeen)
    || !isTimestamp(issue.lastSeen)
  ) {
    return null;
  }
  return {
    id,
    shortId: issue.shortId,
    action,
    level: issue.level,
    title: cap(issue.title),
    culprit: cap(culprit),
    permalink,
    count,
    userCount,
    firstSeen: issue.firstSeen,
    lastSeen: issue.lastSeen,
  };
}
