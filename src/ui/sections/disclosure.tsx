import { ChevronDown } from 'lucide-react';
import { type ReactNode } from 'react';
import { Badge } from '../components/badge.tsx';
import { type Status } from '../section-status.ts';
import { TITLES } from '../titles.ts';

/*
 * One function of a repository, closed until the person opens it: an item of the shadcn/ui
 * Accordion as a native <details>, which needs no script.
 */
export function Disclosure({ status, children }: { status: Status; children: ReactNode }) {
  return (
    <details className="group min-w-0 border-b border-border-subtle last:border-b-0">
      <summary className="flex min-h-12 cursor-pointer list-none items-center gap-3 rounded-md py-3 hover:bg-muted [&::-webkit-details-marker]:hidden">
        <span className="min-w-0 flex-1 pl-2 text-sm font-medium">{TITLES[status.name]}</span>
        <Badge variant={status.variant} className="shrink-0">{status.text}</Badge>
        <ChevronDown aria-hidden="true" className="mr-2 size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180 motion-reduce:transition-none" />
      </summary>
      <div className="grid min-w-0 grid-cols-1 gap-4 px-2 pt-2 pb-5">{children}</div>
    </details>
  );
}
