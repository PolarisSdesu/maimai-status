import adapter from '@sveltejs/adapter-node';
import { sveltekit } from '@sveltejs/kit/vite';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [
    sveltekit({
      adapter: adapter(),
      preprocess: vitePreprocess(),
      alias: {
        $lib: 'src/lib',
      },
    }),
  ],

  build: {
    target: 'es2023',
    // 将小 SVG 内联为 data URL，减少请求次数
    assetsInlineLimit: 4096,
  },

  dev: {
    sourcemap: {
      css: true,
    },
  },

  server: {
    host: true,
  },
});
