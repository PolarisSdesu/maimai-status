import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { cnNowParts, getCalendarByProvince } from '$lib/server/db';
import { DEFAULT_PROVINCE } from '$lib/constants';

export const GET: RequestHandler = ({ url }) => {
  const now = cnNowParts();
  const yearParam = url.searchParams.get('year');
  const monthParam = url.searchParams.get('month');

  const year = yearParam === null ? now.year : Number.parseInt(yearParam, 10);
  const month = monthParam === null ? now.month : Number.parseInt(monthParam, 10);

  if (!Number.isInteger(year) || year < 2020 || year > 2100 || !Number.isInteger(month) || month < 1 || month > 12) {
    return json({ error: 'Invalid year or month parameter' }, { status: 400 });
  }

  const province = url.searchParams.get('province') || DEFAULT_PROVINCE;
  const isPastMonth = year < now.year || (year === now.year && month < now.month);
  const cacheControl = isPastMonth
    ? 'public, max-age=3600, stale-while-revalidate=86400'
    : 'public, max-age=60, stale-while-revalidate=300';

  return json(getCalendarByProvince(year, month, province), {
    headers: { 'cache-control': cacheControl },
  });
};
