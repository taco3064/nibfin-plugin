import { cva, type VariantProps } from 'class-variance-authority';
import { type ComponentProps } from 'react';
import { cn } from './cn.ts';

/* The Badge of shadcn/ui, in the status colors of the theme. A long login wraps. */
const badgeVariants = cva('inline-flex w-fit max-w-full items-center rounded-full border px-2.5 py-0.5 text-xs font-medium', {
  variants: {
    variant: {
      success: 'border-transparent bg-success-bg text-success',
      info: 'border-transparent bg-info-bg text-info',
      outline: 'border-border text-muted-foreground',
    },
  },
});

export type BadgeVariant = NonNullable<VariantProps<typeof badgeVariants>['variant']>;

export function Badge({ className, variant, ...props }: ComponentProps<'span'> & { variant: BadgeVariant }) {
  return <span data-slot="badge" data-variant={variant} className={cn(badgeVariants({ variant }), className)} {...props} />;
}
