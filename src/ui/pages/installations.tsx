import { LogOut } from 'lucide-react';
import { Button } from '../components/button.tsx';
import { Card } from '../components/card.tsx';
import { CutShort } from '../cut-short.tsx';
import { Layout } from '../layout.tsx';
import { PostForm } from '../post-form.tsx';

type Props = { login: string; installations: { id: number; login: string }[]; truncated: boolean };

export function InstallationsPage({ login, installations, truncated }: Props) {
  return (
    <Layout>
      <h1>Installations</h1>
      <p>Signed in as {login}.</p>
      <PostForm action="/logout" className="flex">
        <Button variant="secondary">
          <LogOut aria-hidden="true" />
          Sign out
        </Button>
      </PostForm>
      <Card>
        <ul>
          {installations.map((item) => (
            <li key={item.id}>
              <a href={`/settings?installation=${item.id}`}>{item.login}</a>
            </li>
          ))}
        </ul>
      </Card>
      {truncated && <CutShort />}
    </Layout>
  );
}
