/*
 * The request budget of the settings page, the save and the removal routes. A Workers Free
 * invocation may make 50 subrequests. One counter per request is passed to every GitHub call and
 * every installation object call, so that the worst case stays under that limit.
 */

/**
 * The most GitHub calls a page or save request makes, each counted at its worst case of four
 * fetches. With the object calls below a request makes at most 10 × 4 + 5 = 45 subrequests.
 */
export const MAX_PAGE_GITHUB_CALLS = 10;
/**
 * The most Durable Object calls a page or save request makes, each counted as one subrequest:
 * the documentation does not exempt them. A save uses all five when it is undone.
 */
export const MAX_PAGE_OBJECT_CALLS = 5;
/**
 * The most other objects (installations, Notion workspaces and Sentry installations) one removal
 * delivery cleans up. With the plan and the finish call
 * that is at most 42 object calls, and a removal makes no GitHub call.
 */
export const MAX_REMOVAL_INSTALLATIONS = 40;

/** What is left of one request's GitHub and object calls. */
export class Budget {
  private github: number;
  private objects: number;

  constructor(github: number = MAX_PAGE_GITHUB_CALLS, objects: number = MAX_PAGE_OBJECT_CALLS) {
    this.github = github;
    this.objects = objects;
  }

  /** Reserves `count` GitHub calls; false, and nothing reserved, when fewer are left. */
  takeGithub(count = 1): boolean {
    if (this.github < count) return false;
    this.github -= count;
    return true;
  }

  /** Reserves one object call; false when none is left. */
  takeObject(): boolean {
    if (this.objects < 1) return false;
    this.objects -= 1;
    return true;
  }
}
