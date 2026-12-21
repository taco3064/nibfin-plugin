import { Button } from '../components/button.tsx';
import { Card } from '../components/card.tsx';
import { Input } from '../components/input.tsx';
import { Label } from '../components/label.tsx';
import { Layout } from '../layout.tsx';
import { PostForm } from '../post-form.tsx';
import { VerificationFieldset } from '../sections/sentry-verification.tsx';

type Props = {
  installation: number;
  repository: number;
  fullName: string;
  /** The Sentry installation the projects are read with. */
  connection: string;
  organization: string;
  /** Suggestions only; a slug that is not among them can be typed. */
  projects: string[];
};

/** Choosing the Sentry project whose errors are filed into one repository. */
export function SentryProjectPage({ installation, repository, fullName, connection, organization, projects }: Props) {
  return (
    <Layout>
      <Card className="mx-auto w-full max-w-2xl">
        <h1>Choose a Sentry project</h1>
        <p className="text-sm break-words">
          {`New errors of the project you choose in ${organization} are filed into ${fullName}.`}
        </p>
        <PostForm action="/settings/sentry/project" hidden={{ installation, repository, connection }} className="grid grid-cols-1 gap-3">
          <Label>
            Project slug
            <Input name="project" list="sentry-projects" autoComplete="off" required />
          </Label>
          <datalist id="sentry-projects">
            {projects.map((project) => <option key={project} value={project} />)}
          </datalist>
          <VerificationFieldset />
          <Button>Save project</Button>
        </PostForm>
        <p className="text-sm">
          <a href={`/settings?installation=${installation}`}>Back to settings</a>
        </p>
      </Card>
    </Layout>
  );
}
