import * as vscode from 'vscode';

import type { OpenedCollections } from '../store/opened-collections';
import type { Entity, NativeSidebarViewProvider } from '../views/NativeSidebarViewProvider';
import { GetContextTool } from './get-context';
import { OpenCollectionTool } from './open-collection';
import { OpenRequestTool } from './open-request';
import { OpenTransientRequestTool } from './open-transient-request';
import { SendRequestTool } from './send-request';

/**
 * Language model tools for Copilot agent mode. They cover only what this
 * window knows (open collections, active environments, the editor's secrets
 * and UI); reading and writing collection files is the Bruno MCP server's job.
 * Each tool is declared under contributes.languageModelTools in package.json.
 */
export function registerTools(
  context: vscode.ExtensionContext,
  sidebar: NativeSidebarViewProvider,
  treeView: vscode.TreeView<Entity>,
  openedCollections: OpenedCollections
): void {
  context.subscriptions.push(
    vscode.lm.registerTool('bruno_getContext', new GetContextTool(sidebar)),
    vscode.lm.registerTool('bruno_sendRequest', new SendRequestTool(sidebar)),
    vscode.lm.registerTool('bruno_openRequest', new OpenRequestTool(sidebar, treeView)),
    vscode.lm.registerTool('bruno_openCollection', new OpenCollectionTool(sidebar, treeView, openedCollections)),
    vscode.lm.registerTool('bruno_openTransientRequest', new OpenTransientRequestTool(context))
  );
}
