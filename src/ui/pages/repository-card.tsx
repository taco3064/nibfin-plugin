import { type RepositorySettings } from '../../settings/index.ts';
import { type Installation } from '../../settings/reach.ts';
import { Card } from '../components/card.tsx';
import { functionStatuses, type Status } from '../section-status.ts';
import { AlertsSection } from '../sections/alerts.tsx';
import { FilingSection } from '../sections/filing.tsx';
import { LanguageSection } from '../sections/language.tsx';
import { LanguageUpgradeSection } from '../sections/language-upgrade.tsx';
import { MappingRow } from '../sections/mapping-row.tsx';
import { type Connections, NotionSection } from '../sections/notion.tsx';
import { ProposalSection } from '../sections/proposal.tsx';
import { RetestSection } from '../sections/retest.tsx';
import { type SentryConnections, SentrySection } from '../sections/sentry.tsx';
import { UpdatesSection } from '../sections/updates.tsx';
import { TITLES } from '../titles.ts';

type Props = {
  repository: RepositorySettings;
  installation: Installation;
  origin: string;
  connections: Connections;
  sentry?: SentryConnections;
};

/** An administered repository, with a disclosure for each function. */
export function RepositoryCard({ repository, installation: owner, origin, connections, sentry: sentryConnections }: Props) {
  const installation = owner.id;
  const { id, fullName, sections, mappings } = repository;
  const others = mappings.filter((mapping) => mapping.function !== 'retest');
  // One status for each function, in the order of the functions.
  const [retest, filing, notion, proposal, sentry, codeql, dependabot, language, upgrade, updates] = functionStatuses(repository) as [
    Status,
    Status,
    Status,
    Status,
    Status,
    Status,
    Status,
    Status,
    Status,
    Status,
  ];
  return (
    <Card id={`repository-${id}`} className="gap-2">
      <h2>{fullName}</h2>
      <div className="min-w-0">
        <RetestSection installation={installation} repository={repository} status={retest} />
        <FilingSection installation={installation} repository={repository} status={filing} />
        <NotionSection installation={installation} repository={repository} connections={connections} status={notion} />
        <ProposalSection installation={installation} repository={repository} status={proposal} />
        <SentrySection
          installation={installation}
          repository={id}
          origin={origin}
          section={sections.sentry}
          status={sentry}
          connections={sentryConnections}
        />
        <AlertsSection name="codeql" installation={owner} repository={repository} status={codeql} />
        <AlertsSection name="dependabot" installation={owner} repository={repository} status={dependabot} />
        <LanguageSection installation={installation} repository={repository} status={language} />
        <LanguageUpgradeSection installation={installation} repository={repository} status={upgrade} />
        <UpdatesSection installation={installation} repository={repository} status={updates} />
      </div>
      {others.length > 0 && (
        <div className="grid min-w-0 grid-cols-1 gap-3 border-t border-border-subtle pt-4">
          <h3>Mappings</h3>
          <ul className="gap-4">
            {others.map((mapping) => (
              <li key={mapping.function}>
                <MappingRow label={TITLES[mapping.function]} mapping={mapping} />
              </li>
            ))}
          </ul>
        </div>
      )}
    </Card>
  );
}
