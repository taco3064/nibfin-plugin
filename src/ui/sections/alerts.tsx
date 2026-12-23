import { type ReactNode } from 'react';
import { type RepositorySettings } from '../../settings/index.ts';
import { type Installation } from '../../settings/reach.ts';
import { type AlertFunction } from '../../settings/store.ts';
import { Separator } from '../components/separator.tsx';
import { type Status } from '../section-status.ts';
import { Disclosure } from './disclosure.tsx';
import { OwnerToggle } from './owner-toggle.tsx';

type Texts = {
  /** What the repository has to have turned on. */
  prerequisite: string;
  /** The read permissions the installation has to have accepted, by permission name. */
  permissions: Record<string, string>;
  help: ReactNode;
};

const TEXTS: Record<AlertFunction, Texts> = {
  codeql: {
    prerequisite: 'CodeQL code scanning is on in the repository.',
    permissions: { security_events: 'Code scanning alerts', pull_requests: 'Pull requests' },
    help: (
      <>
        While on, CodeQL alerts on the default branch, including those already open when it is turned on or the repository is added, are filed in one
        {' '}
        <code>CodeQL alerts</code>
        {' '}
        request. A new alert is assigned to the first Assignee of the Nibfin Issue whose pull request brought in the commit, or else to the function's owner; alerts that were already open go to the function's owner. Everyone who can read the repository's Issues can see it.
      </>
    ),
  },
  dependabot: {
    prerequisite: 'Dependabot alerts are on in the repository.',
    permissions: { vulnerability_alerts: 'Dependabot alerts' },
    help: (
      <>
        While on, Dependabot alerts, including those already open when it is turned on or the repository is added, are filed in one
        {' '}
        <code>Dependency vulnerabilities</code>
        {' '}
        request, assigned to the function's owner. Everyone who can read the repository's Issues can see it. Dependabot alerts do not cover language toolchains and standard libraries, for example the Go standard library; those need the project's own version updates.
      </>
    ),
  },
};

type Props = { name: AlertFunction; installation: Installation; repository: RepositorySettings; status: Status };

/** Whether an alert function is on for the repository, what it needs, and the forms that turn it on and off. */
export function AlertsSection({ name, installation, repository: { id, fullName, functions }, status }: Props) {
  const { prerequisite, permissions, help } = TEXTS[name];
  const hidden = { function: name, installation: installation.id, repository: id };
  const names = Object.values(permissions);
  const missing = Object.entries(permissions)
    .filter(([permission]) => !['read', 'write'].includes(String(installation.permissions[permission])))
    .map(([, label]) => label);
  return (
    <Disclosure status={status}>
      <OwnerToggle value={functions[name]} save="/settings/alerts" remove="/settings/alerts/delete" hidden={hidden} />
      <Separator />
      <div className="grid min-w-0 grid-cols-1 gap-1 text-sm">
        <p className="font-medium">Before it works:</p>
        <ul className="list-disc pl-5">
          <li>
            {`${prerequisite} `}
            <a href={`https://github.com/${fullName}/settings/security_analysis`}>Open the repository's security settings</a>
          </li>
          <li>{`The Plus installation has accepted read access to ${names.join(' and ')}.`}</li>
        </ul>
      </div>
      {missing.length > 0 && (
        <p className="rounded-md border border-border-subtle p-3 text-sm">
          {`This installation has not accepted: ${missing.join(', ')}. Accept the permission update in the `}
          {installation.url ? <a href={installation.url}>installation's settings on GitHub</a> : 'installation\'s settings on GitHub'}
          . Until then this function does nothing; the others are not affected.
        </p>
      )}
      <p className="text-sm text-muted-foreground">{help}</p>
    </Disclosure>
  );
}
