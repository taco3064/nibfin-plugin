import { LogIn } from 'lucide-react';
import { buttonVariants } from '../components/button.tsx';
import { Card } from '../components/card.tsx';
import { Layout } from '../layout.tsx';

export function SignInPage() {
  return (
    <Layout>
      <Card className="mx-auto mt-4 w-full max-w-md">
        <h1>Sign in to Nibfin Plus</h1>
        <p className="text-muted-foreground">
          Plus sends verification notices, files run failures, syncs specs and files Sentry errors for the repositories it is installed on. Signing in with GitHub shows the installations you can administer.
        </p>
        <p className="flex">
          <a href="/login" className={buttonVariants()}>
            <LogIn aria-hidden="true" />
            Sign in with GitHub
          </a>
        </p>
      </Card>
    </Layout>
  );
}
