import * as vscode from 'vscode';
import path from 'path';

import { BrunoEditorProvider } from '../editors/bruno-editor-provider';
import { globalEnvironmentsStore } from '../store/global-environments';
import { isInside } from '../utils/file';
import type { CollectionRoot, NativeSidebarViewProvider } from '../views/NativeSidebarViewProvider';
import { getActiveEnvironmentName, relativePath, runTool } from './shared';

async function listEnvironments(collection: CollectionRoot): Promise<string[]> {
  try {
    const entries = await vscode.workspace.fs.readDirectory(vscode.Uri.joinPath(collection.uri, 'environments'));
    return entries
      .filter(([name, type]) => type === vscode.FileType.File && name.endsWith(`.${collection.format}`))
      .map(([name]) => path.basename(name, `.${collection.format}`))
      .sort();
  } catch {
    return [];
  }
}

/** The request file showing in the active editor tab, Bruno editor or text editor. */
function activeRequestUri(): vscode.Uri | undefined {
  const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  if (input instanceof vscode.TabInputCustom && input.viewType === BrunoEditorProvider.viewType) {
    return input.uri;
  }
  if (input instanceof vscode.TabInputText && /\.(bru|yml)$/i.test(input.uri.path)) {
    return input.uri;
  }
  return undefined;
}

/** What only this window knows: open collections, their active environments and the editor's request. */
export class GetContextTool implements vscode.LanguageModelTool<Record<string, never>> {
  constructor(private readonly sidebar: NativeSidebarViewProvider) {}

  prepareInvocation(): vscode.PreparedToolInvocation {
    return { invocationMessage: 'Reading the Bruno collections open in this window' };
  }

  invoke(): Promise<vscode.LanguageModelToolResult> {
    return runTool(async () => {
      const collections = await this.sidebar.listCollections();
      const lines: string[] = [];

      if (!collections.length) {
        lines.push('No Bruno collections are open in this window. Ask the user for the collection folder and call bruno_openCollection with it.');
      } else {
        lines.push('Bruno collections open in this window:');
      }

      for (const collection of collections) {
        if (!collection.available) {
          lines.push(`- "${collection.name}" at ${collection.uri.fsPath} (folder cannot be read right now)`);
          continue;
        }
        const environments = await listEnvironments(collection);
        const active = getActiveEnvironmentName(collection);
        lines.push(`- "${collection.name}" (${collection.format}) at ${collection.uri.fsPath}`);
        lines.push(`  environments: ${environments.join(', ') || 'none'} (active in editor: ${active ?? 'none'})`);
      }

      const activeGlobalUid = globalEnvironmentsStore.getActiveGlobalEnvironmentUid();
      const activeGlobal = globalEnvironmentsStore.getGlobalEnvironments().find((environment) => environment.uid === activeGlobalUid);
      lines.push(`Active global environment: ${activeGlobal?.name ?? 'none'}`);

      const uri = activeRequestUri();
      const owner = uri && collections.find((collection) => collection.available && isInside(uri, collection.uri));
      lines.push(owner
        ? `Request open in the editor: ${relativePath(owner, uri)} in collection "${owner.name}"`
        : 'Request open in the editor: none');

      lines.push('');
      lines.push('Pass the absolute path as collectionPath to the Bruno MCP tools (list_requests, get_request, execute_request, write_request). '
        + 'Use bruno_sendRequest when a request needs the active environment, secret values, OAuth2 tokens or cookies the editor holds.');
      return lines.join('\n');
    });
  }
}
