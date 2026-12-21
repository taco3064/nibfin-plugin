import { type ReactNode } from 'react';
import { isPublic, REGIONS, type SentryConnectionSection } from '../../sentry/connection.ts';
import { type RepositorySettings } from '../../settings/index.ts';
import { type SentryAuthSummary } from '../../settings/sentry-auth.ts';
import { Button, buttonVariants } from '../components/button.tsx';
import { Input } from '../components/input.tsx';
import { Label } from '../components/label.tsx';
import { NativeSelect } from '../components/native-select.tsx';
import { Separator } from '../components/separator.tsx';
import { PostForm } from '../post-form.tsx';
import { type Status } from '../section-status.ts';
import { SetBy } from '../set-by.tsx';
import { Disclosure } from './disclosure.tsx';
import { VerificationFieldset } from './sentry-verification.tsx';

/** The Sentry organizations connected to an installation, and those of them the signed-in user connected. */
export type SentryConnections = { all: SentryAuthSummary[]; own: SentryAuthSummary[] };

type Target = { installation: number; repository: number };

/** A saved connection without its secrets, which are only named as set or not. */
function ConnectionDetails({ connection, installation, repository }: Target & { connection: SentryConnectionSection }): ReactNode {
  const { organization, region, projectSlug, verification } = connection;
  const checked = verification
    ? `workflow ${verification.workflow}, source directory ${verification.sourceDir}, site base ${verification.siteBase ?? 'none'}`
    : 'not set';
  return (
    <>
      <ul className="text-sm">
        <li>Organization: {organization}</li>
        <li>Region: {region}</li>
        <li>Project: {projectSlug}</li>
        {!isPublic(connection) && (
          <>
            <li>Client secret: set</li>
            <li>API token: {connection.apiToken ? 'set' : 'not set'}</li>
          </>
        )}
        <li>Verification: {checked}</li>
      </ul>
      <SetBy login={connection.setBy.login} at={connection.setAt} />
      <PostForm action="/settings/sentry/delete" hidden={{ installation, repository }} className="flex">
        <Button variant="destructive">Disconnect Sentry</Button>
      </PostForm>
    </>
  );
}

/** The form is always blank: what is saved replaces the whole connection. */
function ConnectionForm({ installation, repository, submit }: Target & { submit: string }): ReactNode {
  return (
    <PostForm action="/settings/sentry" hidden={{ installation, repository }} className="grid grid-cols-1 gap-3">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Label>
          Organization slug
          <Input name="organization" required />
        </Label>
        <Label>
          Region
          {' '}
          <NativeSelect name="region">
            {REGIONS.map((region) => <option key={region} value={region}>{region}</option>)}
          </NativeSelect>
        </Label>
        <Label>
          Project slug
          <Input name="project" required />
        </Label>
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Label>
          Client secret
          <Input type="password" name="clientSecret" autoComplete="off" required />
        </Label>
        <Label>
          API token (optional)
          <Input type="password" name="apiToken" autoComplete="off" />
        </Label>
      </div>
      <VerificationFieldset />
      <Button>{submit}</Button>
    </PostForm>
  );
}

/** The webhook URL to enter in Sentry and the form of an internal integration. */
function InternalIntegration({ installation, repository, origin, submit }: Target & { origin: string; submit: string }): ReactNode {
  return (
    <>
      <p className="text-sm break-all">
        Webhook URL to enter in Sentry:
        {' '}
        <code>{`${origin}/sentry?installation=${installation}&repository=${repository}`}</code>
      </p>
      <Separator />
      <ConnectionForm installation={installation} repository={repository} submit={submit} />
    </>
  );
}

/** Connecting through the public integration, with the project choice of the user's own connections. */
function PublicIntegration({ installation, repository, own }: Target & { own: SentryAuthSummary[] }): ReactNode {
  return (
    <div className="flex flex-wrap gap-3">
      <a href={`/sentry/connect?installation=${installation}&repository=${repository}`} className={buttonVariants()}>Connect Sentry</a>
      {own.map(({ sentryInstallation, organization }) => (
        <a
          key={sentryInstallation}
          href={`/settings/sentry/project?installation=${installation}&repository=${repository}&connection=${sentryInstallation}`}
          className={buttonVariants({ variant: 'outline' })}
        >
          {`Choose a project in ${organization}`}
        </a>
      ))}
    </div>
  );
}

type Props = {
  installation: number;
  repository: number;
  origin: string;
  section: RepositorySettings['sections']['sentry'];
  status: Status;
  /** Absent while the public integration is not configured. */
  connections?: SentryConnections;
};

/**
 * A repository's Sentry connection and the ways to make one. With the public integration configured,
 * the internal integration's form is collapsed.
 */
export function SentrySection({ installation, repository, origin, section, status, connections }: Props) {
  const stored = section as SentryConnectionSection | undefined;
  const target = { installation, repository };
  return (
    <Disclosure status={status}>
      {stored && <ConnectionDetails connection={stored} {...target} />}
      {connections
        ? (
            <>
              <PublicIntegration {...target} own={connections.own} />
              <details className="min-w-0">
                <summary className="flex min-h-10 cursor-pointer items-center text-sm font-medium">Use an internal integration instead</summary>
                <div className="grid min-w-0 grid-cols-1 gap-4 pt-2">
                  <InternalIntegration {...target} origin={origin} submit="Save internal integration" />
                </div>
              </details>
            </>
          )
        : <InternalIntegration {...target} origin={origin} submit="Connect Sentry" />}
    </Disclosure>
  );
}
