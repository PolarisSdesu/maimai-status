import { json } from '@sveltejs/kit';
import { incrementPageViews, getPageViews } from '$lib/server/db';

export const GET = () => {
  const count = getPageViews();
  return json({ count });
};

export const POST = () => {
  const count = incrementPageViews();
  return json({ count });
};
