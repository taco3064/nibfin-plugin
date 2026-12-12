import { type RepositorySettings } from '../../settings/index.ts';
import { Button, buttonVariants } from '../components/button.tsx';
import { Card } from '../components/card.tsx';
import { CutShort } from '../cut-short.tsx';
import { Layout } from '../layout.tsx';
import { PostForm } from '../post-form.tsx';
import { type Connections } from '../sections/notion.tsx';
import { RepositoryCard } from './repository-card.tsx';

/** The installation's Notion connections; only their owner gets a button to revoke one. */
function ConnectionList({ installation, connections: { all, own } }: { installation: number; connections: Connections }) {
  return (
    <Card>
      <h3>Notion connections</h3>
      <ul>
        {all.map((auth) => (
          <li key={`${auth.workspaceId}:${auth.botId}`}>
            {auth.workspaceName}, connected by {auth.authorizedBy.login}
            {own.includes(auth) && (
              <PostForm
                action="/settings/notion/revoke"
                hidden={{ installation, workspace: auth.workspaceId, bot: auth.botId }}
                className="mt-2 flex"
              >
                <Button variant="destructive">Revoke</Button>
              </PostForm>
            )}
          </li>
        ))}
      </ul>
      <p className="flex">
        <a href={`/notion/connect?installation=${installation}`} className={buttonVariants()}>Connect Notion</a>
      </p>
    </Card>
  );
}

type Props = {
  installation: { id: number; login: string };
  truncated: boolean;
  origin: string;
  /** The repositories the user administers, with their settings. */
  repositories: RepositorySettings[];
  connections: Connections;
  /** The repositories the user does not administer, which are listed by name only. */
  others: { fullName: string }[];
};

export function InstallationPage({ installation, truncated, origin, repositories, connections, others }: Props) {
  return (
    <Layout>
      <h1>{installation.login}</h1>
      <p>
        <a href="/settings">All installations</a>
      </p>
      {truncated && <CutShort />}
      {repositories.length > 0 && <ConnectionList installation={installation.id} connections={connections} />}
      {repositories.map((repository) => (
        <RepositoryCard key={repository.id} repository={repository} installation={installation.id} origin={origin} connections={connections} />
      ))}
      {others.length > 0 && (
        <Card>
          <h3>Without admin permission</h3>
          <ul>
            {others.map((item) => <li key={item.fullName}>{item.fullName}</li>)}
          </ul>
        </Card>
      )}
    </Layout>
  );
}
