import { json } from '@sveltejs/kit';
import {
  getActiveLocationsByProvince,
  getTotalLocationCount,
  getTodayChangesByProvince,
  getTodayChangedMachines,
} from '$lib/server/db';
import { DEFAULT_PROVINCE } from '$lib/constants';

export const GET = ({ url }: { url: URL }) => {
  const province = url.searchParams.get('province') || DEFAULT_PROVINCE;
  const machines = getActiveLocationsByProvince(province);

  return json({
    ok: machines.length > 0,
    province,
    provinceCount: machines.length,
    totalCount: getTotalLocationCount(),
    machines,
    lastUpdated: new Date().toISOString(),
    todayChanges: getTodayChangesByProvince(province),
    recentChanges: getTodayChangedMachines(province),
  });
};
