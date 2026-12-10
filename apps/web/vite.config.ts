import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { compile } from 'tailwindcss';
import { defineConfig, type Plugin, type PluginOption } from 'vite';

type OxideModule = {
  Scanner: new (opts: {
    sources: { base: string; pattern: string; negated: boolean }[];
  }) => {
    scanFiles(input: { content: string; extension: string }[]): string[];
  };
};

async function collectSourceFiles(
  srcDir: string,
  indexHtml: string,
): Promise<{ content: string; extension: string }[]> {
  const entries = await fs.readdir(srcDir, { withFileTypes: true, recursive: true });
  const files: { content: string; extension: string }[] = [
    { content: await fs.readFile(indexHtml, 'utf8'), extension: 'html' },
  ];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).slice(1);
    if (ext !== 'ts' && ext !== 'tsx') continue;
    const fullPath = path.join(entry.parentPath, entry.name);
    files.push({ content: await fs.readFile(fullPath, 'utf8'), extension: ext });
  }
  return files;
}

/**
 * Fallback when `@tailwindcss/vite` cannot load `lightningcss`'s native `.node` addon
 * (e.g. Windows Application Control blocking unsigned `.node` binaries). Uses
 * `tailwindcss` + `@tailwindcss/oxide`'s WASI `scanFiles` directly without `lightningcss`.
 */
function createTailwindFallbackPlugin(): Plugin {
  const require = createRequire(import.meta.url);
  const tailwindPkgDir = path.dirname(require.resolve('tailwindcss/package.json'));
  const tailwindRequire = createRequire(path.join(tailwindPkgDir, 'package.json'));
  const { Scanner } = tailwindRequire('@tailwindcss/oxide') as OxideModule;
  const webRoot = path.dirname(fileURLToPath(import.meta.url));
  const srcDir = path.join(webRoot, 'src');
  const indexHtml = path.join(webRoot, 'index.html');

  const loadStylesheet = async (id: string, base: string) => {
    const filePath =
      id === 'tailwindcss'
        ? path.join(tailwindPkgDir, 'index.css')
        : id.startsWith('tailwindcss/')
          ? path.join(tailwindPkgDir, `${id.slice('tailwindcss/'.length).replace(/\.css$/, '')}.css`)
          : path.resolve(base, id);
    const content = await fs.readFile(filePath, 'utf8');
    return { path: filePath, base: path.dirname(filePath), content };
  };

  return {
    name: 'babelbridge:tailwindcss-fallback',
    enforce: 'pre',
    async transform(code, id) {
      const cleanId = id.split('?', 1)[0] ?? id;
      if (!cleanId.endsWith('.css') || /[?&](raw|url)\b/.test(id)) return null;

      const compiled = await compile(code, {
        base: path.dirname(cleanId),
        from: cleanId,
        loadStylesheet,
      });
      const scanner = new Scanner({ sources: [] });
      const candidates = scanner.scanFiles(await collectSourceFiles(srcDir, indexHtml));
      const output = compiled.build(candidates);
      return { code: output, map: null };
    },
  };
}

async function resolveTailwindPlugin(): Promise<PluginOption> {
  try {
    const mod = await import('@tailwindcss/vite');
    return mod.default();
  } catch {
    return createTailwindFallbackPlugin();
  }
}

// The proxy keeps the browser on one origin in development, so there is no CORS
// story to debug locally. Production serves both from the same origin (09-DEVOPS §4).
export default defineConfig(async () => ({
  plugins: [react(), await resolveTailwindPlugin()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: {
      '/healthz': 'http://127.0.0.1:3001',
      '/readyz': 'http://127.0.0.1:3001',
      '/api': 'http://127.0.0.1:3001',
      // Without `ws`, the handshake reaches Vite and never the socket server.
      '/socket.io': { target: 'http://127.0.0.1:3001', ws: true },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
  },
}));
