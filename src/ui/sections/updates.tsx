import { type RepositorySettings } from '../../settings/index.ts';
import { Button } from '../components/button.tsx';
import { Label } from '../components/label.tsx';
import { PostForm } from '../post-form.tsx';
import { type Status } from '../section-status.ts';
import { SetBy } from '../set-by.tsx';
import { formatTime } from '../time.ts';
import { UPGRADE_RULES } from '../upgrade-rules.ts';
import { Disclosure } from './disclosure.tsx';

type Props = { installation: number; repository: RepositorySettings; status: Status };

const MISSING = {
  'verify-test': 'a verification line with a test stage',
  'filing': 'a workflow saved under Run filing',
} as const;

function State({ updates }: { updates: RepositorySettings['updates'] }) {
  const { state, choice, owner, paused, gateLost } = updates;
  if (state === 'off') return <p className="text-sm text-muted-foreground">Off. Turn it on below.</p>;
  if (paused) {
    return (
      <p className="text-sm text-muted-foreground">
        {`Paused: ${owner?.login}, who turned this on, was not an admin of this repository at the last check. Another admin can take over.`}
      </p>
    );
  }
  return (
    <>
      <SetBy login={choice?.setBy.login} at={choice?.setAt} />
      {gateLost && (
        <p className="text-sm text-muted-foreground">
          {`Stopped: the test gate was lost on ${formatTime(gateLost.at)}. No request is filed until the repository has one again: ${gateLost.missing.map((name) => MISSING[name]).join(', or ')}. An admin can take over to check it again.`}
        </p>
      )}
    </>
  );
}

/** The opt-in Dependency updates function: its gate, the rule text to add to the Proposal, and the forms. */
export function UpdatesSection({ installation, repository: { id, sections, updates }, status }: Props) {
  const workflow = (sections.filing as { workflow?: unknown } | undefined)?.workflow;
  const hidden = { installation, repository: id };
  const on = updates.state === 'on';
  return (
    <Disclosure status={status}>
      <State updates={updates} />
      <div className="grid gap-2 text-sm">
        <p className="text-muted-foreground">
          Dependency updates only works with automated tests that gate the default branch. Either one of these is enough:
        </p>
        <ul className="list-disc pl-5">
          <li>
            A verification line with a
            {' '}
            <code>test</code>
            {' '}
            stage, in merged-verification mode. Checked when you turn this on:
            {' '}
            <code>.nibfin/settings.json</code>
            {' '}
            on the default branch needs
            {' '}
            <code>verify</code>
            {' '}
            with a
            {' '}
            <code>test</code>
            {' '}
            stage, without
            {' '}
            <code>waitForCi: true</code>
            .
          </li>
          <li>{typeof workflow === 'string' && workflow !== '' ? `A workflow saved under Run filing. Saved: ${workflow}` : 'A workflow saved under Run filing. Not saved'}</li>
        </ul>
      </div>
      <p className="text-sm text-muted-foreground">
        Add these upgrade rules to your project's Proposal before turning this on. You can add them with Nibfin MCP. Plus never reads or changes your Proposal.
      </p>
      <Label>
        Upgrade rules: select all and copy
        <textarea
          readOnly
          rows={18}
          defaultValue={UPGRADE_RULES}
          className="min-w-0 rounded-md border border-border bg-background px-3 py-2 text-sm font-normal"
        />
      </Label>
      <p className="text-sm text-muted-foreground">
        Use Sonnet or a stronger model for the Scope stage, which plans the upgrade Issues.
      </p>
      <PostForm action="/settings/updates" hidden={hidden} className="grid grid-cols-1 gap-3">
        <label className="flex items-center gap-2 text-sm font-medium">
          <input type="checkbox" name="added" value="yes" required className="size-4" />
          I have added these rules to the Proposal
        </label>
        <Button className="w-fit">{on ? 'Take over' : 'Turn on'}</Button>
      </PostForm>
      {on && (
        <PostForm action="/settings/updates/delete" hidden={hidden} className="flex">
          <Button variant="destructive">Turn off</Button>
        </PostForm>
      )}
    </Disclosure>
  );
}
