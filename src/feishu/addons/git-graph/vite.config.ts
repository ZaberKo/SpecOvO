import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(__dirname, '../../../../dist/addons/feishu-git-graph');

/**
 * Escapes raw `</script` and `</style` sequences inside emitted JS/CSS bundle chunks so
 * the minified output can be safely inlined into single-file Feishu `<html5-block>` HTML
 * documents without ever prematurely closing `<script>` or `<style>` tags.
 */
function safeInlineHtmlPlugin() {
  return {
    name: 'specovo-safe-inline-html',
    generateBundle(
      _options: unknown,
      bundle: Record<string, { type: string; code?: string; source?: string | Uint8Array }>,
    ) {
      for (const item of Object.values(bundle)) {
        if (item.type === 'chunk' && typeof item.code === 'string') {
          item.code = item.code.replace(/<\/(script)/gi, '<\\/$1');
        } else if (item.type === 'asset' && typeof item.source === 'string') {
          item.source = item.source.replace(/<\/(style)/gi, '<\\/$1');
        }
      }
    },
  };
}

export default defineConfig(({ command }) => ({
  root: __dirname,
  base: './',
  define: {
    __SPECOVO_INCLUDE_DEMO__: JSON.stringify(command === 'serve'),
  },
  plugins: [
    tailwindcss(),
    svelte({
      configFile: false,
      compilerOptions: {
        runes: true,
      },
    }),
    safeInlineHtmlPlugin(),
  ],
  server: {
    host: '127.0.0.1',
    port: 5173,
    open: '?demo=1',
  },
  build:
    command === 'build'
      ? {
          outDir,
          emptyOutDir: true,
          cssCodeSplit: false,
          sourcemap: false,
          minify: true,
          target: 'es2022',
          assetsInlineLimit: 0,
          rollupOptions: {
            input: path.resolve(__dirname, 'main.ts'),
            output: {
              format: 'iife',
              name: 'SpecOvOGitGraphBoard',
              entryFileNames: 'app.js',
              assetFileNames: (assetInfo) => {
                const names = assetInfo.names ?? [];
                const isCss =
                  names.some((n) => n.endsWith('.css')) ||
                  Boolean(assetInfo.name && assetInfo.name.endsWith('.css'));
                return isCss ? 'styles.css' : 'assets/[name][extname]';
              },
            },
          },
        }
      : undefined,
}));
