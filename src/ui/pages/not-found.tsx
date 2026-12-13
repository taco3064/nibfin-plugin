import { Card } from '../components/card.tsx';
import { CutShort } from '../cut-short.tsx';
import { Layout } from '../layout.tsx';

/** No installation of that id among those the user reaches. */
export function NotFoundPage({ truncated }: { truncated: boolean }) {
  return (
    <Layout>
      <Card className="mx-auto mt-4 w-full max-w-md">
        <p>No such installation.</p>
        {truncated && <CutShort />}
        <p className="text-sm">
          <a href="/settings">Back to settings</a>
        </p>
      </Card>
    </Layout>
  );
}
