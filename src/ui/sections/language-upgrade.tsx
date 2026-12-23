import { type RepositorySettings } from '../../settings/index.ts';
import { type Status } from '../section-status.ts';
import { Disclosure } from './disclosure.tsx';
import { OwnerToggle } from './owner-toggle.tsx';

type Props = { installation: number; repository: RepositorySettings; status: Status };

/** Whether the repository gets Language version upgrade requests, with the forms that turn this on and off. */
export function LanguageUpgradeSection({ installation, repository: { id, functions }, status }: Props) {
  return (
    <Disclosure status={status}>
      <OwnerToggle
        value={functions['language-upgrade']}
        save="/settings/alerts"
        remove="/settings/alerts/delete"
        hidden={{ function: 'language-upgrade', installation, repository: id }}
      />
      <p className="text-sm text-muted-foreground">
        While on, Plus files a
        {' '}
        <code>Language version upgrade: &lt;language&gt; &lt;line&gt;</code>
        {' '}
        request with the
        {' '}
        <code>pending</code>
        {' '}
        label when the repository declares an older Node.js, PHP, .NET, Go, Python or Java line than the newest long-term support line (the newest stable line for PHP, Go and Python). The request is assigned to the function's owner, and an admin who turns it on or takes it over becomes the owner.
      </p>
      <p className="text-sm text-muted-foreground">
        Removing
        {' '}
        <code>pending</code>
        {' '}
        starts the upgrade and closing the request declines it. Each target is raised once. Everyone who can read the repository's Issues can see these requests.
      </p>
    </Disclosure>
  );
}
