import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import * as vscode from 'vscode';
import declaredTelemetry from '../../../telemetry.json';
import { setupTelemetry } from './index';

const { PostHog, capture, shutdownAsync } = vi.hoisted(() => {
  const capture = vi.fn();
  const shutdownAsync = vi.fn().mockResolvedValue(undefined);
  const PostHog = vi.fn(function () {
    return { capture, shutdownAsync };
  });

  return { PostHog, capture, shutdownAsync };
});

vi.mock('posthog-node', () => ({ PostHog }));

const START_EVENT = 'bruno-api-client.bruno/start';
const HOUR_MS = 60 * 60 * 1000;

let usageEnabledInEditor: boolean;
let enabledInBrunoSettings: boolean;

// What VS Code's logger guarantees: the extension id prefixes the event name, the common
// properties are mixed in, and nothing reaches the sender unless usage telemetry is on.
const createTelemetryLogger = vi.fn((sender: vscode.TelemetrySender, options: vscode.TelemetryLoggerOptions) => ({
  get isUsageEnabled() {
    return usageEnabledInEditor;
  },
  logUsage: (eventName: string, data?: Record<string, unknown>) => {
    if (usageEnabledInEditor) {
      sender.sendEventData(`bruno-api-client.bruno/${eventName}`, { ...data, ...options.additionalCommonProperties });
    }
  },
  dispose: () => sender.flush()
}));

const createGlobalState = () => {
  const values = new Map<string, unknown>();

  return {
    get: (key: string) => values.get(key),
    update: async (key: string, value: unknown) => {
      values.set(key, value);
    }
  };
};

// One call is one window activating the extension; windows share the global state
const activate = ({ extensionMode = vscode.ExtensionMode.Production, globalState = createGlobalState() } = {}) => {
  const context = {
    extensionMode,
    extension: { packageJSON: { version: '6.1.0' } },
    globalState,
    subscriptions: [] as vscode.Disposable[]
  };
  setupTelemetry(context as never);

  return context;
};

describe('telemetry', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-10T09:00:00Z'));
    vi.stubEnv('POSTHOG_API_KEY', 'phc_test');
    vi.clearAllMocks();

    usageEnabledInEditor = true;
    enabledInBrunoSettings = true;
    Object.assign(vscode.env, { createTelemetryLogger, machineId: 'anonymous-machine-id', appName: 'Visual Studio Code' });
    vi.mocked(vscode.workspace.getConfiguration).mockImplementation(((section: string) => ({
      get: (key: string, fallback: unknown) => (section === 'bruno.telemetry' && key === 'enabled' ? enabledInBrunoSettings : fallback)
    })) as never);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  test('reports one start a day, under the anonymous machine id', () => {
    const globalState = createGlobalState();

    activate({ globalState });

    expect(PostHog).toHaveBeenCalledWith('phc_test', expect.objectContaining({ host: 'https://us.i.posthog.com' }));
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith({
      distinctId: 'anonymous-machine-id',
      event: START_EVENT,
      properties: { os: process.platform, version: '6.1.0', vscodeVersion: vscode.version, appName: 'Visual Studio Code' }
    });

    // A second window on the same day, then both windows staying open past midnight
    activate({ globalState });
    vi.advanceTimersByTime(HOUR_MS);
    expect(capture).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(24 * HOUR_MS);
    expect(capture).toHaveBeenCalledTimes(2);
  });

  test('reports to the host the build was given', () => {
    vi.stubEnv('POSTHOG_HOST', 'https://eu.i.posthog.com');

    activate();

    expect(PostHog).toHaveBeenCalledWith('phc_test', expect.objectContaining({ host: 'https://eu.i.posthog.com' }));
  });

  test('telemetry.json declares exactly the event and properties that are sent', () => {
    activate();

    const { event, properties } = capture.mock.calls[0][0];
    const declaredEvent = declaredTelemetry.events[event as typeof START_EVENT];
    const declaredProperties = Object.keys(declaredEvent).filter((name) => typeof declaredEvent[name as keyof typeof declaredEvent] === 'object');

    expect(Object.keys(properties).sort()).toEqual(declaredProperties.sort());
  });

  test('sends nothing while the editor does not allow usage telemetry, and reports once it does', () => {
    usageEnabledInEditor = false;

    activate();
    vi.advanceTimersByTime(HOUR_MS);

    expect(PostHog).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();

    usageEnabledInEditor = true;
    vi.advanceTimersByTime(HOUR_MS);

    expect(capture).toHaveBeenCalledTimes(1);
  });

  test('sends nothing while bruno.telemetry.enabled is off, and reports once it is on', () => {
    enabledInBrunoSettings = false;

    activate();
    vi.advanceTimersByTime(HOUR_MS);

    expect(PostHog).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();

    enabledInBrunoSettings = true;
    vi.advanceTimersByTime(HOUR_MS);

    expect(capture).toHaveBeenCalledTimes(1);
  });

  test('an event logged while bruno.telemetry.enabled is off never reaches PostHog', () => {
    activate();
    const [sender] = createTelemetryLogger.mock.calls[0];

    enabledInBrunoSettings = false;
    sender.sendEventData(START_EVENT, {});

    expect(capture).toHaveBeenCalledTimes(1);
  });

  test('a development host, a test host and a build without a key set nothing up', () => {
    const development = activate({ extensionMode: vscode.ExtensionMode.Development });
    const tests = activate({ extensionMode: vscode.ExtensionMode.Test });
    vi.stubEnv('POSTHOG_API_KEY', '');
    const withoutKey = activate();
    vi.advanceTimersByTime(24 * HOUR_MS);

    expect(createTelemetryLogger).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    expect([development, tests, withoutKey].flatMap((context) => context.subscriptions)).toEqual([]);
  });

  test('deactivation flushes what is pending and stops the daily check', () => {
    const context = activate();

    context.subscriptions.forEach((subscription) => subscription.dispose());
    vi.advanceTimersByTime(48 * HOUR_MS);

    expect(shutdownAsync).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledTimes(1);
  });
});
