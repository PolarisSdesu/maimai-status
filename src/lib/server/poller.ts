import { updateLocations } from "./db";
import type { Location } from "./types";

const SEGA_API = "https://sega-register.wahlap.net/api/sega/maidx/rest/location";
const POLL_INTERVAL_MS = 10 * 60 * 1000; // 10 分钟
const FETCH_TIMEOUT_MS = 30_000; // 30 秒超时
const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 5_000; // 重试间隔 5 秒

export interface PollResult {
  added: number;
  removed: number;
  updated: number;
  total: number;
  provinceCount: number;
}

let timer: ReturnType<typeof setInterval> | null = null;
let inFlight: Promise<PollResult> | null = null;
let consecutiveFailures = 0;

async function fetchWithTimeout(url: string, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runPoll(maxRetries: number): Promise<PollResult> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const resp = await fetchWithTimeout(SEGA_API, FETCH_TIMEOUT_MS);
      if (!resp.ok) {
        const msg = `[poller] HTTP ${resp.status} (尝试 ${attempt}/${maxRetries})`;
        console.error(msg);
        lastError = new Error(msg);
        if (attempt < maxRetries) {
          await sleep(RETRY_DELAY_MS * attempt);
        }
        continue;
      }

      const data: unknown = await resp.json();
      if (!Array.isArray(data)) {
        throw new Error("[poller] 上游数据格式异常（非数组）");
      }

      const locations = data as Location[];
      const { added, removed, updated } = updateLocations(locations);
      const provinces = new Set(locations.map((d) => d.province));

      console.log(
        `[poller] OK | 全国 ${locations.length} 台 | ${provinces.size} 个省份 | +${added} -${removed} ~${updated}`,
      );

      consecutiveFailures = 0;
      return {
        added,
        removed,
        updated,
        total: locations.length,
        provinceCount: provinces.size,
      };
    } catch (err) {
      lastError = err;
      if (err instanceof DOMException && err.name === "AbortError") {
        console.error(`[poller] 请求超时 (尝试 ${attempt}/${maxRetries})`);
      } else {
        console.error(
          `[poller] 请求失败 (尝试 ${attempt}/${maxRetries}):`,
          err instanceof Error ? err.message : err,
        );
      }
      if (attempt < maxRetries) {
        await sleep(RETRY_DELAY_MS * attempt);
      }
    }
  }

  consecutiveFailures++;
  console.error(`[poller] 全部 ${maxRetries} 次重试失败，连续失败: ${consecutiveFailures}`);
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/** 触发一次互斥轮询：若已有轮询在进行中，直接复用同一 Promise */
export function triggerPollNow(maxRetries = 1): Promise<PollResult> {
  if (inFlight) return inFlight;
  inFlight = runPoll(maxRetries).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

function pollScheduled(): void {
  triggerPollNow(MAX_RETRIES).catch(() => {
    // 错误已在 runPoll 中打印，不让定时任务抛出未捕获异常
  });
}

export function startPolling(): void {
  if (timer) return;
  console.log(`[poller] 启动，间隔 ${POLL_INTERVAL_MS / 1000}s，超时 ${FETCH_TIMEOUT_MS / 1000}s`);
  pollScheduled();
  timer = setInterval(pollScheduled, POLL_INTERVAL_MS);
}

export function stopPolling(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
    console.log("[poller] 已停止");
  }
}
