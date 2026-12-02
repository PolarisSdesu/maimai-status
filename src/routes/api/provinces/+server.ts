import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getAllProvinces } from '$lib/server/db';

export const GET: RequestHandler = () => {
  return json(
    { provinces: getAllProvinces() },
    {
      headers: {
        'cache-control': 'public, max-age=60, stale-while-revalidate=300',
      },
    },
  );
};
