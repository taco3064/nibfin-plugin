/*
 * Deletes what an uninstall or a repository removal leaves behind: the installation's own data, the
 * other half of its mappings in other installations and the entries of its Notion mappings in the
 * workspaces' page indexes. Only the removed installation's object and the objects its own records
 * name are addressed. Notion is not called.
 *
 * The plan reads only, and the local data goes last, so that after a crash or a failure a
 * redelivery plans again from what remains. Every delete can be repeated.
 */
import { Budget, MAX_REMOVAL_INSTALLATIONS } from './budget.ts';
import { dropPages } from '../notion/workspace.ts';
import { drop, finishRemoval, planRemoval, type ObjectNamespace, type Scope } from './store.ts';

/** `kept` counts the mappings elsewhere that now name another target and therefore stay. */
export type Removal = { outcome: 'deleted' | 'partial' | 'failed'; kept: number };

export async function removeData(
  objects: ObjectNamespace,
  pages: ObjectNamespace | undefined,
  installationId: number,
  scope: Scope,
): Promise<Removal> {
  const store = { objects, budget: new Budget(0, MAX_REMOVAL_INSTALLATIONS + 2) };
  let kept = 0;
  try {
    const plan = await planRemoval(installationId, store, scope);
    const installations = Object.entries(plan.installations);
    const workspaces = Object.entries(plan.workspaces);
    const done: number[] = [];
    const dropped: string[] = [];
    let failed = false;
    for (const [id, cleanup] of installations.slice(0, MAX_REMOVAL_INSTALLATIONS)) {
      try {
        kept += (await drop(Number(id), store, cleanup)).kept;
        done.push(Number(id));
      } catch {
        failed = true;
      }
    }
    // One cap covers the installation objects and the workspace objects together.
    for (const [workspaceId, keys] of workspaces.slice(0, Math.max(0, MAX_REMOVAL_INSTALLATIONS - installations.length))) {
      try {
        if (!pages) throw new Error('the NOTION_WORKSPACES binding is missing');
        await dropPages({ objects: pages, budget: store.budget }, workspaceId, keys);
        dropped.push(workspaceId);
      } catch {
        failed = true;
      }
    }
    const remaining = await finishRemoval(installationId, store, scope, done, dropped);
    if (failed) return { outcome: 'failed', kept };
    const cut = installations.length + workspaces.length > MAX_REMOVAL_INSTALLATIONS;
    return { outcome: remaining.kept || cut ? 'partial' : 'deleted', kept };
  } catch {
    return { outcome: 'failed', kept };
  }
}
