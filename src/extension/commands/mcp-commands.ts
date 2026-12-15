import * as vscode from 'vscode';
import { MCP_PACKAGE } from '../mcp/server-definition-provider';

/** Commands around the Bruno MCP server; VS Code itself gets the server through the definition provider. */
export function registerMcpCommands(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('bruno.mcp.setupOtherClients', () => {
      // The package's own interactive setup picks the clients (Claude Code, Cursor, Codex, Claude Desktop) and writes their configs.
      const terminal = vscode.window.createTerminal({ name: 'Bruno MCP setup' });
      terminal.show();
      terminal.sendText(`npx -y ${MCP_PACKAGE} setup`);
    }),
    vscode.commands.registerCommand('bruno.mcp.showServer', () => vscode.commands.executeCommand('workbench.mcp.listServer'))
  );
}
