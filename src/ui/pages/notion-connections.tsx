import { Button, buttonVariants } from '../components/button.tsx';
import { Card } from '../components/card.tsx';
import { PostForm } from '../post-form.tsx';
import { type Connections } from '../sections/notion.tsx';

type Props = { installation: { id: number; login: string }; connections: Connections };

/** The installation's Notion connections; only their owner gets a button to revoke one. */
export function NotionConnections({ installation, connections: { all, own } }: Props) {
  return (
    <Card>
      <h2>{`Notion connections for ${installation.login}`}</h2>
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        {all.length
          ? (
              <ul className="min-w-0 flex-1 gap-0 divide-y divide-border-subtle">
                {all.map((auth) => (
                  <li key={`${auth.workspaceId}:${auth.botId}`} className="flex min-h-12 min-w-0 flex-wrap items-center justify-between gap-2 py-2">
                    <span className="min-w-0 text-sm">
                      <span className="font-medium">{auth.workspaceName}</span>
                      <span className="text-muted-foreground">{`, connected by ${auth.authorizedBy.login}`}</span>
                    </span>
                    {own.includes(auth) && (
                      <PostForm
                        action="/settings/notion/revoke"
                        hidden={{ installation: installation.id, workspace: auth.workspaceId, bot: auth.botId }}
                        className="flex"
                      >
                        <Button variant="destructive">Revoke</Button>
                      </PostForm>
                    )}
                  </li>
                ))}
              </ul>
            )
          : <p className="text-sm text-muted-foreground">No Notion connection yet.</p>}
        <p className="flex shrink-0 sm:py-2">
          <a href={`/notion/connect?installation=${installation.id}`} className={buttonVariants()}>Connect Notion</a>
        </p>
      </div>
    </Card>
  );
}
