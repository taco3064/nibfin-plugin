# Sentry

This directory turns the Sentry internal integration's `issue` webhook into a "Website error" `request` (Proposal R13.6). The route is `src/routes/sentry.ts`; the writes go through `src/filing/`. The rules are those of the relay in `dashboard/src/sentry-relay/` of taco3064/gh-nibfin at commit `e8f3ed12a4f44f4963d2e8de210b39b9606621cb`.

- `signature.ts` checks `Sentry-Hook-Signature` against the exact body bytes, with the HMAC-SHA256 helper in `src/signature.ts`.
- `payload.ts` picks and validates the fields kept from the webhook.
- `verify.ts` decides whether the error came from a deployed build.
- `api.ts` reads from the Sentry API.
- `body.ts` writes the title, body and comment.
- `file.ts` applies the daily cap and files one delivery.

## Filing

The title is `Website error: <shortId>`. An open `request` with that title in the target gets one comment per delivery; a new request is filed if it closed meanwhile. Otherwise a new request is created, assigned to `taco3064` whoever owns the target. Without an open request with the title, nothing is written once 5 `Website error: ` requests were created in the target since the start of the UTC day, by any author. A request filed to replace one that closed during the comment is not checked against the cap again.

A delivery's writes carry the marker `<!-- nibfin-sentry-run: <Request-ID> -->`. A redelivery with the same `Request-ID` within a minute of the first one recognizes what that one wrote. A later one recognizes only the body of a request that is still open; otherwise it comments once more, or files a new request if none is open. Two deliveries for one error handled at the same moment are not guarded against each other.

## Verification

Anyone can send Sentry an event with chosen text through the website's public DSN. A request is *verified* only when the latest event of the Sentry issue has a full commit SHA as its release, the target has a successful `website.yml` push run on `main` for that commit, the event has no source map processing error, and every in-app frame resolves to a file under `dashboard/src/` that exists at that commit. Otherwise, including without `SENTRY_API_TOKEN` or when a read fails, the new request also gets the `pause` label and names the failed check, so that it waits for the Owner.

The Sentry title and culprit only ever appear inside code fences.
