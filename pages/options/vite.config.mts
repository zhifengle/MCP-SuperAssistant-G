import { resolve } from 'node:path';
import { withPageConfig } from '@extension/vite-config';
import { DIST_DIR_NAME } from '@extension/env';
import tailwindcss from 'tailwindcss';
import autoprefixer from 'autoprefixer';

const rootDir = resolve(import.meta.dirname);
const srcDir = resolve(rootDir, 'src');

export default withPageConfig({
  envDir: resolve(rootDir, '..', '..'),
  envPrefix: ['VITE_', 'CEB_'],
  resolve: {
    alias: {
      '@src': srcDir,
    },
  },
  build: {
    outDir: resolve(rootDir, '..', '..', DIST_DIR_NAME, 'options'),
    rollupOptions: {
      input: resolve(rootDir, 'index.html'),
    },
  },
  css: {
    postcss: {
      plugins: [tailwindcss, autoprefixer],
    },
  },
});
