/**
 * Telemetry hook - a no-op in the VS Code extension
 * Telemetry is sent by the extension host (src/extension/telemetry), never from a webview.
 */

const useTelemetry = (_props: { version?: string }) => {
  // No-op: the extension host owns telemetry
};

export default useTelemetry;
