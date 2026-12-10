/*
 * Deletes what an uninstall or a repository removal leaves behind: the installation's own data, and
 * the other half of its mappings in other installations. Only the removed installation's object
 * and the objects its own records name are addressed.
 *
 * The plan reads only, and the local data goes last, so that after a crash or a failure a
 * redelivery plans again from what remains. Every delete can be repeated.
 */
import { Budget, MAX_REMOVAL_INSTALLATIONS } from './budget.ts';
import { drop, finishRemoval, planRemoval, type ObjectNamespace, type Scope } from './store.ts';

/** `kept` counts the mappings elsewhere that now name another target and therefore stay. */
export type Removal = { outcome: 'deleted' | 'partial' | 'failed'; kept: number };

export async function removeData(objects: ObjectNamespace, installationId: number, scope: Scope): Promise<Removal> {
  const store = { objects, budget: new Budget(0, MAX_REMOVAL_INSTALLATIONS + 2) };
  let kept = 0;
  try {
    const plan = Object.entries(await planRemoval(installationId, store, scope));
    const done: number[] = [];
    let failed = false;
    for (const [id, cleanup] of plan.slice(0, MAX_REMOVAL_INSTALLATIONS)) {
      try {
        kept += (await drop(Number(id), store, cleanup)).kept;
        done.push(Number(id));
      } catch {
        failed = true;
      }
    }
    const left = await finishRemoval(installationId, store, scope, done);
    if (failed) return { outcome: 'failed', kept };
    return { outcome: left.kept || plan.length > MAX_REMOVAL_INSTALLATIONS ? 'partial' : 'deleted', kept };
  } catch {
    return { outcome: 'failed', kept };
  }
}
