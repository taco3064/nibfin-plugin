# Accepting changes to Plus's pages

Apply this section only when the diff touches the pages Plus shows to people:
`src/ui/`, `src/styles/`, `public/fonts/`, or `src/routes/page.ts`. For any other
change, ignore it.

The rules live in gh-nibfin. Read `taco3064/gh-nibfin/.nibfin/dashboard-ui-accept.md`
on its default branch and apply it to this diff:

    gh api repos/taco3064/gh-nibfin/contents/.nibfin/dashboard-ui-accept.md -H "Accept: application/vnd.github.raw"

Read `dashboard/` as `src/ui/` and `src/styles/`. If the file cannot be read,
say so in your result.
