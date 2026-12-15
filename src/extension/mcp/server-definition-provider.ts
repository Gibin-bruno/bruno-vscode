import * as vscode from 'vscode';
import { simpleHash } from '../utils/common';
import type { OpenedCollections } from '../store/opened-collections';
import type { NativeSidebarViewProvider } from '../views/NativeSidebarViewProvider';

/** The server version the extension was tested with; `bruno.mcp.args` overrides it. */
export const MCP_PACKAGE = '@usebruno/mcp@0.1.0';

export interface McpOptions {
  command: string;
  args: string[];
  inheritEnv: boolean;
  autoDiscovery: boolean;
}

/**
 * The stdio definition VS Code spawns for the Bruno MCP server (`@usebruno/mcp`).
 *
 * Every collection the sidebar shows is passed as `--collection`, so the server
 * exposes exactly what the user sees. The server limits itself to the given
 * collections once any is passed, which is why the list has to be complete.
 */
export function buildServerDefinition(collectionPaths: string[], options: McpOptions, cwd?: vscode.Uri): vscode.McpStdioServerDefinition {
  const args = [...options.args];
  for (const collectionPath of collectionPaths) {
    args.push('--collection', collectionPath);
  }
  if (!options.autoDiscovery) {
    args.push('--no-auto-discovery');
  }
  if (options.inheritEnv) {
    args.push('--inherit-env');
  }

  // A different argument list means a different set of collections, so VS Code drops its cached tool list.
  const version = simpleHash([options.command, ...args].join('\0'));
  const definition = new vscode.McpStdioServerDefinition('Bruno', options.command, args, {}, version);
  definition.cwd = cwd;
  return definition;
}

export function readMcpOptions(): McpOptions & { enabled: boolean } {
  const config = vscode.workspace.getConfiguration('bruno.mcp');
  return {
    enabled: config.get<boolean>('enabled', true),
    command: config.get<string>('command', 'npx'),
    args: config.get<string[]>('args', ['-y', MCP_PACKAGE]),
    inheritEnv: config.get<boolean>('inheritEnv', false),
    autoDiscovery: config.get<boolean>('autoDiscovery', false)
  };
}

export class BrunoMcpServerDefinitionProvider implements vscode.McpServerDefinitionProvider<vscode.McpStdioServerDefinition>, vscode.Disposable {
  static readonly id = 'bruno.mcp';

  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeMcpServerDefinitions = this.changed.event;

  private readonly disposables: vscode.Disposable[] = [this.changed];
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly sidebar: NativeSidebarViewProvider, openedCollections: OpenedCollections) {
    this.disposables.push(
      openedCollections.onDidChange(() => this.scheduleChange()),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.scheduleChange()),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('bruno.mcp')) {
          this.scheduleChange();
        }
      })
    );
  }

  async provideMcpServerDefinitions(): Promise<vscode.McpStdioServerDefinition[]> {
    const { enabled, ...options } = readMcpOptions();
    if (!enabled) {
      return [];
    }

    // The server is a local process reading local files, so remote-scheme collections stay out.
    const collections = await this.sidebar.listCollections();
    const paths = collections
      .filter((collection) => collection.available && collection.uri.scheme === 'file')
      .map((collection) => collection.uri.fsPath);

    return [buildServerDefinition(paths, options, vscode.workspace.workspaceFolders?.[0]?.uri)];
  }

  /** A changed definition restarts the server, so bursts of sidebar changes are folded into one. */
  private scheduleChange(): void {
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.changed.fire();
    }, 500);
  }

  dispose(): void {
    if (this.timer) {
      clearTimeout(this.timer);
    }
    vscode.Disposable.from(...this.disposables).dispose();
  }
}

export function registerMcpServerDefinitionProvider(
  context: vscode.ExtensionContext,
  sidebar: NativeSidebarViewProvider,
  openedCollections: OpenedCollections
): void {
  const provider = new BrunoMcpServerDefinitionProvider(sidebar, openedCollections);
  context.subscriptions.push(provider, vscode.lm.registerMcpServerDefinitionProvider(BrunoMcpServerDefinitionProvider.id, provider));
}
