/*
 * What the alert functions share: an alert as it is stored and listed, and what a webhook delivery
 * means for it.
 */

/**
 * An alert as the request lists it; `null` where the delivery does not say. Only these fields of a
 * payload are kept: never the alert's message, the rule's description or source code.
 */
export type Alert = {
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

/** What a delivery asks for: an alert to file, a dismissed one, or nothing. */
export type AlertDelivery =
  | { kind: 'raise'; alert: Alert; reopened: boolean }
  | { kind: 'dismiss'; number: number }
  | { kind: 'ignore' };
