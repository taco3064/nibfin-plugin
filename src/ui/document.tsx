import { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { APPLE_TOUCH_ICON, FAVICON } from './assets.ts';
import { stylesheet } from './stylesheet.ts';

/*
 * A whole page as HTML text. It is static markup with the compiled stylesheet inline and no script.
 * The stylesheet is the only text inserted unescaped, and it holds no request or settings data.
 */
export function renderDocument(body: ReactNode): string {
  return `<!doctype html>${renderToStaticMarkup(
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>Nibfin Plus settings</title>
        <link rel="icon" type="image/png" href={FAVICON} />
        <link rel="apple-touch-icon" href={APPLE_TOUCH_ICON} />
        <style dangerouslySetInnerHTML={{ __html: stylesheet }} />
      </head>
      <body>{body}</body>
    </html>,
  )}`;
}
