import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { triggerPollNow } from '$lib/server/poller';

// ── 简易速率限制 ──
const RATE_LIMIT_WINDOW = 60_000; // 1 分钟窗口
const RATE_LIMIT_MAX = 3; // 每窗口最多 3 次请求
const requestTimestamps: number[] = [];

function isRateLimited(): boolean {
  const now = Date.now();
  while (requestTimestamps.length > 0 && now - requestTimestamps[0] > RATE_LIMIT_WINDOW) {
    requestTimestamps.shift();
  }
  if (requestTimestamps.length >= RATE_LIMIT_MAX) {
    return true;
  }
  requestTimestamps.push(now);
  return false;
}

export const POST: RequestHandler = async ({ request }) => {
  const secret = process.env.TRIGGER_POLL_SECRET;
  if (secret) {
    const auth = request.headers.get('authorization');
    if (auth !== `Bearer ${secret}`) {
      return json({ ok: false, error: 'Unauthorized' }, { status: 401 });
    }
  }

  if (isRateLimited()) {
    return json({ ok: false, error: '请求过于频繁，请稍后再试' }, { status: 429 });
  }

  try {
    const result = await triggerPollNow(1);
    return json({ ok: true, ...result });
  } catch (err) {
    console.error('[trigger-poll] 失败:', err instanceof Error ? err.message : err);
    return json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  }
};
