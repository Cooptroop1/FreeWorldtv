import { kv } from '@vercel/kv';
import { NextResponse } from 'next/server';
import { CACHE_TTL_SECONDS, CATALOG_TARGET, catalogKey } from '@/lib/regions';
import { fetchWatchmodePages, type CatalogTitle } from '@/lib/watchmode-list';
import { writeCatalogPages } from '@/lib/catalog-pages';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const ONCE = 'gb50-7f3c9a';

export async function GET(request: Request) {
  const token = new URL(request.url).searchParams.get('once');
  if (token !== ONCE) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const start = Math.max(1, parseInt(new URL(request.url).searchParams.get('start') || '1', 10) || 1);
  const pages = Math.min(50, Math.max(1, parseInt(new URL(request.url).searchParams.get('pages') || '50', 10) || 50));
  const result = await fetchWatchmodePages({
    region: 'GB',
    sourceType: 'free',
    maxPages: pages,
    startPage: start,
  });

  if (!result.titles.length) {
    return NextResponse.json({ success: false, ...result, stored: 0 });
  }

  const key = catalogKey(false, 'GB');
  const current = ((await kv.get(key)) || []) as CatalogTitle[];
  const ids = new Set(result.titles.map((t) => t.id));
  const merged = [...result.titles, ...(Array.isArray(current) ? current.filter((t) => t && !ids.has(t.id)) : [])]
    .slice(0, CATALOG_TARGET);
  await kv.set(key, merged, { ex: CACHE_TTL_SECONDS });
  await writeCatalogPages(false, 'GB', merged);

  return NextResponse.json({
    success: true,
    added: result.titles.length,
    stored: merged.length,
    pages: result.pages,
    lastPage: result.lastPage,
    exhausted: result.exhausted,
    ok: result.ok,
    error: result.error || null,
  });
}
