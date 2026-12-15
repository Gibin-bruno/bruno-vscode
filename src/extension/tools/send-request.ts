import * as vscode from 'vscode';

import { handleInvoke } from '../ipc/handlers';
import { globalEnvironmentsStore } from '../store/global-environments';
import { findItemInCollectionByPathname } from '../utils/collection';
import { posixifyPath } from '../utils/filesystem';
import type { NativeSidebarViewProvider } from '../views/NativeSidebarViewProvider';
import {
  findCollection,
  findInCollection,
  loadCollection,
  onIpcEvent,
  pickEnvironment,
  relativePath,
  runTool,
  type EnvironmentVariable,
  type LoadedItem
} from './shared';

interface SendRequestInput {
  collection: string;
  path: string;
  environment?: string;
}

interface ResultEntry {
  status?: string;
  passed?: boolean;
  lhsExpr?: string;
  rhsExpr?: string;
  description?: string;
  error?: string;
}

interface SendResult {
  status?: number | string;
  statusText?: string;
  headers?: Record<string, unknown>;
  data?: unknown;
  size?: number;
  duration?: number;
  error?: string;
  isError?: boolean;
}

/** Copilot caps tool results itself; this keeps one response from eating the whole budget. */
export const MAX_BODY_CHARS = 20000;
const NO_ENVIRONMENT_HINT = 'No environment was selected for this collection in the Bruno editor, so environment variables stayed unresolved. Pass "environment" to pick one.';

export function formatBody(data: unknown): { body: string; truncated: boolean } {
  if (data === undefined || data === null) {
    return { body: '', truncated: false };
  }
  const text = typeof data === 'string' ? data : JSON.stringify(data, null, 1);
  if (text.length <= MAX_BODY_CHARS) {
    return { body: text, truncated: false };
  }
  return { body: `${text.slice(0, MAX_BODY_CHARS)}… [truncated, ${text.length} characters in all]`, truncated: true };
}

export function failedAssertions(results: ResultEntry[]): string[] {
  return results
    .filter((result) => result.status === 'fail')
    .map((result) => `${result.lhsExpr}: ${result.rhsExpr}${result.error ? ` (${result.error})` : ''}`);
}

export function failedTests(results: ResultEntry[]): string[] {
  return results
    .filter((result) => result.status === 'fail' || result.passed === false)
    .map((result) => `${result.description}: ${result.error ?? 'failed'}`);
}

/** Values the run knows to be secrets are replaced wherever they show up, as the Bruno CLI does. */
export function scrubSecrets(text: string, secrets: string[]): string {
  let scrubbed = text;
  for (const secret of secrets) {
    scrubbed = scrubbed.split(secret).join('<redacted>');
  }
  return scrubbed;
}

function secretValues(variables: EnvironmentVariable[] | undefined): string[] {
  return (variables ?? [])
    .filter((variable) => variable.secret && variable.enabled !== false && typeof variable.value === 'string' && variable.value.length >= 4)
    .map((variable) => variable.value as string);
}

/** Sends one request through the editor's runtime: scripts, tests, assertions, secrets, OAuth2 and cookies included. */
export class SendRequestTool implements vscode.LanguageModelTool<SendRequestInput> {
  constructor(private readonly sidebar: NativeSidebarViewProvider) {}

  prepareInvocation(options: vscode.LanguageModelToolInvocationPrepareOptions<SendRequestInput>): vscode.PreparedToolInvocation {
    const { collection, path: requestPath, environment } = options.input;
    const suffix = environment ? ` with environment **${environment}**` : '';
    return {
      invocationMessage: `Sending ${requestPath} from ${collection}`,
      confirmationMessages: {
        title: 'Send Bruno request',
        message: new vscode.MarkdownString(`Send **${requestPath}** from collection **${collection}**${suffix}?`)
      }
    };
  }

  invoke(options: vscode.LanguageModelToolInvocationOptions<SendRequestInput>, token: vscode.CancellationToken): Promise<vscode.LanguageModelToolResult> {
    return runTool(async () => {
      const collection = await findCollection(this.sidebar, options.input.collection);
      const uri = await findInCollection(collection, options.input.path, 'request');
      const loaded = await loadCollection(collection, uri);

      const item = findItemInCollectionByPathname(loaded as never, posixifyPath(uri.fsPath)) as unknown as LoadedItem | undefined;
      if (!item) {
        throw new Error(`Could not load "${relativePath(collection, uri)}"`);
      }
      if (item.error) {
        throw new Error(`"${relativePath(collection, uri)}" could not be parsed: ${item.error.message ?? 'unknown error'}`);
      }
      if (item.type !== 'http-request' && item.type !== 'graphql-request') {
        throw new Error(`"${relativePath(collection, uri)}" is a ${item.type}; only HTTP and GraphQL requests can be sent here`);
      }

      const environment = pickEnvironment(collection, loaded, options.input.environment);
      const activeGlobalUid = globalEnvironmentsStore.getActiveGlobalEnvironmentUid();
      const activeGlobal = globalEnvironmentsStore.getGlobalEnvironments().find((candidate) => candidate.uid === activeGlobalUid);
      const secrets = [...secretValues(environment?.variables), ...secretValues(activeGlobal?.variables as EnvironmentVariable[])];

      let cancelTokenUid: string | undefined;
      let assertions: ResultEntry[] = [];
      let tests: ResultEntry[] = [];
      // The per-request events stay here: a Bruno editor showing this request would switch to
      // its loading state on request-queued and never leave it, since it takes the response from
      // its own send call rather than from an event.
      const subscription = onIpcEvent((channel, args) => {
        const payload = args[0] as { type?: string; itemUid?: string; cancelTokenUid?: string; results?: ResultEntry[] };
        if (payload?.itemUid !== item.uid) {
          return false;
        }
        if (channel === 'main:run-request-event') {
          if (payload.type === 'request-queued') {
            cancelTokenUid = payload.cancelTokenUid;
          }
          return true;
        }
        if (channel === 'main:assertion-results') {
          assertions = payload.results ?? [];
          return true;
        }
        if (channel === 'main:test-results') {
          tests = payload.results ?? [];
          return true;
        }
        return false;
      });
      const cancellation = token.onCancellationRequested(() => {
        if (cancelTokenUid) {
          void handleInvoke('cancel-http-request', [cancelTokenUid]);
        }
      });

      let result: SendResult;
      try {
        result = await handleInvoke('send-http-request', [item, loaded, environment]) as SendResult;
      } finally {
        cancellation.dispose();
        subscription.dispose();
      }

      const request = item.request ?? {};
      const { body, truncated } = formatBody(result.data);
      const output = {
        request: { name: item.name, method: request.method, url: request.url },
        environment: environment?.name ?? null,
        environmentHint: environment ? undefined : NO_ENVIRONMENT_HINT,
        error: result.error,
        status: result.status,
        statusText: result.statusText,
        durationMs: result.duration,
        sizeBytes: result.size,
        headers: result.headers ?? {},
        body,
        bodyTruncated: truncated || undefined,
        assertions: { total: assertions.length, failed: failedAssertions(assertions) },
        tests: { total: tests.length, failed: failedTests(tests) }
      };
      return scrubSecrets(JSON.stringify(output, null, 1), secrets);
    });
  }
}
