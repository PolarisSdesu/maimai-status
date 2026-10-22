import { json } from '@sveltejs/kit';
import { getTodayChangesByProvince, getTodayChangedMachines, getLastSyncAt } from '$lib/server/db';
import { DEFAULT_PROVINCE } from '$lib/constants';

/**
 * 省份切换时只需要的聚合数据。
 * 不要复用 /api/status：那个接口会带上整省（全国时约 1 MB）的 machines 数组，
 * 而前端 refreshAggregates 只读取 todayChanges / recentChanges。
 */
export const GET = ({ url }: { url: URL }) => {
  const province = url.searchParams.get('province') || DEFAULT_PROVINCE;

  return json(
    {
      province,
      todayChanges: getTodayChangesByProvince(province),
      recentChanges: getTodayChangedMachines(province),
      lastUpdated: getLastSyncAt(),
    },
    {
      headers: {
        'cache-control': 'public, max-age=30, stale-while-revalidate=300',
      },
    },
  );
};
