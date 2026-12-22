import { type RepositorySettings } from '../../settings/index.ts';
import { type Status } from '../section-status.ts';
import { Disclosure } from './disclosure.tsx';
import { OwnerToggle } from './owner-toggle.tsx';

type Props = { installation: number; repository: RepositorySettings; status: Status };

/** Whether the repository gets Language security updates requests, with the forms that turn this on and off. */
export function LanguageSection({ installation, repository: { id, functions }, status }: Props) {
  return (
    <Disclosure status={status}>
      <OwnerToggle
        value={functions.language}
        save="/settings/alerts"
        remove="/settings/alerts/delete"
        hidden={{ function: 'language', installation, repository: id }}
      />
      <p className="text-sm text-muted-foreground">
        While on, Plus files a
        {' '}
        <code>Language security updates</code>
        {' '}
        request when an official security release of Node.js, PHP, .NET, Go, Python or Java fixes a version the repository declares. The request is assigned to the function's owner, and an admin who turns it on or takes it over becomes the owner.
      </p>
      <p className="text-sm text-muted-foreground">
        Versions declared in workflow files, and version lines that have ended, go in a separate
        {' '}
        <code>Language security updates: owner action</code>
        {' '}
        request for the owner to act on. Everyone who can read the repository's Issues can see these requests.
      </p>
    </Disclosure>
  );
}
