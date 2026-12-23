import { type RepositorySettings } from '../../settings/index.ts';
import { upgradeMode } from '../../upgrades/mode.ts';
import { Button } from '../components/button.tsx';
import { PostForm } from '../post-form.tsx';
import { type Status } from '../section-status.ts';
import { formatTime } from '../time.ts';
import { Disclosure } from './disclosure.tsx';
import { UpgradeRulesField } from './upgrade-rules-field.tsx';

type Props = { installation: number; repository: RepositorySettings; status: Status };

function description({ state, owner, choice, paused }: RepositorySettings['functions']['language-upgrade'], automatic: boolean): string {
  if (paused) return `Paused: ${owner?.login} was not an admin of this repository at the last event. Another admin can take over.`;
  if (state === 'off') return `Turned off by ${choice?.setBy.login} on ${formatTime(choice?.setAt)}.`;
  if (state === 'confirm') {
    return 'Plus has no record of who added this repository, so this function waits. Choose notify or automatic upgrades once to confirm; you become its owner.';
  }
  const set = choice ? ` Set on ${formatTime(choice.setAt)}.` : '';
  return `${automatic ? 'Upgrade automatically' : 'Notify'}. Owner: ${owner?.login}.${set}`;
}

/** The choice for Language version upgrades (notify, upgrade automatically or off), with the forms that change it. */
export function LanguageUpgradeSection({ installation, repository: { id, functions, sections }, status }: Props) {
  const value = functions['language-upgrade'];
  const mode = upgradeMode(value);
  const hidden = { installation, repository: id };
  const workflow = (sections.filing as { workflow?: unknown } | undefined)?.workflow;
  const current = (wanted: 'auto' | 'notify') => mode === wanted && value.state === 'on';
  return (
    <Disclosure status={status}>
      <p className="text-sm text-muted-foreground">{description(value, mode === 'auto')}</p>
      <p className="text-sm text-muted-foreground">
        Plus files a
        {' '}
        <code>Language version upgrade: &lt;language&gt; &lt;line&gt;</code>
        {' '}
        request when the repository declares an older Node.js, PHP, .NET, Go, Python or Java line than the newest long-term support line (the newest stable line for PHP, Go and Python). The request is assigned to the function's owner, and an admin who makes a choice or takes it over becomes the owner. Each target is raised once. Everyone who can read the repository's Issues can see these requests. Changing the choice does not touch requests that are already open and does not raise a target again.
      </p>
      <div className="grid gap-2 text-sm">
        <p className="font-medium">Notify</p>
        <p className="text-muted-foreground">
          The default. The request has the
          {' '}
          <code>pending</code>
          {' '}
          label, so it waits for a person: removing it starts the upgrade and closing the request declines it.
        </p>
        <PostForm action="/settings/alerts" hidden={{ function: 'language-upgrade', ...hidden }} className="flex">
          <Button>{current('notify') || value.paused ? 'Take over' : 'Notify'}</Button>
        </PostForm>
      </div>
      <div className="grid gap-2 text-sm">
        <p className="font-medium">Upgrade automatically</p>
        <p className="text-muted-foreground">
          Plus files the request without
          {' '}
          <code>pending</code>
          , so its planning starts at once, but only when all of these hold at that moment. Otherwise the request waits with
          {' '}
          <code>pending</code>
          {' '}
          and says why.
        </p>
        <ul className="list-disc pl-5">
          <li>The repository has an automated-test gate.</li>
          <li>
            No older version is declared in
            {' '}
            <code>.github/workflows/</code>
            {' '}
            or
            {' '}
            <code>.nibfin/</code>
            .
          </li>
          <li>The repository declares only one line of that language.</li>
          <li>For Java, a vendor can be seen and none is Oracle.</li>
        </ul>
        <p className="text-muted-foreground">
          The test gate is either one of these:
        </p>
        <ul className="list-disc pl-5">
          <li>
            A verification line with a
            {' '}
            <code>test</code>
            {' '}
            stage, in merged-verification mode. Checked when you choose this:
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
        <p className="text-muted-foreground">
          Add these upgrade rules to your project's Proposal before choosing automatic upgrades. You can add them with Nibfin MCP. Plus never reads or changes your Proposal.
        </p>
        <UpgradeRulesField />
        <PostForm action="/settings/upgrades/auto" hidden={hidden} className="grid grid-cols-1 gap-3">
          <label className="flex items-center gap-2 text-sm font-medium">
            <input type="checkbox" name="added" value="yes" required className="size-4" />
            I have added these rules to the Proposal
          </label>
          <Button className="w-fit">{current('auto') ? 'Take over' : 'Upgrade automatically'}</Button>
        </PostForm>
      </div>
      {value.state !== 'off' && (
        <PostForm action="/settings/alerts/delete" hidden={{ function: 'language-upgrade', ...hidden }} className="flex">
          <Button variant="destructive">Turn off</Button>
        </PostForm>
      )}
    </Disclosure>
  );
}
