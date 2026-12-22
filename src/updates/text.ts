/*
 * The title and text of the Dependency updates request. The text is fixed: it holds nothing of the
 * repository, and Plus checks no package version itself.
 */
export const TITLE = 'Dependency updates';

const FIND = 'Find the outdated direct dependencies of every language this repository uses with that language\'s own package tool, '
  + 'for example `npm outdated` or `go list -m -u`. When the tool is not available in the Job, or it does not show new major versions, '
  + 'look the dependencies up in the language\'s official package registry instead.';

export const BODY = [
  'Plus asks for this at most every 30 days, after a change on the default branch passed its automated tests.',
  '',
  `1. ${FIND}`,
  '2. Put all minor version updates together in one Issue, and give each new major version its own Issue.',
  '3. Split the work as the dependency upgrade rules in this project\'s Proposal say.',
  '',
  'Plus does not check package versions itself.',
].join('\n');
