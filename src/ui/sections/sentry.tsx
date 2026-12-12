import { type ReactNode } from 'react';
import { REGIONS, type SentryConnection } from '../../sentry/connection.ts';
import { type RepositorySettings } from '../../settings/index.ts';
import { Button } from '../components/button.tsx';
import { Input } from '../components/input.tsx';
import { Label } from '../components/label.tsx';
import { NativeSelect } from '../components/native-select.tsx';
import { Separator } from '../components/separator.tsx';
import { PostForm } from '../post-form.tsx';
import { FROM_VARIABLES, NOT_SET, setBy } from '../section-status.ts';
import { TITLES } from '../titles.ts';
import { Section } from './section.tsx';

type Target = { installation: number; repository: number };

/** A saved connection without its secrets, which are only named as set or not. */
function ConnectionDetails({ connection, installation, repository }: Target & { connection: SentryConnection }): ReactNode {
  const { organization, region, projectSlug, apiToken, verification } = connection;
  const checked = verification
    ? `workflow ${verification.workflow}, source directory ${verification.sourceDir}, site base ${verification.siteBase ?? 'none'}`
    : 'not set';
  return (
    <>
      <ul>
        <li>Organization: {organization}</li>
        <li>Region: {region}</li>
        <li>Project: {projectSlug}</li>
        <li>Client secret: set</li>
        <li>API token: {apiToken ? 'set' : 'not set'}</li>
        <li>Verification: {checked}</li>
        <li>Set by {connection.setBy.login} at {connection.setAt}</li>
      </ul>
      <PostForm action="/settings/sentry/delete" hidden={{ installation, repository }} className="flex">
        <Button variant="destructive">Disconnect Sentry</Button>
      </PostForm>
    </>
  );
}

/** The form is always blank: what is saved replaces the whole connection. */
function ConnectionForm({ installation, repository }: Target): ReactNode {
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
      <fieldset className="grid min-w-0 grid-cols-1 gap-3 rounded-md border border-border-subtle p-3 sm:grid-cols-3">
        <legend className="px-1 text-sm font-medium">Verification (optional):</legend>
        <Label>
          Deploy workflow file
          <Input name="workflow" placeholder="deploy.yml" />
        </Label>
        <Label>
          Source directory
          <Input name="sourceDir" placeholder="src" />
        </Label>
        <Label>
          Site base
          <Input name="siteBase" />
        </Label>
      </fieldset>
      <Button>Connect Sentry</Button>
    </PostForm>
  );
}

type Props = { installation: number; repository: number; origin: string; section: RepositorySettings['sections']['sentry'] };

/** A repository's Sentry connection, with the webhook URL to enter in Sentry and the form that saves it. */
export function SentrySection({ installation, repository, origin, section }: Props) {
  const stored = section?.source === 'stored' ? section.value as SentryConnection : undefined;
  const status = stored ? setBy(stored.setBy.login) : section ? FROM_VARIABLES : NOT_SET;
  return (
    <Section status={status}>
      <h4>{TITLES.sentry}</h4>
      {!section && <p>Not set.</p>}
      {stored && <ConnectionDetails connection={stored} installation={installation} repository={repository} />}
      {section && !stored && (
        <p>
          <code>{JSON.stringify(section.value)}</code>
          {' '}
          (from Worker variables)
        </p>
      )}
      <p>
        Webhook URL to enter in Sentry:
        {' '}
        <code>{`${origin}/sentry?installation=${installation}&repository=${repository}`}</code>
      </p>
      <Separator />
      <ConnectionForm installation={installation} repository={repository} />
    </Section>
  );
}
