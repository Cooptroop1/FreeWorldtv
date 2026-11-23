import { kv } from '@vercel/kv';
import { NextResponse } from 'next/server';
import { CACHE_TTL_SECONDS, catalogKey } from '@/lib/regions';
import { writeCatalogPages } from '@/lib/catalog-pages';
import type { CatalogTitle } from '@/lib/watchmode-list';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const ONCE = 'gb-pop-4c1e';

export async function GET(request: Request) {
  if (new URL(request.url).searchParams.get('once') !== ONCE) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const key = catalogKey(false, 'GB');
  const current = ((await kv.get(key)) || []) as CatalogTitle[];
  if (!Array.isArray(current) || current.length < 1000) {
    return NextResponse.json({ success: false, stored: Array.isArray(current) ? current.length : 0 });
  }

  const half = Math.floor(current.length / 2);
  const popularFirst = [...current.slice(half), ...current.slice(0, half)];
  await kv.set(key, popularFirst, { ex: CACHE_TTL_SECONDS });
  await writeCatalogPages(false, 'GB', popularFirst);

  return NextResponse.json({
    success: true,
    stored: popularFirst.length,
    first: popularFirst[0]?.title || '',
    wasFirst: current[0]?.title || '',
  });
}
