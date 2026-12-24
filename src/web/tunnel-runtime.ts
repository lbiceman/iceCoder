/**
 * Production always starts with inert adapters. The source-only dev entry
 * installs the real provider before loading the server (ES module live bindings).
 */
import * as metrics from './tunnel-stubs/quicktunnel-url.js';
import * as watcher from './tunnel-stubs/tunnel-ready-watcher.js';
import * as launcher from './tunnel-stubs/cloudflared-tunnel.js';

type TunnelProvider = typeof metrics & typeof watcher & typeof launcher;
const defaults: TunnelProvider = { ...metrics, ...watcher, ...launcher };

export let {
  fetchQuickTunnelPublicUrl,
  resolveQuickTunnelMetricsUrl,
  resolveTunnelMetricsListenAddress,
  startTunnelReadyWatcher,
  startTunnel,
} = defaults;

export function installTunnelProvider(provider: TunnelProvider): void {
  ({
    fetchQuickTunnelPublicUrl,
    resolveQuickTunnelMetricsUrl,
    resolveTunnelMetricsListenAddress,
    startTunnelReadyWatcher,
    startTunnel,
  } = provider);
}
