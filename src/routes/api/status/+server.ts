import { json } from '@sveltejs/kit';
import {
  getActiveLocationsByProvince,
  getTotalLocationCount,
  getTodayChangesByProvince,
  getTodayChangedMachines,
  getLastSyncAt,
} from '$lib/server/db';
import { DEFAULT_PROVINCE } from '$lib/constants';

export const GET = ({ url }: { url: URL }) => {
  const province = url.searchParams.get('province') || DEFAULT_PROVINCE;
  const machines = getActiveLocationsByProvince(province);

  return json(
    {
      ok: machines.length > 0,
      province,
      provinceCount: machines.length,
      totalCount: getTotalLocationCount(),
      machines,
      lastUpdated: getLastSyncAt(),
      todayChanges: getTodayChangesByProvince(province),
      recentChanges: getTodayChangedMachines(province),
    },
    {
      headers: {
        'cache-control': 'public, max-age=30, stale-while-revalidate=300',
      },
    },
  );
};
