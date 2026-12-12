import { Card } from '../components/card.tsx';
import { CutShort } from '../cut-short.tsx';
import { Layout } from '../layout.tsx';

/** No installation of that id among those the user reaches. */
export function NotFoundPage({ truncated }: { truncated: boolean }) {
  return (
    <Layout>
      <Card>
        <p>No such installation.</p>
        {truncated && <CutShort />}
      </Card>
    </Layout>
  );
}
