import { type ReactNode } from 'react';
import { type Mapping } from '../../settings/store.ts';
import { Button } from '../components/button.tsx';
import { PostForm } from '../post-form.tsx';
import { TITLES } from '../titles.ts';

/** A saved mapping, with the form that deletes it. */
export function MappingRow({ mapping }: { mapping: Mapping }): ReactNode {
  const { source, target } = mapping;
  return (
    <li>
      {`${TITLES[mapping.function]}: ${target.fullName}, set by ${mapping.setBy.login}`}
      <PostForm
        action="/settings/mapping/delete"
        hidden={{ function: mapping.function, installation: source.installationId, source: source.repositoryId }}
        className="mt-2 flex"
      >
        <Button variant="destructive">Delete mapping</Button>
      </PostForm>
    </li>
  );
}
