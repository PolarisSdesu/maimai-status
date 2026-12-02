import type { Handle } from '@sveltejs/kit/hooks';
import { closeDB, initDB } from '$lib/server/db';
import { startPolling, stopPolling } from '$lib/server/poller';

let initialized = false;

function ensureInit() {
  if (!initialized) {
    initDB();
    startPolling();
    initialized = true;
  }
}

export const handle: Handle = async ({ event, resolve }) => {
  ensureInit();

  const response = await resolve(event);

  // 仅对 Vite 内容哈希产物（/_app/immutable/）设置长期不可变缓存
  if (event.url.pathname.startsWith('/_app/immutable/')) {
    response.headers.set('Cache-Control', 'public, max-age=31536000, immutable');
  }

  return response;
};

// ── 优雅关闭 ──
function gracefulShutdown(signal: string) {
  console.log(`[server] 收到 ${signal}，正在关闭...`);
  stopPolling();
  closeDB();
  process.exit(0);
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
