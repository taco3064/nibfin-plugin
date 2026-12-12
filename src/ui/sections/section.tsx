import { type ReactNode } from 'react';
import { Badge } from '../components/badge.tsx';
import { type Status } from '../section-status.ts';

/** One function of a repository, as a sub-card with its status badge above its heading. */
export function Section({ status, children }: { status?: Status; children: ReactNode }) {
  return (
    <div className="grid min-w-0 grid-cols-1 gap-3 rounded-lg border border-border-subtle bg-background p-4">
      {status && <Badge variant={status.variant}>{status.text}</Badge>}
      {children}
    </div>
  );
}
