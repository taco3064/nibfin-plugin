import { type RepositorySettings } from '../../settings/index.ts';
import { type Installation } from '../../settings/reach.ts';
import { Card } from '../components/card.tsx';
import { CutShort } from '../cut-short.tsx';
import { Layout } from '../layout.tsx';
import { type Connections } from '../sections/notion.tsx';
import { type SentryConnections as Sentry } from '../sections/sentry.tsx';
import { NotionConnections } from './notion-connections.tsx';
import { Overview } from './overview.tsx';
import { RepositoryCard } from './repository-card.tsx';
import { SentryConnections } from './sentry-connections.tsx';

type Props = {
  installation: Installation;
  truncated: boolean;
  origin: string;
  /** The repositories the user administers, with their settings. */
  repositories: RepositorySettings[];
  connections: Connections;
  /** Absent while Sentry's public integration is not configured. */
  sentry?: Sentry;
  /** The repositories the user does not administer, which are listed by name only. */
  others: { fullName: string }[];
};

export function InstallationPage({ installation, truncated, origin, repositories, connections, sentry, others }: Props) {
  const count = `${repositories.length} ${repositories.length === 1 ? 'repository' : 'repositories'} you administer`;
  return (
    <Layout>
      <div className="grid grid-cols-1 gap-1">
        <h1>{installation.login}</h1>
        <p className="flex flex-wrap gap-x-4 text-sm">
          <span className="text-muted-foreground">{count}</span>
          <a href="/settings">All installations</a>
        </p>
      </div>
      {truncated && <CutShort />}
      {repositories.length > 0 && (
        <>
          <Overview repositories={repositories} />
          <NotionConnections installation={installation} connections={connections} />
          {sentry && <SentryConnections installation={installation} connections={sentry} />}
        </>
      )}
      {repositories.map((repository) => (
        <RepositoryCard
          key={repository.id}
          repository={repository}
          installation={installation}
          origin={origin}
          connections={connections}
          sentry={sentry}
        />
      ))}
      {others.length > 0 && (
        <Card>
          <h2>Without admin permission</h2>
          <ul className="text-sm">
            {others.map((item) => <li key={item.fullName}>{item.fullName}</li>)}
          </ul>
        </Card>
      )}
    </Layout>
  );
}
