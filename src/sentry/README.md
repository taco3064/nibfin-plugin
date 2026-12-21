# Sentry

This directory turns a Sentry integration's `issue` webhook into a "Website error" `request` (Proposal R13.6). The routes are `src/routes/sentry.ts` (internal integrations), `src/routes/sentry-integration.ts` (the webhook of Plus's public integration) and `src/routes/sentry-connect.ts` (connecting it); the writes go through `src/filing/`. The rules are those of the relay in `dashboard/src/sentry-relay/` of taco3064/gh-nibfin at commit `e8f3ed12a4f44f4963d2e8de210b39b9606621cb`.

- `connection.ts` is the two forms of a repository's connection, and the validation of the settings forms.
- `integration.ts` is what Plus asks Sentry as the public integration: exchanging an installation's code, a new token, finishing the installation.
- `installation.ts` is the `SentryInstallation` Durable Object, one per installation of the public integration, which holds only the id of the App installation that connected it.
- `signature.ts` checks `Sentry-Hook-Signature` against the exact body bytes, with the HMAC-SHA256 helper in `src/signature.ts`.
- `payload.ts` picks and validates the fields kept from the webhook.
- `verify.ts` decides whether the error came from a deployed build.
- `api.ts` reads from the Sentry API.
- `body.ts` writes the title, body and comment.
- `file.ts` applies the daily cap and files one delivery.

## Connections

### Public integration

An admin installs Plus's public integration in their Sentry organization. The redirect back is trusted only with the state in a signed cookie that binds it to the user, installation and repository, and the organization is the one Sentry names for the installation, not the one in the address. The token is stored in the App installation's object (`src/settings/sentry-auth.ts`); an index entry leads Sentry's installation id to that object. The token lasts eight hours and is renewed only when it is needed, with a request signed by the client secret; the object shares one renewal among simultaneous requests, because each new token ends the last. The repository's section names the Sentry installation and the project's id, so renaming the project keeps it filing.

### Internal integration

Each user creates an internal integration in their own Sentry organization and saves it on the settings page as the `sentry` section of one repository, so it is stored, and removed, with that installation's data. The webhook URL names the installation and repository; the delivery is trusted only when signed with that connection's client secret, and the connection's project, token and repository are the only ones it can reach. Before filing, the admin who saved it must still be admin of the repository.

## Filing

The title is `Website error: <shortId>`. An open `request` with that title in the target gets one comment per delivery; a new request is filed if it closed meanwhile. Otherwise a new request is created, assigned to the admin who saved the connection. Without an open request with the title, nothing is written once 5 `Website error: ` requests were created in the target since the start of the UTC day, by any author. A request filed to replace one that closed during the comment is not checked against the cap again.

A delivery's writes carry the marker `<!-- nibfin-sentry-run: <Request-ID> -->`. A redelivery with the same `Request-ID` within a minute of the first one recognizes what that one wrote. A later one recognizes only the body of a request that is still open; otherwise it comments once more, or files a new request if none is open. Two deliveries for one error handled at the same moment are not guarded against each other.

## Verification

Anyone can send Sentry an event with chosen text through the website's public DSN. A request is *verified* only when the latest event of the Sentry issue has a full commit SHA as its release, the target has a successful run of the deploy workflow on `main` for that commit, started by `push` or `workflow_dispatch`, the event has no source map processing error, and every in-app frame resolves to a file under the source directory that exists at that commit. Otherwise the new request also gets the `pause` label, so that it waits for a person, and names the failed check, or says that verification is not configured (no verification fields, or for an internal integration no API token).

The Sentry title and culprit only ever appear inside code fences.
