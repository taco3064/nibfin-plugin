import { type RepositorySettings } from '../../settings/index.ts';
import { type ProposalSection as Saved } from '../../settings/store.ts';
import { Button } from '../components/button.tsx';
import { Separator } from '../components/separator.tsx';
import { PostForm } from '../post-form.tsx';
import { type Status } from '../section-status.ts';
import { SetBy } from '../set-by.tsx';
import { Disclosure } from './disclosure.tsx';

type Props = { installation: number; repository: RepositorySettings; status: Status };

/** Whether the repository files Worker Proposal versions, with the forms that turn this on and off. */
export function ProposalSection({ installation, repository: { id, sections }, status }: Props) {
  const value = sections.proposal as Saved | undefined;
  return (
    <Disclosure status={status}>
      {value && (
        <>
          <SetBy login={value.setBy.login} at={value.setAt} />
          <PostForm action="/settings/proposal/delete" hidden={{ installation, repository: id }} className="flex">
            <Button variant="destructive">Turn off</Button>
          </PostForm>
          <Separator />
        </>
      )}
      <PostForm action="/settings/proposal" hidden={{ installation, repository: id }} className="flex">
        <Button>Turn on</Button>
      </PostForm>
      <p className="text-sm text-muted-foreground">
        While on, the repository files the Worker's
        {' '}
        <code>nibfin-proposal-updated</code>
        {' '}
        events in its "Spec updated" request, and a new request is assigned to the admin who turned this on. Turning it on again replaces that admin.
      </p>
    </Disclosure>
  );
}
