import { installTunnelProvider } from '../../web/tunnel-runtime.js';
import * as metrics from './quicktunnel-url.js';
import * as watcher from './tunnel-ready-watcher.js';
import * as launcher from './cloudflared-tunnel.js';

installTunnelProvider({ ...metrics, ...watcher, ...launcher });
