import { type ComponentProps } from 'react';
import { cn } from './cn.ts';

/* The Label of shadcn/ui, as a native <label> holding its text above its control. */
export function Label({ className, ...props }: ComponentProps<'label'>) {
  return <label data-slot="label" className={cn('grid min-w-0 grid-cols-1 content-start gap-1.5 text-sm font-medium', className)} {...props} />;
}
