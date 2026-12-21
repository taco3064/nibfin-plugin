/*
 * A user's connection of one Sentry project to one repository (Proposal R13.6, R13.9). It is the
 * `sentry` section of that repository, in its installation's object, so removing Plus deletes it
 * with its credentials. It has two forms: one through an internal integration, which holds its own
 * secrets, and one through Plus's public integration, which names a connected Sentry installation.
 * The values of the settings forms are validated here before they are stored.
 */

export const REGIONS = ['us', 'de'] as const;
export type Region = (typeof REGIONS)[number];

/** Where and how to check an error against the build the repository deployed. */
export type VerificationFields = {
  /** The file name of the workflow that deploys the website. */
  workflow: string;
  /** The repository directory the website's sources are in. */
  sourceDir: string;
  /** The path segment the website is served under, when it is not served at the root. */
  siteBase?: string;
};

export type ConnectionFields = {
  organization: string;
  region: Region;
  projectSlug: string;
  /** Signs the integration's webhooks. */
  clientSecret: string;
  /** Reads an error's latest event; without it errors are not verified. */
  apiToken?: string;
  verification?: VerificationFields;
};

export type SentryConnection = ConnectionFields & {
  /** The admin of the repository who saved it; new requests are assigned to this login. */
  setBy: { id: number; login: string };
  setAt: string;
};

/** A project chosen from an organization connected through the public integration. */
export type PublicConnection = {
  sentryInstallation: string;
  organization: string;
  region: Region;
  /** Matches the webhook's project, so that renaming the project keeps it filing. */
  projectId: string;
  projectSlug: string;
  verification?: VerificationFields;
  setBy: { id: number; login: string };
  setAt: string;
};

export type SentryConnectionSection = SentryConnection | PublicConnection;

/** Whether the section is of the public integration: only an internal one stores a client secret. */
export const isPublic = (section: SentryConnectionSection): section is PublicConnection => !('clientSecret' in section);

const SLUG = /^[a-z0-9][a-z0-9_-]{0,99}$/;
/** Printable ASCII without spaces, which is also what an HTTP header can carry. */
const SECRET = /^[\x21-\x7e]{1,512}$/;
const WORKFLOW = /^(?=.{1,100}$)[A-Za-z0-9_-][A-Za-z0-9._-]*\.ya?ml$/;
const SEGMENT = /^[A-Za-z0-9._@-]+$/;

const isSegment = (value: string) => SEGMENT.test(value) && value !== '.' && value !== '..';
const isDirectory = (value: string) => value.length <= 200 && value.split('/').every(isSegment);

export const isSlug = (value: unknown): value is string => typeof value === 'string' && SLUG.test(value);

export type Parsed = { ok: true; value: ConnectionFields } | { ok: false; problem: string };

/** Reads the connection form. A problem names the field, never what was entered in it. */
export function parseConnection(form: URLSearchParams): Parsed {
  const field = (name: string) => form.get(name)?.trim() ?? '';
  const bad = (problem: string): Parsed => ({ ok: false, problem });

  const organization = field('organization');
  if (!SLUG.test(organization)) return bad('The organization must be a Sentry slug.');
  const region = REGIONS.find((known) => known === field('region'));
  if (!region) return bad('The region must be us or de.');
  const projectSlug = field('project');
  if (!SLUG.test(projectSlug)) return bad('The project must be a Sentry slug.');
  const clientSecret = field('clientSecret');
  if (!SECRET.test(clientSecret)) return bad('Enter the client secret, without spaces.');
  const apiToken = field('apiToken');
  if (apiToken && !SECRET.test(apiToken)) return bad('The API token must not contain spaces.');
  const value: ConnectionFields = { organization, region, projectSlug, clientSecret };
  if (apiToken) value.apiToken = apiToken;

  const verification = parseVerification(form);
  if (!verification.ok) return verification;
  if (verification.value) value.verification = verification.value;
  return { ok: true, value };
}

export type ParsedVerification = { ok: true; value?: VerificationFields } | { ok: false; problem: string };

/** Reads the optional verification fields of a form; no value when all of them are empty. */
export function parseVerification(form: URLSearchParams): ParsedVerification {
  const field = (name: string) => form.get(name)?.trim() ?? '';
  const bad = (problem: string): ParsedVerification => ({ ok: false, problem });
  const workflow = field('workflow');
  const sourceDir = field('sourceDir').replace(/\/+$/, '');
  const siteBase = field('siteBase').replace(/^\/+|\/+$/g, '');
  if (!workflow && !sourceDir && !siteBase) return { ok: true };
  if (!workflow || !sourceDir) return bad('Verification needs both the deploy workflow and the source directory.');
  if (!WORKFLOW.test(workflow)) return bad('The deploy workflow must be a .yml or .yaml file name.');
  if (!isDirectory(sourceDir)) return bad('The source directory must be a relative path inside the repository.');
  if (siteBase && !isSegment(siteBase)) return bad('The site base must be one path segment.');
  return { ok: true, value: { workflow, sourceDir, ...(siteBase ? { siteBase } : {}) } };
}
