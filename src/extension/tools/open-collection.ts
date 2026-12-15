import * as vscode from 'vscode';

import type { OpenedCollections } from '../store/opened-collections';
import { isSameDir, normalizeDir } from '../utils/file';
import { findCollectionConfig, type Entity, type NativeSidebarViewProvider } from '../views/NativeSidebarViewProvider';
import { runTool } from './shared';

interface OpenCollectionInput {
  path: string;
}

/** Puts a collection folder in the sidebar; the MCP server definition follows the sidebar's list. */
export class OpenCollectionTool implements vscode.LanguageModelTool<OpenCollectionInput> {
  constructor(
    private readonly sidebar: NativeSidebarViewProvider,
    private readonly treeView: vscode.TreeView<Entity>,
    private readonly openedCollections: OpenedCollections
  ) {}

  prepareInvocation(options: vscode.LanguageModelToolInvocationPrepareOptions<OpenCollectionInput>): vscode.PreparedToolInvocation {
    return {
      invocationMessage: `Opening collection ${options.input.path}`,
      confirmationMessages: {
        title: 'Open Bruno collection',
        message: new vscode.MarkdownString(`Add **${options.input.path}** to the Bruno sidebar?`)
      }
    };
  }

  invoke(options: vscode.LanguageModelToolInvocationOptions<OpenCollectionInput>): Promise<vscode.LanguageModelToolResult> {
    return runTool(async () => {
      const dir = normalizeDir(vscode.Uri.file(options.input.path.trim()));
      if (!(await findCollectionConfig(dir))) {
        throw new Error(`${dir.fsPath} holds no bruno.json or opencollection.yml, so it is not a Bruno collection`);
      }

      const known = (await this.sidebar.listCollections()).find((collection) => isSameDir(collection.uri, dir));
      if (!known) {
        // Inside a workspace folder the sidebar's scan finds it on its own.
        if (!vscode.workspace.getWorkspaceFolder(dir)) {
          await this.openedCollections.add(dir);
        }
        this.sidebar.refresh();
      }

      const collection = known ?? (await this.sidebar.listCollections()).find((candidate) => isSameDir(candidate.uri, dir));
      const entity = await this.sidebar.findRootEntity(dir);
      if (entity) {
        await this.treeView.reveal(entity, { select: true, focus: false });
      }

      const name = collection?.name ?? dir.fsPath;
      return `${known ? 'Collection' : 'Opened collection'} "${name}" at ${dir.fsPath} is in the Bruno sidebar. `
        + 'Pass that path as collectionPath to the Bruno MCP tools; if the server does not list it yet, it is restarting with the new collection.';
    });
  }
}
