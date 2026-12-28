import fs from 'node:fs';
import { defineConfig } from 'vite';
import path from 'path';

const apiPort = Number(process.env.PORT) || 1024;
const vitePort = Number(process.env.VITE_PORT) || 1025;
const repoRoot = __dirname;
const publicRoot = path.resolve(repoRoot, 'src/public');

function copyDirSync(src: string, dst: string) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirSync(from, to);
    else fs.copyFileSync(from, to);
  }
}

export default defineConfig({
  root: publicRoot,
  plugins: [
    {
      name: 'icecoder-favicon-ico',
      configureServer(server) {
        server.middlewares.use((req, _res, next) => {
          const url = req.url?.split('?')[0];
          if (url === '/favicon.ico') {
            const icoPath = path.join(publicRoot, 'favicon.ico');
            req.url = fs.existsSync(icoPath) ? '/favicon.ico' : '/icons/favicon.svg';
          }
          next();
        });
      },
    },
    {
      name: 'icecoder-copy-static-assets',
      apply: 'build',
      writeBundle(options) {
        if (!options.dir) return;
        const distPublic = options.dir;
        const iconsSrc = path.join(publicRoot, 'icons');
        if (fs.existsSync(iconsSrc)) {
          copyDirSync(iconsSrc, path.join(distPublic, 'icons'));
        }
        const indexPath = path.join(distPublic, 'index.html');
        if (fs.existsSync(indexPath)) {
          let html = fs.readFileSync(indexPath, 'utf8');
          html = html.replace(
            /<link rel="icon" href="\/assets\/favicon-[^"]+\.svg[^"]*" type="image\/svg\+xml">/,
            '<link rel="icon" href="/icons/favicon.svg?v=20260915r2" type="image/svg+xml">',
          );
          fs.writeFileSync(indexPath, html);
        }
      },
    },
  ],
  build: {
    outDir: path.resolve(__dirname, 'dist/public'),
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'locale', test: /[\\/]js[\\/]i18n\.ts$/, priority: 3 },
            { name: 'chat-foundation', test: /[\\/]js[\\/](?:window-chrome|icon|notification|modal|menu|diff-viewer|etl-prefs|model-names|config-[\w-]+|session-pet|chat-(?:websocket|session|session-store|session-sidebar|markdown|ui|image-preview))\.[jt]s$/, priority: 2 },
          ],
        },
      },
    },
  },
  server: {
    host: true,
    port: vitePort,
    // 将 API 请求代理到 Express 后端（PORT / VITE_PORT 可覆盖，开发不锁死端口）
    proxy: {
      '/api/config/data-directory': {
        target: `http://localhost:${apiPort}`,
        changeOrigin: false,
      },
      '/api/workspace/': {
        target: `http://localhost:${apiPort}`,
        changeOrigin: false,
        ws: true,
      },
      '/api': {
        target: `http://localhost:${apiPort}`,
        changeOrigin: true,
        ws: true,
      },
    },
  },
});
