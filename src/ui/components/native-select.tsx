import { ChevronDown } from 'lucide-react';
import { type ReactNode } from 'react';

/*
 * A native <select> with the look of the shadcn/ui Select, which would need a client script. The
 * wrapper carries every class, so that the <select> has only its name.
 */
export function NativeSelect({ name, children }: { name: string; children: ReactNode }) {
  return (
    <span className="relative block min-w-0 [&>select]:h-10 [&>select]:w-full [&>select]:min-w-0 [&>select]:appearance-none [&>select]:rounded-md [&>select]:border [&>select]:border-border [&>select]:bg-background [&>select]:pr-9 [&>select]:pl-3 [&>select]:text-base [&>select]:font-normal md:[&>select]:text-sm">
      <select name={name}>{children}</select>
      <ChevronDown aria-hidden="true" className="pointer-events-none absolute top-1/2 right-3 size-4 -translate-y-1/2 text-muted-foreground" />
    </span>
  );
}
