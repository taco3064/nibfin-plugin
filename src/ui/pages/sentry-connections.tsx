import { Button } from '../components/button.tsx';
import { Card } from '../components/card.tsx';
import { PostForm } from '../post-form.tsx';
import { type SentryConnections as Connections } from '../sections/sentry.tsx';

type Props = { installation: { id: number; login: string }; connections: Connections };

/** The installation's connected Sentry organizations; only who connected one gets a button to remove it. */
export function SentryConnections({ installation, connections: { all, own } }: Props) {
  return (
    <Card>
      <h2>{`Sentry connections for ${installation.login}`}</h2>
      {all.length
        ? (
            <ul className="min-w-0 gap-0 divide-y divide-border-subtle">
              {all.map((auth) => (
                <li key={auth.sentryInstallation} className="flex min-h-12 min-w-0 flex-wrap items-center justify-between gap-2 py-2">
                  <span className="min-w-0 text-sm">
                    <span className="font-medium">{auth.organization}</span>
                    <span className="text-muted-foreground">{`, connected by ${auth.connectedBy.login}`}</span>
                  </span>
                  {own.includes(auth) && (
                    <PostForm
                      action="/settings/sentry/revoke"
                      hidden={{ installation: installation.id, connection: auth.sentryInstallation }}
                      className="flex"
                    >
                      <Button variant="destructive">Remove</Button>
                    </PostForm>
                  )}
                </li>
              ))}
            </ul>
          )
        : <p className="text-sm text-muted-foreground">No Sentry connection yet. Connect one under a repository&apos;s Error filing / Sentry.</p>}
    </Card>
  );
}
