import { type ReactNode } from 'react';
import { type Mapping } from '../../settings/store.ts';
import { Button } from '../components/button.tsx';
import { PostForm } from '../post-form.tsx';
import { SetBy } from '../set-by.tsx';

/** A saved mapping under `label`, with the form that deletes it. */
export function MappingRow({ label, mapping }: { label: string; mapping: Mapping }): ReactNode {
  const { source, target, setBy, setAt } = mapping;
  return (
    <div className="grid min-w-0 grid-cols-1 gap-2">
      <p className="text-sm font-medium">{`${label}: ${target.fullName}`}</p>
      <SetBy login={setBy.login} at={setAt} />
      <PostForm
        action="/settings/mapping/delete"
        hidden={{ function: mapping.function, installation: source.installationId, source: source.repositoryId }}
        className="flex"
      >
        <Button variant="destructive">Delete mapping</Button>
      </PostForm>
    </div>
  );
}
