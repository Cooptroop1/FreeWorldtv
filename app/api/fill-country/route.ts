import { kv } from '@vercel/kv';
import { NextResponse } from 'next/server';
import { CACHE_TTL_SECONDS, CATALOG_TARGET, catalogKey, isAllowedRegion } from '@/lib/regions';
import { fetchWatchmodePages, type CatalogTitle } from '@/lib/watchmode-list';
import { writeCatalogPages } from '@/lib/catalog-pages';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const ONCE = 'au-ca-5k';

export async function GET(request: Request) {
  const url = new URL(request.url);
  if (url.searchParams.get('once') !== ONCE) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const region = (url.searchParams.get('region') || '').toUpperCase();
  if (region !== 'AU' && region !== 'CA') {
    return NextResponse.json({ error: 'Unsupported region' }, { status: 400 });
  }
  if (!isAllowedRegion(region)) {
    return NextResponse.json({ error: 'Unsupported region' }, { status: 400 });
  }

  const start = Math.max(1, parseInt(url.searchParams.get('start') || '1', 10) || 1);
  const pages = Math.min(20, Math.max(1, parseInt(url.searchParams.get('pages') || '20', 10) || 20));
  const result = await fetchWatchmodePages({
    region,
    sourceType: 'free',
    maxPages: pages,
    startPage: start,
  });
  if (!result.titles.length) {
    return NextResponse.json({ success: false, region, stored: 0, error: result.error || 'Watchmode returned 0' });
  }

  const key = catalogKey(false, region);
  const current = start === 1 ? [] : (((await kv.get(key)) || []) as CatalogTitle[]);
  const existing = Array.isArray(current) ? current.filter((t) => t && t.id) : [];
  const seen = new Set(existing.map((t) => t.id));
  const extra = result.titles.filter((t) => !seen.has(t.id));
  const merged = (start === 1 ? result.titles : [...existing, ...extra]).slice(0, CATALOG_TARGET);

  await kv.set(key, merged, { ex: CACHE_TTL_SECONDS });
  await writeCatalogPages(false, region, merged);

  return NextResponse.json({
    success: true,
    region,
    added: result.titles.length,
    stored: merged.length,
    lastPage: result.lastPage,
    first: merged[0]?.title || '',
  });
}
