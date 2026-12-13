import { ChevronRight, LogOut } from 'lucide-react';
import { Button } from '../components/button.tsx';
import { Card } from '../components/card.tsx';
import { CutShort } from '../cut-short.tsx';
import { Layout } from '../layout.tsx';
import { PostForm } from '../post-form.tsx';

type Props = { login: string; installations: { id: number; login: string }[]; truncated: boolean };

export function InstallationsPage({ login, installations, truncated }: Props) {
  return (
    <Layout>
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="grid min-w-0 grid-cols-1 gap-1">
          <h1>Installations</h1>
          <p className="text-sm text-muted-foreground">{`Signed in as ${login}`}</p>
        </div>
        <PostForm action="/logout" className="flex">
          <Button variant="outline">
            <LogOut aria-hidden="true" />
            Sign out
          </Button>
        </PostForm>
      </div>
      <Card className="py-2 sm:py-2">
        <ul className="gap-0 divide-y divide-border-subtle">
          {installations.map((item) => (
            <li key={item.id}>
              <a href={`/settings?installation=${item.id}`} className="flex min-h-12 items-center justify-between gap-3 py-2">
                <span className="min-w-0">{item.login}</span>
                <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
              </a>
            </li>
          ))}
        </ul>
      </Card>
      {truncated && <CutShort />}
    </Layout>
  );
}
