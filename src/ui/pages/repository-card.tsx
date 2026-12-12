import { type RepositorySettings } from '../../settings/index.ts';
import { Card } from '../components/card.tsx';
import { FilingSection } from '../sections/filing.tsx';
import { MappingRow } from '../sections/mapping-row.tsx';
import { type Connections, NotionSection } from '../sections/notion.tsx';
import { ProposalSection } from '../sections/proposal.tsx';
import { RetestSection } from '../sections/retest.tsx';
import { Section } from '../sections/section.tsx';
import { SentrySection } from '../sections/sentry.tsx';

type Props = { repository: RepositorySettings; installation: number; origin: string; connections: Connections };

/** An administered repository, with a sub-card for each function. */
export function RepositoryCard({ repository, installation, origin, connections }: Props) {
  const { id, fullName, sections, mappings } = repository;
  const others = mappings.filter((mapping) => mapping.function !== 'retest');
  return (
    <Card className="[&>section]:grid [&>section]:min-w-0 [&>section]:grid-cols-1 [&>section]:gap-4">
      <section>
        <h3>{fullName}</h3>
        <RetestSection installation={installation} repository={repository} />
        <FilingSection installation={installation} repository={repository} />
        <NotionSection installation={installation} repository={repository} connections={connections} />
        <ProposalSection installation={installation} repository={repository} />
        <SentrySection installation={installation} repository={id} origin={origin} section={sections.sentry} />
        {others.length > 0 && (
          <Section>
            <h4>Mappings</h4>
            <ul>
              {others.map((mapping) => <MappingRow key={mapping.function} mapping={mapping} />)}
            </ul>
          </Section>
        )}
      </section>
    </Card>
  );
}
