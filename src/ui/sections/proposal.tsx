import { type RepositorySettings } from '../../settings/index.ts';
import { type Status } from '../section-status.ts';
import { Disclosure } from './disclosure.tsx';
import { OwnerToggle } from './owner-toggle.tsx';

type Props = { installation: number; repository: RepositorySettings; status: Status };

/** Whether the repository files Worker Proposal versions, with the forms that turn this on and off. */
export function ProposalSection({ installation, repository: { id, functions }, status }: Props) {
  return (
    <Disclosure status={status}>
      <OwnerToggle
        value={functions.proposal}
        save="/settings/proposal"
        remove="/settings/proposal/delete"
        hidden={{ installation, repository: id }}
      />
      <p className="text-sm text-muted-foreground">
        While on, the repository files the Worker's
        {' '}
        <code>nibfin-proposal-updated</code>
        {' '}
        events in its "Spec updated" request, and a new request is assigned to the function's owner. An admin who turns it on or takes it over becomes the owner.
      </p>
    </Disclosure>
  );
}
