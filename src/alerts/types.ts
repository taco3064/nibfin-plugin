/*
 * What the alert functions share: an alert as it is stored and listed, and what a webhook delivery
 * means for it.
 */

/**
 * A CodeQL alert as the request lists it; `null` where the delivery does not say. Only these fields
 * of a payload are kept: never the alert's message, the rule's description or source code.
 */
export type CodeqlAlert = {
  number: number;
  /** A link on github.com. */
  url: string | null;
  rule: string | null;
  severity: string | null;
  path: string | null;
  line: number | null;
  /** The commit it was found on, as a hexadecimal SHA in lower case. */
  commit: string | null;
};

/**
 * A Dependabot alert as the request lists it; `null` where the delivery does not say. Only these
 * fields of a payload are kept: never the advisory's summary, description or references, nor a
 * dismissal comment.
 */
export type DependabotAlert = {
  number: number;
  /** A link on github.com. */
  url: string | null;
  /** The advisory's GHSA id. */
  ghsa: string | null;
  /** The advisory's CVE id. */
  cve: string | null;
  package: string | null;
  ecosystem: string | null;
  severity: string | null;
  /** The vulnerable version range. */
  range: string | null;
  /** The first patched version. */
  patched: string | null;
  /** The path of the manifest that names the package. */
  manifest: string | null;
  /** A Dependabot alert names no commit, so it is filed once until it is reopened. */
  commit: null;
};

export type Alert = CodeqlAlert | DependabotAlert;

/** What a delivery asks for: an alert to file, a dismissed one, or nothing. */
export type AlertDelivery =
  | { kind: 'raise'; alert: Alert; reopened: boolean }
  | { kind: 'dismiss'; number: number }
  | { kind: 'ignore' };
