/*
 * What a language's release source is, and the registry of the sources Plus reads. A source is a
 * list of public GET steps, each parsed into a compact part, and a function that joins the parts
 * into the language's release data. Each further language adds one file and one entry below.
 */
import { nodeSource } from './node.ts';

/** The languages whose release data is kept. */
export type Language = 'node';

/** One release that is kept: a security release, or the latest release of its line. */
export type Release = {
  version: string;
  /** The version line, such as `24`, or `0.12` for a line of major version 0. */
  line: string;
  /** The release date, `YYYY-MM-DD`. */
  date: string;
  security: boolean;
  /** The versions that fix the security issues of the release; empty for a release that is not a security release. */
  fixVersions: string[];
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

/** The release data of one language, as the last successful read left it. */
export type LanguageData = {
  language: Language;
  /** When the data was read, as an ISO time. */
  readAt: string;
  releases: Release[];
  lines: Line[];
};

/** What a source gives before the object adds the notice numbers and the read time. */
export type SourceData = Pick<LanguageData, 'releases' | 'lines'>;

/** One public GET of a source. `parse` returns a compact part, or null when the format is unusable. */
export type SourceStep = {
  name: string;
  url: string;
  parse(text: string): unknown | null;
};

export type ReleaseSource = {
  language: Language;
  steps: readonly SourceStep[];
  /** Joins the parts, in step order, into the language's data; null when they do not fit together. */
  combine(parts: unknown[]): SourceData | null;
};

export const SOURCES: readonly ReleaseSource[] = [nodeSource];
