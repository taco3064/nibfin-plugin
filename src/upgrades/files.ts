/*
 * The files an upgrade check reads: the version files, workflows and manifests of the security
 * check, and for this function also the Maven and Gradle build files, the .NET project files and
 * `Directory.Build.props`, and the settings file `.nibfin/settings.json` at the root. The build
 * files stay under the manifest limits; going over one is reported by the job as capped.
 */
import { MAX_MANIFEST_BYTES, MAX_MANIFESTS, versionFiles, type FileKind, type VersionFile } from '../languages/declarations.ts';

const MAX_PATH = 300;
const SHA = /^[0-9a-f]{40}$/;
const SETTINGS = '.nibfin/settings.json';

const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/** The kind of build file `path` is, when it may be read. */
function buildKind(path: string): FileKind | null {
  if (path.length > MAX_PATH || path.startsWith('.github/workflows/') || path.split('/').includes('node_modules')) return null;
  const name = baseName(path);
  if (name === 'pom.xml') return 'pom';
  if (name === 'build.gradle' || name === 'build.gradle.kts') return 'gradle';
  return /\.(csproj|fsproj|vbproj)$/.test(name) || name === 'Directory.Build.props' ? 'msbuild' : null;
}

/** The files of a tree an upgrade check reads, and whether any was left out for a limit. */
export function upgradeFiles(tree: unknown[]): { files: VersionFile[]; capped: boolean } {
  const base = versionFiles(tree);
  const builds: VersionFile[] = [];
  const settings: VersionFile[] = [];
  for (const entry of tree as { path?: unknown; type?: unknown; sha?: unknown; size?: unknown }[]) {
    const { path, type, sha, size } = entry ?? {};
    if (type !== 'blob' || typeof path !== 'string' || typeof sha !== 'string' || !SHA.test(sha) || typeof size !== 'number') continue;
    if (size > MAX_MANIFEST_BYTES) continue;
    if (path === SETTINGS) settings.push({ language: null, path, sha, kind: 'settings' });
    const kind = buildKind(path);
    if (kind) builds.push({ language: kind === 'msbuild' ? 'dotnet' : 'java', path, sha, kind });
  }
  builds.sort((a, b) => (a.path < b.path ? -1 : 1));
  return {
    files: [...base.files, ...builds.slice(0, MAX_MANIFESTS), ...settings],
    capped: base.capped || builds.length > MAX_MANIFESTS,
  };
}
