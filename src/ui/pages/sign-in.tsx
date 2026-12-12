import { LogIn } from 'lucide-react';
import { buttonVariants } from '../components/button.tsx';
import { Card } from '../components/card.tsx';
import { Layout } from '../layout.tsx';

export function SignInPage() {
  return (
    <Layout>
      <Card>
        <p className="flex justify-center">
          <a href="/login" className={buttonVariants()}>
            <LogIn aria-hidden="true" />
            Sign in with GitHub
          </a>
        </p>
      </Card>
    </Layout>
  );
}
