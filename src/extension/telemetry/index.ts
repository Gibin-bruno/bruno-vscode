/**
 * Telemetry in Bruno is anonymous usage data: a visit counter (one `start` event a day, as in
 * the desktop app), which commands are run and where they are run from, and whether collections
 * are created, imported or opened. An event carries identifiers the extension itself defines (a
 * command id, a file format) and never anything the user typed, a name, a path, or anything from
 * a collection, request or response. No crash logs.
 *
 * Events go through VS Code's telemetry logger, which holds them back unless the user's
 * `telemetry.telemetryLevel` allows usage data, strips whatever looks like a path, an email
 * or a secret, and writes each event to the extension host's telemetry log. Every event and
 * property is declared in `telemetry.json` at the extension root, which is what
 * `code --telemetry` prints.
 */

import * as vscode from 'vscode';
import { PostHog } from 'posthog-node';

// PostHog's US ingestion endpoint, where the desktop app reports; a project in another region is built with POSTHOG_HOST
const DEFAULT_POSTHOG_HOST = 'https://us.i.posthog.com';
const LAST_DAY_KEY_PREFIX = 'bruno.telemetry.lastDay.';
const START_CHECK_INTERVAL_MS = 60 * 60 * 1000;

const COMMAND_SOURCES = ['palette', 'title', 'item', 'keybinding', 'welcome', 'statusBar', 'webview'] as const;

/**
 * Where a command was run from. VS Code does not tell a handler, so a caller that is known says
 * so in the command's argument: `package.json` for a keybinding or a welcome link, the status
 * bar item, a webview's message handler. A view's title button has a command id of its own.
 */
export type CommandSource = typeof COMMAND_SOURCES[number];
export interface CommandSourceArg {
  invokedFrom: CommandSource;
}

export const isCommandSourceArg = (arg: unknown): arg is CommandSourceArg => {
  return typeof arg === 'object' && arg !== null && COMMAND_SOURCES.includes((arg as CommandSourceArg).invokedFrom);
};

let logger: vscode.TelemetryLogger | undefined;
let globalState: vscode.Memento | undefined;

const isEnabledInSettings = (): boolean => {
  return vscode.workspace.getConfiguration('bruno.telemetry').get<boolean>('enabled', true);
};

/**
 * The logger's way out to PostHog. Only the logger calls it: the telemetry level check and the
 * data cleaning happen there.
 */
function createPostHogSender(apiKey: string, host: string): vscode.TelemetrySender {
  let client: PostHog | undefined;

  return {
    sendEventData: (eventName, data) => {
      if (!isEnabledInSettings()) {
        return;
      }

      if (!client) {
        // Events are rare, so each one is sent as it comes instead of waiting for a batch
        client = new PostHog(apiKey, { host, flushAt: 1 });
      }

      // machineId is the anonymous id VS Code generates for telemetry
      client.capture({ distinctId: vscode.env.machineId, event: eventName, properties: data });
    },
    sendErrorData: () => {},
    flush: async () => {
      if (client) {
        await client.shutdownAsync();
      }
    }
  };
}

/**
 * Report something the user did. `data` holds only values the extension defines.
 * Does nothing in a build or a host that does not report.
 */
export function trackUsage(eventName: string, data?: Record<string, string>): void {
  if (logger) {
    logger.logUsage(eventName, data);
  }
}

/** Report an event the first time it happens on a day, for counting the days something is used. */
export function trackUsageOncePerDay(eventName: string): void {
  // The day is recorded only when the event is let through, so turning telemetry on later still counts it
  if (!logger || !globalState || !logger.isUsageEnabled || !isEnabledInSettings()) {
    return;
  }

  const today = new Date().toISOString().slice(0, 10);
  if (globalState.get<string>(LAST_DAY_KEY_PREFIX + eventName) === today) {
    return;
  }

  logger.logUsage(eventName);
  void globalState.update(LAST_DAY_KEY_PREFIX + eventName, today);
}

/**
 * Report a command run by the user. `arg` is the command's first argument: a source the caller
 * stated, the tree row of a context menu or inline button, or nothing from the command palette.
 */
export function trackCommand(command: string, arg: unknown): void {
  let source: CommandSource = 'palette';
  if (isCommandSourceArg(arg)) {
    source = arg.invokedFrom;
  } else if (arg !== undefined && arg !== null) {
    source = 'item';
  }

  trackUsage('command', { command, source });
}

export function setupTelemetry(context: vscode.ExtensionContext): void {
  const apiKey = process.env.POSTHOG_API_KEY;

  // A development or test host, and a build made without a key, report nothing
  if (!apiKey || context.extensionMode !== vscode.ExtensionMode.Production) {
    return;
  }

  const host = process.env.POSTHOG_HOST || DEFAULT_POSTHOG_HOST;
  const telemetryLogger = vscode.env.createTelemetryLogger(createPostHogSender(apiKey, host), {
    ignoreBuiltInCommonProperties: true,
    ignoreUnhandledErrors: true,
    additionalCommonProperties: {
      os: process.platform,
      version: context.extension.packageJSON.version,
      vscodeVersion: vscode.version,
      appName: vscode.env.appName
    }
  });
  logger = telemetryLogger;
  globalState = context.globalState;

  trackUsageOncePerDay('start');
  // A window can stay open for days: the check repeats so each day it is open counts once
  const startCheck = setInterval(() => trackUsageOncePerDay('start'), START_CHECK_INTERVAL_MS);

  context.subscriptions.push({
    dispose: () => {
      clearInterval(startCheck);
      logger = undefined;
      globalState = undefined;
      telemetryLogger.dispose();
    }
  });
}
