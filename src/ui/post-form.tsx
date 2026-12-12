import { type ReactNode } from 'react';

type Props = {
  action: string;
  /** The fields the form sends along, which the user does not see. */
  hidden?: Record<string, string | number>;
  className?: string;
  children: ReactNode;
};

/*
 * The one form of the pages: it posts to a route of the Worker. The method is written as `METHOD`
 * because React puts `method` after `action`, while the markup is to end with the action. HTML
 * attribute names ignore case, so the browser posts the same way.
 */
export function PostForm({ action, hidden = {}, className, children }: Props) {
  return (
    <form {...{ METHOD: 'post' }} className={className} action={action}>
      {Object.entries(hidden).map(([name, value]) => <input key={name} type="hidden" name={name} value={value} />)}
      {children}
    </form>
  );
}
