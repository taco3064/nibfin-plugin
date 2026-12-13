import { cva, type VariantProps } from 'class-variance-authority';
import { type ComponentProps } from 'react';
import { cn } from './cn.ts';

/* The Button of shadcn/ui. A link that looks like a button is an <a> with these classes. */
export const buttonVariants = cva(
  'inline-flex min-h-10 w-fit items-center justify-center gap-2 self-start justify-self-start rounded-md border px-4 py-2 text-sm font-medium no-underline transition-colors [&_svg]:size-4 [&_svg]:shrink-0',
  {
    variants: {
      variant: {
        default: 'border-transparent bg-primary text-primary-foreground hover:bg-primary/90',
        // Removal: an outline with only the label and icon in the danger color.
        destructive: 'border-border bg-card text-danger hover:bg-muted',
        outline: 'border-border bg-card text-foreground hover:bg-muted',
      },
    },
    defaultVariants: { variant: 'default' },
  },
);

export function Button({ className, variant, ...props }: ComponentProps<'button'> & VariantProps<typeof buttonVariants>) {
  return <button data-slot="button" className={cn(buttonVariants({ variant }), className)} {...props} />;
}
