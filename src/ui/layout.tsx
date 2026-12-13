import { type ReactNode } from 'react';
import { LOGO } from './assets.ts';

/** The header and the centred column every page is laid out in. */
export function Layout({ children }: { children: ReactNode }) {
  return (
    <>
      <header className="border-b border-border-subtle bg-card">
        <div className="mx-auto flex w-full max-w-5xl items-center gap-3 px-4 py-3 sm:px-6">
          <img src={LOGO} alt="Nibfin" width={287} height={96} className="nf-brand-image h-8 w-auto" />
          <span className="font-heading text-lg font-semibold">Plus</span>
        </div>
      </header>
      <main className="mx-auto grid w-full max-w-5xl grid-cols-1 gap-6 px-4 py-6 sm:px-6">{children}</main>
    </>
  );
}
