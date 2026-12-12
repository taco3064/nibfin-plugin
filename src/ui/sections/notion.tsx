import { type RepositorySettings } from '../../settings/index.ts';
import { type NotionAuthSummary, type NotionSection as Saved } from '../../settings/store.ts';
import { Button } from '../components/button.tsx';
import { Input } from '../components/input.tsx';
import { Label } from '../components/label.tsx';
import { NativeSelect } from '../components/native-select.tsx';
import { Separator } from '../components/separator.tsx';
import { PostForm } from '../post-form.tsx';
import { FROM_VARIABLES, NOT_SET, setBy } from '../section-status.ts';
import { TITLES } from '../titles.ts';
import { Section } from './section.tsx';

/** The Notion connections of an installation, and those of them the signed-in user made. */
export type Connections = { all: NotionAuthSummary[]; own: NotionAuthSummary[] };

type Props = { installation: number; repository: RepositorySettings; connections: Connections };

/** The page a repository is mapped to, with the form that maps one using the user's own connection. */
export function NotionSection({ installation, repository: { id, sections }, connections: { all, own } }: Props) {
  const section = sections.notion;
  const saved = section && section.source !== 'variables' ? section.value as Saved : undefined;
  const status = saved ? setBy(saved.setBy?.login) : section ? FROM_VARIABLES : NOT_SET;
  const workspace = saved && (all.find((auth) => auth.workspaceId === saved.workspaceId)?.workspaceName ?? String(saved.workspaceId));
  return (
    <Section status={status}>
      <h4>{TITLES.notion}</h4>
      {!section && <p>Not set.</p>}
      {section?.source === 'variables' && (
        <p>
          <code>{JSON.stringify(section.value)}</code>
          {' '}
          (from Worker variables)
        </p>
      )}
      {saved && (
        <>
          <p>
            Page
            {' '}
            <code>{String(saved.pageId)}</code>
            {` of ${workspace}, set by ${String(saved.setBy?.login)} (saved)`}
          </p>
          <PostForm action="/settings/notion/delete" hidden={{ installation, repository: id }} className="flex">
            <Button variant="destructive">Delete page mapping</Button>
          </PostForm>
        </>
      )}
      <Separator />
      {own.length
        ? (
            <PostForm action="/settings/notion" hidden={{ installation, repository: id }} className="grid grid-cols-1 gap-3">
              <Label>
                Your Notion connection
                {' '}
                <NativeSelect name="authorization">
                  {own.map((auth) => <option key={`${auth.workspaceId}:${auth.botId}`} value={`${auth.workspaceId}:${auth.botId}`}>{auth.workspaceName}</option>)}
                </NativeSelect>
              </Label>
              <Label>
                Page
                <Input name="page" placeholder="Page URL or id" required />
              </Label>
              <Button>Save</Button>
            </PostForm>
          )
        : <p>Connect your Notion to map a page.</p>}
    </Section>
  );
}
