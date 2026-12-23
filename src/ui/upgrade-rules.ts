/*
 * The rule text an admin adds to the project's Proposal before turning Dependency updates on. The
 * settings page shows it whole, to copy in one go; Plus never reads or writes the Proposal.
 */
/** The goal of the rules about the language version a project declares, which a Language version upgrade request quotes. */
export const LANGUAGE_GOAL = 'The language version the project declares is the latest long-term support line, or the latest stable line for a language without long-term support; when main dependencies do not support it yet, the latest compatible one. It changes only through a `Language version upgrade` request or when a person asks for it. An upgrade keeps the runtime\'s vendor; when that vendor\'s new version needs a paid license or is not offered, a person chooses the vendor.';

export const UPGRADE_RULES = `Dependency upgrade rules

Goals
1. Every direct dependency, major versions included, uses the latest stable release that has been out for at least 7 days. A release that fixes a security vulnerability does not have to wait.
2. When other dependencies or the runtime do not yet support the latest release, use the latest compatible release; the runtime's type packages follow the runtime's major version.
3. An unmaintained package is replaced with a maintained successor or a built-in platform feature.
4. The code adopts the style the new release recommends, even when the old style still works.
5. After an upgrade, no compatibility package, old flag or alias is left behind, and passing does not rely on silencing warnings.
6. Documented behavior stays the same; security and protocol fixes the new release brings are taken.
7. ${LANGUAGE_GOAL}

Practice
1. A major upgrade goes in order: add tests, upgrade, rewrite in batches, clean up. Each step is its own Issue, each step waits until the previous one is delivered, and a step with nothing to do is skipped.
2. Added tests pass on the old version first, and test behavior users can see.
3. Added tests also cover what the old version leaves behind and the new version still has to accept, such as stored data, and tokens and pagination cursors already handed out.
4. For a major version, list the defaults the new release changes and compare each with the current behavior. Where a changed default would alter behavior users can see, set the current behavior explicitly with the new release's own settings, unless the change is a security or protocol fix. Such a setting is not an old flag.
5. For effects that are timed or that repeat, test the rhythm, the count, and starting again after a stop.
6. Before changing something, list every place that uses it; when rewriting, compare with the original code.
7. After each Issue is delivered, the default branch builds and its tests pass.
8. Anything that did not follow the Proposal before the upgrade gets its own separate Issue.`;
