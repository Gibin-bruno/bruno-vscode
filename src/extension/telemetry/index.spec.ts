import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import * as vscode from 'vscode';
import declaredTelemetry from '../../../telemetry.json';
import { setupTelemetry, trackCommand, trackUsage, trackUsageOncePerDay } from './index';

const { PostHog, capture, shutdownAsync } = vi.hoisted(() => {
  const capture = vi.fn();
  const shutdownAsync = vi.fn().mockResolvedValue(undefined);
  const PostHog = vi.fn(function () {
    return { capture, shutdownAsync };
  });

  return { PostHog, capture, shutdownAsync };
});

vi.mock('posthog-node', () => ({ PostHog }));

const EVENT_PREFIX = 'bruno-api-client.bruno/';
const COMMON_PROPERTIES = { os: process.platform, version: '6.1.0', vscodeVersion: vscode.version, appName: 'Visual Studio Code' };
const HOUR_MS = 60 * 60 * 1000;

let usageEnabledInEditor: boolean;
let enabledInBrunoSettings: boolean;
let activated: { subscriptions: vscode.Disposable[] }[];

// What VS Code's logger guarantees: the extension id prefixes the event name, the common
// properties are mixed in, and nothing reaches the sender unless usage telemetry is on.
const createTelemetryLogger = vi.fn((sender: vscode.TelemetrySender, options: vscode.TelemetryLoggerOptions) => ({
  get isUsageEnabled() {
    return usageEnabledInEditor;
  },
  logUsage: (eventName: string, data?: Record<string, unknown>) => {
    if (usageEnabledInEditor) {
      sender.sendEventData(EVENT_PREFIX + eventName, { ...data, ...options.additionalCommonProperties });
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
  activated.push(context);

  return context;
};

const deactivate = (context: { subscriptions: vscode.Disposable[] }) => {
  context.subscriptions.splice(0).forEach((subscription) => subscription.dispose());
};

/** The events sent so far, without the common properties every one of them carries. */
const sentEvents = () => capture.mock.calls.map(([{ event, properties }]) => {
  const own = Object.fromEntries(Object.entries(properties).filter(([name]) => !(name in COMMON_PROPERTIES)));

  return [event.slice(EVENT_PREFIX.length), own];
});

describe('telemetry', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-10T09:00:00Z'));
    vi.stubEnv('POSTHOG_API_KEY', 'phc_test');
    vi.clearAllMocks();

    activated = [];
    usageEnabledInEditor = true;
    enabledInBrunoSettings = true;
    Object.assign(vscode.env, { createTelemetryLogger, machineId: 'anonymous-machine-id', appName: 'Visual Studio Code' });
    vi.mocked(vscode.workspace.getConfiguration).mockImplementation(((section: string) => ({
      get: (key: string, fallback: unknown) => (section === 'bruno.telemetry' && key === 'enabled' ? enabledInBrunoSettings : fallback)
    })) as never);
  });

  afterEach(() => {
    activated.forEach(deactivate);
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  test('reports one start a day, under the anonymous machine id', () => {
    const globalState = createGlobalState();

    activate({ globalState });

    expect(PostHog).toHaveBeenCalledWith('phc_test', expect.objectContaining({ host: 'https://us.i.posthog.com' }));
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith({ distinctId: 'anonymous-machine-id', event: `${EVENT_PREFIX}start`, properties: COMMON_PROPERTIES });

    // A second window on the same day, then a window staying open past midnight
    deactivate(activated[0]);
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

  test('reports where a command was run from', () => {
    activate();
    capture.mockClear();

    trackCommand('bruno.sidebar.createCollection', undefined);
    trackCommand('bruno.sidebar.createCollection', { invokedFrom: 'title' });
    trackCommand('bruno.sidebar.createCollection', { invokedFrom: 'welcome' });
    trackCommand('bruno.sidebar.rename', { invokedFrom: 'keybinding' });
    trackCommand('bruno.openPreferences', { invokedFrom: 'statusBar' });
    trackCommand('bruno.openGlobalEnvironments', { invokedFrom: 'webview' });
    // A context menu or an inline button passes the tree row
    trackCommand('bruno.sidebar.rename', { label: 'Get users', collection: { source: 'workspace' } });

    expect(sentEvents()).toEqual([
      ['command', { command: 'bruno.sidebar.createCollection', source: 'palette' }],
      ['command', { command: 'bruno.sidebar.createCollection', source: 'title' }],
      ['command', { command: 'bruno.sidebar.createCollection', source: 'welcome' }],
      ['command', { command: 'bruno.sidebar.rename', source: 'keybinding' }],
      ['command', { command: 'bruno.openPreferences', source: 'statusBar' }],
      ['command', { command: 'bruno.openGlobalEnvironments', source: 'webview' }],
      ['command', { command: 'bruno.sidebar.rename', source: 'item' }]
    ]);
  });

  test('a source the extension does not define is never reported as one', () => {
    activate();
    capture.mockClear();

    // A command link can be written by anyone, with any argument
    trackCommand('bruno.sidebar.createCollection', { invokedFrom: '/Users/someone/secret-project' });

    expect(sentEvents()).toEqual([['command', { command: 'bruno.sidebar.createCollection', source: 'item' }]]);
  });

  test('reports a once-a-day event the first time it happens that day, in any window', () => {
    const globalState = createGlobalState();
    activate({ globalState });
    capture.mockClear();

    trackUsageOncePerDay('sidebar_shown');
    trackUsageOncePerDay('sidebar_shown');
    deactivate(activated[0]);
    activate({ globalState });
    trackUsageOncePerDay('sidebar_shown');
    expect(sentEvents()).toEqual([['sidebar_shown', {}]]);

    vi.setSystemTime(new Date('2026-03-11T09:00:00Z'));
    trackUsageOncePerDay('sidebar_shown');
    expect(sentEvents().filter(([event]) => event === 'sidebar_shown')).toHaveLength(2);
  });

  test('telemetry.json declares exactly the events and properties that are sent', () => {
    activate();
    trackUsageOncePerDay('sidebar_shown');
    trackCommand('bruno.sidebar.search', undefined);
    trackUsage('collection_created', { format: 'bru' });
    trackUsage('collection_imported', { source: 'postman' });
    trackUsage('collection_opened');

    const isProperty = ([, declaration]: [string, unknown]) => typeof declaration === 'object';
    const declaredEvents = Object.entries(declaredTelemetry.events).map(([event, declaration]) => [
      event.slice(EVENT_PREFIX.length),
      Object.entries(declaration).filter(isProperty).map(([name]) => name).sort()
    ]);
    const declaredCommon = Object.keys(declaredTelemetry.commonProperties).filter((name) => name !== 'distinct_id').sort();

    expect(sentEvents().map(([event, own]) => [event, Object.keys(own).sort()])).toEqual(declaredEvents);
    expect(Object.keys(COMMON_PROPERTIES).sort()).toEqual(declaredCommon);
  });

  test('sends nothing while the editor does not allow usage telemetry, and reports once it does', () => {
    usageEnabledInEditor = false;

    activate();
    trackCommand('bruno.sidebar.search', undefined);
    trackUsageOncePerDay('sidebar_shown');
    vi.advanceTimersByTime(HOUR_MS);

    expect(PostHog).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();

    usageEnabledInEditor = true;
    trackUsageOncePerDay('sidebar_shown');
    vi.advanceTimersByTime(HOUR_MS);

    expect(sentEvents()).toEqual([['sidebar_shown', {}], ['start', {}]]);
  });

  test('sends nothing while bruno.telemetry.enabled is off, and reports once it is on', () => {
    enabledInBrunoSettings = false;

    activate();
    trackCommand('bruno.sidebar.search', undefined);
    trackUsageOncePerDay('sidebar_shown');
    vi.advanceTimersByTime(HOUR_MS);

    expect(PostHog).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();

    enabledInBrunoSettings = true;
    trackUsageOncePerDay('sidebar_shown');
    vi.advanceTimersByTime(HOUR_MS);

    expect(sentEvents()).toEqual([['sidebar_shown', {}], ['start', {}]]);
  });

  test('a development host, a test host and a build without a key set nothing up', () => {
    const development = activate({ extensionMode: vscode.ExtensionMode.Development });
    const tests = activate({ extensionMode: vscode.ExtensionMode.Test });
    vi.stubEnv('POSTHOG_API_KEY', '');
    const withoutKey = activate();
    trackCommand('bruno.sidebar.search', undefined);
    trackUsage('collection_opened');
    trackUsageOncePerDay('sidebar_shown');
    vi.advanceTimersByTime(24 * HOUR_MS);

    expect(createTelemetryLogger).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    expect([development, tests, withoutKey].flatMap((context) => context.subscriptions)).toEqual([]);
  });

  test('deactivation flushes what is pending and stops reporting', () => {
    const context = activate();

    deactivate(context);
    trackCommand('bruno.sidebar.search', undefined);
    vi.advanceTimersByTime(48 * HOUR_MS);

    expect(shutdownAsync).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledTimes(1);
  });
});
