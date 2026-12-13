import { Card } from '../components/card.tsx';
import { Layout } from '../layout.tsx';

export function MessagePage({ text }: { text: string }) {
  return (
    <Layout>
      <Card className="mx-auto mt-4 w-full max-w-md">
        <p>{text}</p>
        <p className="text-sm">
          <a href="/settings">Back to settings</a>
        </p>
      </Card>
    </Layout>
  );
}
