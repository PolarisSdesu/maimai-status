import { initDB } from '$lib/server/db';
import { startPolling, stopPolling } from '$lib/server/poller';

let initialized = false;

function ensureInit() {
  if (!initialized) {
    initDB();
    startPolling();
    initialized = true;
  }
}

// 字体文件请求匹配（.woff2, .woff, .ttf, .otf）
const FONT_EXT = /\.(woff2?|ttf|otf)$/i;

/** @type {import('@sveltejs/kit').Handle} */
export async function handle({ event, resolve }) {
  ensureInit();

  const response = await resolve(event);

  // 字体文件设置长期缓存（文件名含哈希，不可变）
  if (FONT_EXT.test(event.url.pathname)) {
    response.headers.set(
      'Cache-Control',
      'public, max-age=31536000, immutable',
    );
  }

  return response;
}

// ── 优雅关闭 ──
function gracefulShutdown(signal: string) {
  console.log(`[server] 收到 ${signal}，正在关闭...`);
  stopPolling();
  process.exit(0);
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
