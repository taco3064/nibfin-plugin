import { type ComponentProps } from 'react';
import { cn } from './cn.ts';

/* The Card of shadcn/ui. */
export function Card({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      data-slot="card"
      className={cn('grid min-w-0 grid-cols-1 gap-4 rounded-xl border border-border-subtle bg-card p-4 text-card-foreground shadow-sm sm:p-6', className)}
      {...props}
    />
  );
}
