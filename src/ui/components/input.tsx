import { type ComponentProps } from 'react';
import { cn } from './cn.ts';

/* The Input of shadcn/ui. */
export function Input({ className, ...props }: ComponentProps<'input'>) {
  return (
    <input
      data-slot="input"
      className={cn('h-10 w-full min-w-0 rounded-md border border-border bg-background px-3 py-1 text-base font-normal shadow-xs placeholder:text-muted-foreground md:text-sm', className)}
      {...props}
    />
  );
}
