import { Label } from '../components/label.tsx';
import { UPGRADE_RULES } from '../upgrade-rules.ts';

/** The upgrade rules to copy into the Proposal, and the model the Scope stage should use for them. */
export function UpgradeRulesField() {
  return (
    <>
      <Label>
        Upgrade rules: select all and copy
        <textarea
          readOnly
          rows={18}
          defaultValue={UPGRADE_RULES}
          className="min-w-0 rounded-md border border-border bg-background px-3 py-2 text-sm font-normal"
        />
      </Label>
      <p className="text-sm text-muted-foreground">
        Use Sonnet or a stronger model for the Scope stage, which plans the upgrade Issues.
      </p>
    </>
  );
}
