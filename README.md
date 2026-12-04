# nibfin-plugin

Nibfin Plus is an optional GitHub App and the Cloudflare Worker (`nibfin-plus`) behind it, for integrations run by the operator. It is separate from the Nibfin product: it is not part of the image, the `gh-nibfin` executable or `init`, and it puts no files in users' repositories.

The Worker currently serves only `GET /health`.

## Local development

Requires Node 24 or later. Install the locked dependencies with `npm ci`.

| Command | What it does |
|---|---|
| `npm run build` | Bundles the Worker into `dist/` with a Wrangler dry run; nothing is uploaded. |
| `npm run typecheck` | Type-checks the sources and tests. |
| `npm run lint` | Checks code and formatting with ESLint. |
| `npm test` | Runs the tests with Node's test runner and requires full coverage of the source files they load. |

## Deployment

Deployment is by workflow, never from a local machine. The workflow is added separately.
