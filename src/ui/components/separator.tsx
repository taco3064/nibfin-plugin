import { type ComponentProps } from 'react';
import { cn } from './cn.ts';

/* The Separator of shadcn/ui, as a native element. It only decorates. */
export function Separator({ className, ...props }: ComponentProps<'hr'>) {
  return <hr data-slot="separator" className={cn('border-t border-border-subtle', className)} {...props} />;
}
