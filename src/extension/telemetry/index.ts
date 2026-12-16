/**
 * Telemetry in Bruno is an anonymous visit counter, as in the desktop app: one `start` event
 * a day, carrying the properties listed in `setupTelemetry` and nothing else. No usage
 * analytics, no crash logs, nothing about collections, requests or responses.
 *
 * Events go through VS Code's telemetry logger, which holds them back unless the user's
 * `telemetry.telemetryLevel` allows usage data, strips whatever looks like a path, an email
 * or a secret, and echoes each event to the "Extension Telemetry" output channel. Every event
 * and property is declared in `telemetry.json` at the extension root, which is what
 * `code --telemetry` prints.
 */

import * as vscode from 'vscode';
import { PostHog } from 'posthog-node';

// PostHog's US ingestion endpoint, where the desktop app reports; a project in another region is built with POSTHOG_HOST
const DEFAULT_POSTHOG_HOST = 'https://us.i.posthog.com';
const LAST_START_DAY_KEY = 'bruno.telemetry.lastStartDay';
const START_CHECK_INTERVAL_MS = 60 * 60 * 1000;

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
        // An event is rare, so each one is sent as it comes instead of waiting for a batch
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

export function setupTelemetry(context: vscode.ExtensionContext): void {
  const apiKey = process.env.POSTHOG_API_KEY;

  // A development or test host, and a build made without a key, report nothing
  if (!apiKey || context.extensionMode !== vscode.ExtensionMode.Production) {
    return;
  }

  const host = process.env.POSTHOG_HOST || DEFAULT_POSTHOG_HOST;
  const logger = vscode.env.createTelemetryLogger(createPostHogSender(apiKey, host), {
    ignoreBuiltInCommonProperties: true,
    ignoreUnhandledErrors: true,
    additionalCommonProperties: {
      os: process.platform,
      version: context.extension.packageJSON.version,
      vscodeVersion: vscode.version,
      appName: vscode.env.appName
    }
  });

  const trackStart = () => {
    // The day is recorded only when the event is let through, so turning telemetry on later still counts it
    if (!logger.isUsageEnabled || !isEnabledInSettings()) {
      return;
    }

    const today = new Date().toISOString().slice(0, 10);
    if (context.globalState.get<string>(LAST_START_DAY_KEY) === today) {
      return;
    }

    logger.logUsage('start');
    void context.globalState.update(LAST_START_DAY_KEY, today);
  };

  trackStart();
  // A window can stay open for days: the check repeats so each day it is open counts once
  const startCheck = setInterval(trackStart, START_CHECK_INTERVAL_MS);

  context.subscriptions.push(logger, { dispose: () => clearInterval(startCheck) });
}
