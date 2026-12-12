import { type ReactNode } from 'react';

/** The centred column every page is laid out in. */
export function Layout({ children }: { children: ReactNode }) {
  return (
    <main className="mx-auto grid w-full max-w-3xl grid-cols-1 gap-6 px-4 py-8 sm:px-6">
      <p className="font-heading text-sm font-semibold tracking-wide text-muted-foreground">Nibfin Plus</p>
      {children}
    </main>
  );
}
