import * as vscode from 'vscode';

import type { RequestKind } from '../../utils/collection';
import { normalizeCurlCommand } from '../../utils/curl';
import { getRequestFromCurl } from '../commands/sidebar-commands';
import { openScratchRequest } from '../panels/transient-request-panel';
import { runTool } from './shared';

interface OpenTransientRequestInput {
  curl?: string;
  type?: RequestKind;
}

const REQUEST_KINDS: RequestKind[] = ['http', 'graphql', 'grpc', 'ws'];

const OPENED_HINT = 'It lives in a Bruno request panel, not on disk: the user edits, sends and saves it into a collection from there. '
  + 'bruno_sendRequest and the Bruno MCP tools cannot see it; to create a request file in a collection use the MCP write_request instead.';

/** Opens an unsaved request as the sidebar's New Request does: empty of a given kind, or filled from a curl command. */
export class OpenTransientRequestTool implements vscode.LanguageModelTool<OpenTransientRequestInput> {
  constructor(private readonly context: vscode.ExtensionContext) {}

  prepareInvocation(options: vscode.LanguageModelToolInvocationPrepareOptions<OpenTransientRequestInput>): vscode.PreparedToolInvocation {
    const { curl, type } = options.input;

    return { invocationMessage: curl ? 'Opening a new request from the curl command' : `Opening a new ${type ?? 'http'} request` };
  }

  invoke(options: vscode.LanguageModelToolInvocationOptions<OpenTransientRequestInput>): Promise<vscode.LanguageModelToolResult> {
    return runTool(async () => {
      const { curl, type } = options.input;

      if (curl) {
        const request = getRequestFromCurl(normalizeCurlCommand(curl));
        if (!request) {
          throw new Error('Not a curl command with a URL Bruno can read');
        }
        const name = await openScratchRequest(this.context, request);

        return `Opened "${name}", an unsaved ${request.request.method} ${request.request.url} request. ${OPENED_HINT}`;
      }

      const kind = type ?? 'http';
      if (!REQUEST_KINDS.includes(kind)) {
        throw new Error(`Unknown request type "${kind}". Types: ${REQUEST_KINDS.join(', ')}`);
      }
      const name = await openScratchRequest(this.context, { type: kind });

      return `Opened "${name}", an unsaved empty ${kind} request. ${OPENED_HINT}`;
    });
  }
}
