import type { PageServerLoad } from './$types';
import {
  getActiveLocationsByProvince,
  getAllProvinces,
  getTotalLocationCount,
  getTodayChangesByProvince,
  getTodayChangedMachines,
  getCalendarByProvince,
  getTodayRemovedProvinces,
  getLastSyncAt,
} from '$lib/server/db';
import type { CalendarDay } from '$lib/types';
import { DEFAULT_PROVINCE } from '$lib/constants';

/**
 * SSR 时加载全部机台数据（全国），
 * 日历始终显示全国，省份切换仅获取高亮数据。
 */
export const load: PageServerLoad = ({ url, setHeaders: setLoadHeaders }) => {
  const province = url.searchParams.get('province') || DEFAULT_PROVINCE;

  // 数据每 10 分钟才变化一次：允许浏览器缓存 60 秒，
  // 过期后用 ETag 协商（lastUpdated 来自数据库，不再用 now，ETag 才能稳定）。
  setLoadHeaders({
    'cache-control': 'public, max-age=60, stale-while-revalidate=600',
  });

  const allMachines = getActiveLocationsByProvince('全国');

  const now = new Date();
  const calYear = now.getFullYear();
  const calMonth = now.getMonth() + 1;

  // 日历始终用全国数据
  const calDays = getCalendarByProvince(calYear, calMonth, '全国');

  // 当前选中省份的日历高亮（非全国时）
  let provinceHighlightDates: CalendarDay[] = [];
  if (province !== '全国') {
    provinceHighlightDates = getCalendarByProvince(calYear, calMonth, province);
  }

  return {
    ok: allMachines.length > 0,
    province,
    allMachines,
    totalCount: getTotalLocationCount(),
    lastUpdated: getLastSyncAt(),
    todayChanges: getTodayChangesByProvince(province),
    recentChanges: getTodayChangedMachines(province),
    provinces: getAllProvinces(),
    calYear,
    calMonth,
    calDays,
    provinceHighlightDates,
    todayRemovedProvinces: getTodayRemovedProvinces(),
  };
};
