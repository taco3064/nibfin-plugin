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

const FORMAT_README = 'https://github.com/taco3064/nibfin-plugin#filing-a-workflows-failures';

/** A repository's filing setting, as it is saved or as the Worker variables give it. */
type Filing = { workflow: string; mode?: string; format: number; setBy?: { login: string }; setAt?: string };

/** What files a repository's workflow failures, with the form that saves the setting. */
export function FilingSection({ installation, repository: { id, sections } }: { installation: number; repository: RepositorySettings }) {
  const section = sections.filing;
  const value = section?.value as Filing | undefined;
  const fromVariables = section?.source === 'variables';
  const status = !value ? NOT_SET : fromVariables ? FROM_VARIABLES : setBy(value.setBy?.login);
  return (
    <Section status={status}>
      <h4>{TITLES.filing}</h4>
      {!value && <p>Not set.</p>}
      {value && fromVariables && <p>{value.workflow}, mode {value.mode ?? 'off'}, list version {value.format} (from Worker variables)</p>}
      {value && !fromVariables && (
        <>
          <ul>
            <li>Workflow: {value.workflow}</li>
            <li>Mode: {value.mode ?? 'off'}</li>
            <li>List version: {value.format}</li>
            {'\n'}
            <li>Set by {value.setBy?.login ?? 'unknown'} at {value.setAt ?? 'unknown'}</li>
          </ul>
          <PostForm action="/settings/filing/delete" hidden={{ installation, repository: id }} className="flex">
            <Button variant="destructive">Delete filing setting</Button>
          </PostForm>
        </>
      )}
      <Separator />
      <PostForm action="/settings/filing" hidden={{ installation, repository: id }} className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Label className="sm:col-span-2">
          Workflow file
          <Input name="workflow" placeholder=".github/workflows/ci.yml" required />
        </Label>
        <Label>
          Mode
          {' '}
          <NativeSelect name="mode">
            <option value="log">log</option>
            <option value="write">write</option>
          </NativeSelect>
        </Label>
        <Label>
          List version
          {' '}
          <NativeSelect name="format">
            <option value="2">version 2</option>
            <option value="1">version 1 (deprecated, accepted for one release cycle)</option>
          </NativeSelect>
        </Label>
        <Button>Save</Button>
      </PostForm>
      <p className="text-sm text-muted-foreground">
        The workflow uploads its requests in the
        {' '}
        <a href={FORMAT_README}>public list format</a>
        . The list version decides only what is filed for a run without a usable list, since each file carries its own version. A new request is assigned to the person its entry names, else to the admin who saves this. A saved setting replaces the Worker variables for this repository.
      </p>
    </Section>
  );
}
