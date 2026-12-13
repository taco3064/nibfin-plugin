# Developing Plus's pages

Apply this section only when the change touches the pages Plus shows to people:
`src/ui/`, `src/styles/`, `public/fonts/`, or the routes that answer with a page
(`src/routes/page.ts`). For any other change, ignore it.

The rules live in one place, gh-nibfin. Before you design or change a page, read
the first section ("Developing the Dashboard frontend") of
`taco3064/gh-nibfin/.nibfin/dashboard-ui-delivery.md` on its default branch:

    gh api repos/taco3064/gh-nibfin/contents/.nibfin/dashboard-ui-delivery.md -H "Accept: application/vnd.github.raw"

Follow it with these readings for this repository:

- `dashboard/` means `src/ui/` and `src/styles/`; the Nibfin theme tokens are in
  `src/styles/tokens.css` and their bindings in `src/styles/bindings.css`.
- The screenshot script is `npm run screenshots` (`screenshots/run.ts`); it
  renders the pages from the Worker's own handler, with no server, and writes to
  the ignored `.screenshots/`.
- The checks are the ones in `.nibfin/settings.json`, not the Dashboard's.
- Ignore the "Writing the public website" section.

If that file cannot be read, say so in your result report and follow the token,
contrast, responsive and filled-button rules you can see in this repository's
existing pages.
