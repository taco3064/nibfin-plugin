import { Input } from '../components/input.tsx';
import { Label } from '../components/label.tsx';

/** The optional fields that say how to check an error against the deployed website. */
export function VerificationFieldset() {
  return (
    <fieldset className="grid min-w-0 grid-cols-1 gap-3 rounded-md border border-border-subtle p-3 sm:grid-cols-3">
      <legend className="px-1 text-sm font-medium">Verification (optional):</legend>
      <Label>
        Deploy workflow file
        <Input name="workflow" placeholder="deploy.yml" />
      </Label>
      <Label>
        Source directory
        <Input name="sourceDir" placeholder="src" />
      </Label>
      <Label>
        Site base
        <Input name="siteBase" />
      </Label>
    </fieldset>
  );
}
