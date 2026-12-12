import { type ReactNode } from 'react';

/** The notice of a list that GitHub holds more of than one request can read. */
export function CutShort(): ReactNode {
  return <p className="rounded-md bg-warning-bg px-3 py-2 text-sm text-warning">The list was cut short: GitHub holds more than one request can read.</p>;
}
