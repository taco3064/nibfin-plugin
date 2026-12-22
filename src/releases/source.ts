/*
 * What a language's release source is, and the registry of the sources Plus reads. A source is a
 * list of public GET steps, each parsed into a compact part, and a function that joins the parts
 * into the language's release data. Each further language adds one file and one entry below.
 */
import { dotnetSource } from './dotnet.ts';
import { goSource } from './go.ts';
import { javaSource } from './java.ts';
import { nodeSource } from './node.ts';
import { phpSource } from './php.ts';
import { pythonSource } from './python.ts';

/** The languages whose release data is kept. */
export type Language = 'node' | 'dotnet' | 'php' | 'java' | 'go' | 'python';

/** One release that is kept: a security release, or the latest release of its line. */
export type Release = {
  /**
   * The identity of the release within its language, which keeps its notice number between reads.
   * For Java it is `<advisory date>:<line>`, such as `2026-10-21:21`, because an advisory names no
   * fixed release and several advisories share the same newest affected update.
   */
  version: string;
  /** The version line, such as `24`, `0.12` for a line of major version 0, or `10.0` and `8.3` where the source names major and minor. */
  line: string;
  /** The release date, `YYYY-MM-DD`. */
  date: string;
  security: boolean;
  /** The versions that fix the security issues of the release; empty for a release that is not a security release. */
  fixVersions: string[];
  /**
   * Set when the source names only the newest affected version of the line. The fix is any release
   * of the line later than this, and `fixVersions` is then empty.
   */
  fixedAfter?: string;
  /**
   * The stable SDK versions shipped with a .NET security release, sorted. Set only on security
   * releases of lines whose release list was read; data stored earlier has none.
   */
  sdks?: string[];
  /** The official announcement page of the release. */
  announcement: string | null;
  /** The CVE ids of the release, where the source gives them. */
  cves: string[];
  /** The severity of the release, where the source gives it. */
  severity: string | null;
  /**
   * The number a security release got when it was first seen: 0 for the baseline of the first read,
   * then 1, 2 and so on. A consumer keeps the highest number it has handled. Null when the release
   * is not a security release.
   */
  notice: number | null;
};

/** A version line and the date its support ends, when the source gives one. */
export type Line = { line: string; end: string | null };

/** One affected range of an advisory: the component, the version it began in, and the version that fixes it. */
export type AdvisoryRange = {
  component: string;
  introduced: string;
  fixed: string | null;
  /**
   * The last affected version, inclusive, when the source gives an inclusive end (or one single
   * version) instead of a fixed version. With neither `fixed` nor `last`, every later version is affected.
   */
  last?: string;
};

/** One security advisory of a language's standard library or runtime. */
export type Advisory = {
  /** The id the official source gives it, such as `GO-2026-1234` or `PSF-2026-1`. */
  id: string;
  /** What marks a change at the source: the modified time of a Go entry, or the blob sha of a Python file. */
  revision: string;
  ranges: AdvisoryRange[];
  /** The distinct versions that fix it. */
  fixVersions: string[];
  /** The official page of the advisory. */
  link: string;
  cves: string[];
  /** `low`, `medium`, `high` or `critical`, where the official data gives it. */
  severity: string | null;
  /** Like the notice of a release: 0 for the baseline of the first read, then 1, 2 and so on. */
  notice: number | null;
};

/** The release data of one language, as the last successful read left it. */
export type LanguageData = {
  language: Language;
  /** When the data was read, as an ISO time. */
  readAt: string;
  releases: Release[];
  lines: Line[];
  /** Data stored before advisories existed has none; it is read as empty. */
  advisories: Advisory[];
};

/** What a source gives before the object adds the notice numbers and the read time. */
export type SourceData = Pick<LanguageData, 'releases' | 'lines' | 'advisories'>;

/** One advisory file or record to read, as planned from the fixed steps. */
export type Entry = { id: string; revision: string; url: string };

/** What a source that reads one request per advisory adds to its fixed steps. */
export type EntryReader = {
  /** Lists the entries to read from the fixed steps' parts: the new or changed ones. */
  plan(parts: unknown[], previous: LanguageData | null): Entry[];
  /** Parses one entry's answer into a part, or null when its format is unusable. */
  parse(text: string, entry: Entry): unknown | null;
  /** A second request in the same step, when the part names one; `parse` gets null for a 404 answer. */
  follow?(part: unknown): { url: string; parse(text: string | null, part: unknown): unknown | null } | null;
};

/** One public GET of a source. `parse` returns a compact part, or null when the format is unusable. */
export type SourceStep = {
  name: string;
  url: string;
  parse(text: string): unknown | null;
};

export type ReleaseSource = {
  language: Language;
  steps: readonly SourceStep[];
  /**
   * The steps that follow `steps`, for a source whose further URLs depend on what its first part
   * lists (which lines exist and are supported). `first` is the parsed part of the first step and
   * `startedAt` the start time of the read in milliseconds, so the list is the same on every alarm
   * of one read. A source without it has only its static steps.
   */
  followUps?(first: unknown, startedAt: number): readonly SourceStep[];
  /** Reads one request per planned advisory after the fixed steps (the static steps and any follow-ups). */
  entries?: EntryReader;
  /**
   * Joins the parts, in step order (the fixed steps' parts, then the entries' parts), into the
   * language's data; null when they do not fit together. `previous` is the last data of the language.
   */
  combine(parts: unknown[], previous: LanguageData | null): SourceData | null;
};

export const SOURCES: readonly ReleaseSource[] = [nodeSource, phpSource, dotnetSource, javaSource, goSource, pythonSource];
