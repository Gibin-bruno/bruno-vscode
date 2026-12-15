import * as vscode from 'vscode';

import { BrunoEditorProvider } from '../editors/bruno-editor-provider';
import type { Entity, NativeSidebarViewProvider } from '../views/NativeSidebarViewProvider';
import { findCollection, findInCollection, relativePath, runTool } from './shared';

interface OpenRequestInput {
  collection: string;
  path: string;
}

/** Shows a request in the Bruno editor and the sidebar, so the user sees what the agent made or means. */
export class OpenRequestTool implements vscode.LanguageModelTool<OpenRequestInput> {
  constructor(private readonly sidebar: NativeSidebarViewProvider, private readonly treeView: vscode.TreeView<Entity>) {}

  prepareInvocation(options: vscode.LanguageModelToolInvocationPrepareOptions<OpenRequestInput>): vscode.PreparedToolInvocation {
    return { invocationMessage: `Opening ${options.input.path} from ${options.input.collection}` };
  }

  invoke(options: vscode.LanguageModelToolInvocationOptions<OpenRequestInput>): Promise<vscode.LanguageModelToolResult> {
    return runTool(async () => {
      const collection = await findCollection(this.sidebar, options.input.collection);
      const uri = await findInCollection(collection, options.input.path, 'request');

      await vscode.commands.executeCommand('vscode.openWith', uri, BrunoEditorProvider.viewType);
      const entity = await this.sidebar.findRequestEntity(uri);
      if (entity) {
        await this.treeView.reveal(entity, { select: true, focus: false, expand: true });
      }
      return `Opened ${relativePath(collection, uri)} from collection "${collection.name}" in the Bruno editor.`;
    });
  }
}
