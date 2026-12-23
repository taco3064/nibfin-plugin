/* The declarations one file gives to an upgrade check, by the kind of file. */
import type { Declaration, VersionFile } from '../languages/declarations.ts';
import { globalJsonDeclaration } from '../languages/globaljson.ts';
import { gradleDeclarations, pomDeclarations } from './build.ts';
import { dotnetDeclarations } from './dotnet.ts';
import { upgradeGoDeclarations } from './gomod.ts';
import { upgradeImageDeclarations } from './images.ts';
import { versionFileLine } from './lines.ts';
import { settingsDeclarations } from './settings.ts';
import { upgradeWorkflowDeclarations } from './workflows.ts';

export function upgradeDeclarations(file: VersionFile, text: string): Declaration[] {
  const { path, language } = file;
  switch (file.kind) {
    case 'container':
      return upgradeImageDeclarations(path, text);
    case 'go.mod':
      return upgradeGoDeclarations(path, text);
    case 'pom':
      return pomDeclarations(path, text);
    case 'gradle':
      return gradleDeclarations(path, text);
    case 'msbuild':
      return dotnetDeclarations(path, text);
    case 'settings':
      return settingsDeclarations(path, text);
    default:
      break;
  }
  if (language === null) return upgradeWorkflowDeclarations(path, text);
  const declared = language === 'dotnet' ? globalJsonDeclaration(path, text) : versionFileLine(language, path, text);
  return declared ? [declared] : [];
}
