import { type FunctionState } from '../../settings/defaults.ts';
import { Button } from '../components/button.tsx';
import { PostForm } from '../post-form.tsx';
import { SetBy } from '../set-by.tsx';
import { formatTime } from '../time.ts';

type Props = {
  value: FunctionState;
  /** The routes that turn the function on, or take it over, and turn it off. */
  save: string;
  remove: string;
  hidden: Record<string, string | number>;
};

function description({ state, owner, choice, paused }: FunctionState) {
  if (paused) return `Paused: ${owner?.login} was not an admin of this repository at the last event. Another admin can take over.`;
  if (state === 'off') return `Turned off by ${choice?.setBy.login} on ${formatTime(choice?.setAt)}.`;
  if (state === 'confirm') {
    return 'Plus has no record of who added this repository, so this function waits. Turn it on once to confirm; you become its owner.';
  }
  return `On by default. Owner: ${owner?.login}.`;
}

/** Where a function that is on by default stands, and the forms that change it. */
export function OwnerToggle({ value, save, remove, hidden }: Props) {
  const { state, choice, paused } = value;
  const on = (label: string) => (
    <PostForm action={save} hidden={hidden} className="flex">
      <Button>{label}</Button>
    </PostForm>
  );
  const off = (
    <PostForm action={remove} hidden={hidden} className="flex">
      <Button variant="destructive">Turn off</Button>
    </PostForm>
  );
  return (
    <>
      {state === 'on' && choice && !paused
        ? <SetBy login={choice.setBy.login} at={choice.setAt} />
        : <p className="text-sm text-muted-foreground">{description(value)}</p>}
      <div className="flex flex-wrap gap-2">
        {state === 'off' && on('Turn on')}
        {state === 'confirm' && on('Turn on')}
        {paused && on('Take over')}
        {state !== 'off' && off}
        {state === 'on' && !paused && on('Take over')}
      </div>
    </>
  );
}
