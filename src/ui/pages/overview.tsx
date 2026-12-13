import { type RepositorySettings } from '../../settings/index.ts';
import { Badge } from '../components/badge.tsx';
import { Card } from '../components/card.tsx';
import { functionStatuses } from '../section-status.ts';
import { SHORT_TITLES } from '../titles.ts';

/** What is set for every repository at a glance, each row linking to the repository's forms. */
export function Overview({ repositories }: { repositories: RepositorySettings[] }) {
  return (
    <Card className="gap-2">
      <h2>Overview</h2>
      <ul className="gap-0 divide-y divide-border-subtle">
        {repositories.map((repository) => (
          <li key={repository.id} className="grid min-w-0 grid-cols-3 gap-3 py-3 sm:grid-cols-5 lg:grid-cols-[minmax(0,2fr)_repeat(5,minmax(0,1fr))]">
            <a href={`#repository-${repository.id}`} className="col-span-full min-w-0 self-center text-sm font-medium lg:col-span-1">{repository.fullName}</a>
            {functionStatuses(repository).map((status) => (
              <div key={status.name} className="grid min-w-0 grid-cols-1 content-start gap-1">
                <span className="text-xs text-muted-foreground">{SHORT_TITLES[status.name]}</span>
                <Badge variant={status.variant}>{status.text}</Badge>
              </div>
            ))}
          </li>
        ))}
      </ul>
    </Card>
  );
}
