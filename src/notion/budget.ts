/*
 * The subrequest limits of the Notion invocations. A Workers Free invocation may make 50
 * subrequests: a GitHub call counts as four fetches, a Notion call or a Durable Object call as one.
 * The README of this directory has the worst case of each invocation.
 */

/** The GitHub calls of a Notion settings route. */
export const MAX_ROUTE_GITHUB_CALLS = 8;
/** The Notion calls one filing job's read step makes, a token refresh and its retry included. */
export const MAX_NOTION_READS = 6;
/** The Notion calls of saving a mapping: the check of the page, a refresh and the check again. */
export const MAX_SAVE_NOTION_CALLS = 3;
/** The filing jobs one alarm of a workspace object starts. */
export const MAX_HANDOFFS = 40;
/** The entries of the operator's page the legacy route checks before it files. */
export const MAX_LEGACY_CHECKS = 5;

/** What is left of one invocation's Notion calls. */
export class NotionCalls {
  private left: number;

  constructor(left: number) {
    this.left = left;
  }

  take(): boolean {
    if (this.left < 1) return false;
    this.left -= 1;
    return true;
  }
}
