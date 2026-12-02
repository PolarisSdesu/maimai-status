import type { CalendarDay, CalendarCell } from './types';

const CN_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** 当前北京时间的年、月、日与 YYYY-MM-DD 字符串（前后端统一口径） */
export function getBeijingNowParts(now = new Date()): {
  year: number;
  month: number;
  day: number;
  dateStr: string;
} {
  const shifted = new Date(now.getTime() + CN_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  const dateStr = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return { year, month, day, dateStr };
}

/** 北京时间今日 00:00 对应的 UTC ISO 字符串，可直接与库内 ISO 字符串比较 */
export function getBeijingTodayStartISO(now = new Date()): string {
  const shifted = now.getTime() + CN_OFFSET_MS;
  return new Date(Math.floor(shifted / DAY_MS) * DAY_MS - CN_OFFSET_MS).toISOString();
}

export function formatTime(iso: string): string {
  return new Date(iso).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function relativeTime(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  const min = Math.floor(ms / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} 小时前`;
  const days = Math.floor(h / 24);
  return `${days} 天前`;
}

/** 返回北京时间今天日期字符串 YYYY-MM-DD */
export function getTodayDateStr(): string {
  return getBeijingNowParts().dateStr;
}

export function isToday(year: number, month: number, day: number): boolean {
  const t = getBeijingNowParts();
  return t.year === year && t.month === month && t.day === day;
}

export function isTodayISO(iso: string): boolean {
  return iso >= getBeijingTodayStartISO();
}

export const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];

export function monthLabel(year: number, month: number): string {
  return `${year}年${month}月`;
}

export function getCalendarGrid(
  calYear: number,
  calMonth: number,
  calDays: CalendarDay[],
): CalendarCell[] {
  const daysInMonth = new Date(calYear, calMonth, 0).getDate();
  const firstDayOfWeek = new Date(calYear, calMonth - 1, 1).getDay();
  const startOffset = firstDayOfWeek === 0 ? 6 : firstDayOfWeek - 1;

  const prevMonth = calMonth === 1 ? 12 : calMonth - 1;
  const prevYear = calMonth === 1 ? calYear - 1 : calYear;
  const daysInPrevMonth = new Date(prevYear, prevMonth, 0).getDate();

  const today = getBeijingNowParts();
  const grid: CalendarCell[] = [];

  for (let i = 0; i < startOffset; i++) {
    const day = daysInPrevMonth - startOffset + i + 1;
    grid.push({
      day,
      dateStr: '',
      added: 0,
      removed: 0,
      isCurrentMonth: false,
      isToday: false,
    });
  }

  const changeMap = new Map<string, { added: number; removed: number }>();
  for (const d of calDays) changeMap.set(d.date, d);

  for (let d = 1; d <= daysInMonth; d++) {
    const dateStr = `${calYear}-${String(calMonth).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const changes = changeMap.get(dateStr);
    grid.push({
      day: d,
      dateStr,
      added: changes?.added ?? 0,
      removed: changes?.removed ?? 0,
      isCurrentMonth: true,
      isToday: today.year === calYear && today.month === calMonth && today.day === d,
    });
  }
  return grid;
}
