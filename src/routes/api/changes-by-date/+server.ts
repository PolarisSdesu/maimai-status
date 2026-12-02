import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { cnNowParts, getChangedMachinesByDate } from '$lib/server/db';
import type { ChangesByDateResponse } from '$lib/server/types';
import { DEFAULT_PROVINCE } from '$lib/constants';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export const GET: RequestHandler = ({ url }) => {
  const date = url.searchParams.get('date') || '';
  const province = url.searchParams.get('province') || DEFAULT_PROVINCE;

  if (!DATE_RE.test(date)) {
    return json({ error: 'Invalid or missing date parameter (YYYY-MM-DD)' }, { status: 400 });
  }

  const changes = getChangedMachinesByDate(date, province);
  const isPastDate = date < cnNowParts().dateStr;
  const cacheControl = isPastDate
    ? 'public, max-age=3600, stale-while-revalidate=86400'
    : 'public, max-age=60, stale-while-revalidate=300';

  return json({ date, ...changes } satisfies ChangesByDateResponse, {
    headers: { 'cache-control': cacheControl },
  });
};
