import { Card } from '../components/card.tsx';
import { Layout } from '../layout.tsx';

export function MessagePage({ text }: { text: string }) {
  return (
    <Layout>
      <Card>
        <p>{text}</p>
        <p>
          <a href="/settings">Settings</a>
        </p>
      </Card>
    </Layout>
  );
}
