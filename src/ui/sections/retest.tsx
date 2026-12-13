import { type RepositorySettings } from '../../settings/index.ts';
import { Button } from '../components/button.tsx';
import { Input } from '../components/input.tsx';
import { Label } from '../components/label.tsx';
import { PostForm } from '../post-form.tsx';
import { Separator } from '../components/separator.tsx';
import { type Status } from '../section-status.ts';
import { Disclosure } from './disclosure.tsx';
import { MappingRow } from './mapping-row.tsx';

/** Where a repository's verification notice goes, with the form that saves its mapping. */
export function RetestSection({ installation, repository, status }: { installation: number; repository: RepositorySettings; status: Status }) {
  const { id, mappings } = repository;
  const mapping = mappings.find((saved) => saved.function === 'retest');
  return (
    <Disclosure status={status}>
      {mapping && (
        <>
          <MappingRow label="Target" mapping={mapping} />
          <Separator />
        </>
      )}
      <PostForm action="/settings/mapping" hidden={{ function: 'retest', installation, source: id }} className="grid grid-cols-1 gap-3">
        <Label>
          Target repository
          <Input name="target" placeholder="owner/repo" required />
        </Label>
        <Button>Save</Button>
      </PostForm>
      <p className="text-sm text-muted-foreground">
        The target gets a dispatch when this repository's verification passes, or, if it has no verification line, when a delivered Issue closes. Deleting a mapping stops the notice.
      </p>
    </Disclosure>
  );
}
