import { type RepositorySettings } from '../../settings/index.ts';
import { type ProposalSection as Saved } from '../../settings/store.ts';
import { Button } from '../components/button.tsx';
import { PostForm } from '../post-form.tsx';
import { type Status } from '../section-status.ts';
import { TITLES } from '../titles.ts';
import { Section } from './section.tsx';

/** Whether the repository files Worker Proposal versions, with the forms that turn this on and off. */
export function ProposalSection({ installation, repository: { id, sections } }: { installation: number; repository: RepositorySettings }) {
  const value = sections.proposal?.value as Saved | undefined;
  const status: Status = value ? { text: `On, set by ${value.setBy.login}`, variant: 'success' } : { text: 'Off', variant: 'outline' };
  return (
    <Section status={status}>
      <h4>{TITLES.proposal}</h4>
      {value
        ? (
            <>
              <p>On, set by {value.setBy.login} at {value.setAt}</p>
              <PostForm action="/settings/proposal/delete" hidden={{ installation, repository: id }} className="flex">
                <Button variant="destructive">Turn off</Button>
              </PostForm>
            </>
          )
        : <p>Off</p>}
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
    </Section>
  );
}
