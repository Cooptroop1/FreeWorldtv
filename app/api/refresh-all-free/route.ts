import { kv } from '@vercel/kv';
import { NextResponse } from 'next/server';
import { isAdminRequest } from '@/lib/admin-auth';
import {
  CACHE_TTL_SECONDS,
  CATALOG_TARGET,
  ALLOWED_REGIONS,
  catalogKey,
  isAllowedRegion,
} from '@/lib/regions';
import { listedKey, previousListedKey } from '@/lib/account';
import { fetchWatchmodePages, type CatalogTitle } from '@/lib/watchmode-list';
import { catalogPageKey, catalogPageMetaKey, writeCatalogPages, type CatalogPageMeta } from '@/lib/catalog-pages';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

async function mirrorPages(key: string, titles: CatalogTitle[]) {
  const paid = key.startsWith('premium_catalog');
  const region = key.split(':')[1];
  if (!region) return;
  try {
    await writeCatalogPages(paid, region, titles);
  } catch (err) {
    console.error('catalog page write failed', { key, err });
  }
}

async function writeIfFresh(
  key: string,
  incoming: CatalogTitle[],
  previousKey?: string
): Promise<{ wrote: boolean; stored: number; skipped?: string }> {
  if (!incoming.length) {
    const current = await kv.get(key);
    const n = Array.isArray(current) ? current.length : 0;
    return {
      wrote: false,
      stored: n,
      skipped: 'Watchmode returned 0 titles — kept existing catalogue',
    };
  }

  if (previousKey) {
    const old = await kv.get(key);
    if (Array.isArray(old) && old.length > 0) {
      await kv.set(previousKey, old, { ex: CACHE_TTL_SECONDS });
    }
    const capped = incoming.slice(0, CATALOG_TARGET);
    await kv.set(key, capped, { ex: CACHE_TTL_SECONDS });
    await mirrorPages(key, capped);
    return { wrote: true, stored: capped.length };
  }

  const current: CatalogTitle[] = (await kv.get(key)) || [];
  const ids = new Set(incoming.map((t) => t.id));
  const merged = [...incoming, ...current.filter((t) => !ids.has(t.id))].slice(0, CATALOG_TARGET);
  await kv.set(key, merged, { ex: CACHE_TTL_SECONDS });
  await mirrorPages(key, merged);
  return { wrote: true, stored: merged.length };
}

async function extendSavedList(region: string, pages: number) {
  const keys = [catalogKey(false, region), catalogPageMetaKey(false, region)];
  const pageCount = Math.max(1, Math.min(pages, 400));
  for (let p = 1; p <= pageCount; p++) keys.push(catalogPageKey(false, region, p));
  for (let i = 0; i < keys.length; i += 25) {
    await Promise.all(keys.slice(i, i + 25).map((key) => kv.expire(key, CACHE_TTL_SECONDS).catch(() => 0)));
  }
}

async function refillNextCountry() {
  const lockKey = 'refill_lock';
  const gotLock = await kv.set(lockKey, Date.now(), { nx: true, ex: 60 * 20 });
  if (!gotLock) {
    return { success: true, needed: false, skipped: 'locked' };
  }

  const rows: { region: string; count: number; cursor: number; needs: boolean; kept?: boolean }[] = [];
  for (const region of ALLOWED_REGIONS) {
    let count = 0;
    let pages = 0;
    let page1 = false;
    try {
      const meta = await kv.get<CatalogPageMeta>(catalogPageMetaKey(false, region));
      count = Number(meta?.count) || 0;
      pages = Number(meta?.pages) || 0;
      if (count >= 1000 && pages > 0) {
        const first = await kv.get(catalogPageKey(false, region, 1));
        page1 = Array.isArray(first) && first.length > 0;
      }
    } catch {
      count = 0;
    }
    if (page1 && count >= 1000) {
      const cursorKey = `refill_page:free:${region}`;
      const cursor = Number(await kv.get(cursorKey)) || 0;
      const halfDone = count < 12000 && cursor > 0 && cursor < 50;
      if (!halfDone) {
        try {
          await extendSavedList(region, pages);
          rows.push({ region, count, cursor, needs: false, kept: true });
        } catch {
          rows.push({ region, count, cursor, needs: false, kept: false });
        }
        continue;
      }
      rows.push({ region, count, cursor, needs: true });
      continue;
    }
    const cursorKey = `refill_page:free:${region}`;
    const cursor = 0;
    rows.push({ region, count, cursor, needs: true });
  }

  const next = rows
    .filter((row) => row.needs)
    .sort((a, b) => a.count - b.count)[0];
  if (!next) {
    return { success: true, needed: false, rows };
  }

  const start = next.cursor + 1;
  const result = await fetchWatchmodePages({
    region: next.region,
    sourceType: 'free',
    maxPages: 25,
    startPage: start,
  });
  if (!result.titles.length) {
    return { success: false, needed: true, region: next.region, error: result.error || 'Watchmode returned 0', rows };
  }

  const key = catalogKey(false, next.region);
  const current = start === 1 ? [] : (((await kv.get(key)) || []) as CatalogTitle[]);
  const existing = Array.isArray(current) ? current.filter((t) => t && t.id) : [];
  const seen = new Set(existing.map((t) => t.id));
  const extra = result.titles.filter((t) => !seen.has(t.id));
  const merged = (start === 1 ? result.titles : [...existing, ...extra]).slice(0, CATALOG_TARGET);

  await kv.set(key, merged, { ex: CACHE_TTL_SECONDS });
  await writeCatalogPages(false, next.region, merged);
  await kv.set(`refill_page:free:${next.region}`, result.lastPage, { ex: CACHE_TTL_SECONDS });

  return {
    success: true,
    needed: true,
    region: next.region,
    added: result.titles.length,
    stored: merged.length,
    lastPage: result.lastPage,
    first: merged[0]?.title || '',
    rows,
  };
}

export async function GET(request: Request) {
  if (!isAdminRequest(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const mode = searchParams.get('mode') || 'daily';
  if (mode === 'refill') {
    return NextResponse.json(await refillNextCountry());
  }
  if (mode !== 'daily') {
    return NextResponse.json({
      success: true,
      paused: true,
      message: 'Only the small daily refresh is on. Big list growth stays off.',
    });
  }
  const regionRaw = (searchParams.get('region') || 'GB').toUpperCase();
  if (!isAllowedRegion(regionRaw)) {
    return NextResponse.json({ error: 'Unsupported region' }, { status: 400 });
  }
  const region = regionRaw;

  const maxPages = 2;
  const premiumPages = 2;

  const free = await fetchWatchmodePages({ region, sourceType: 'free', maxPages, startPage: 1 });
  const premium = await fetchWatchmodePages({
    region,
    sourceType: 'sub',
    maxPages: premiumPages,
    startPage: 1,
  });

  if (free.titles.length > 0) {
    const oldListed = ((await kv.get(listedKey(region))) ?? []) as { id: number }[];
    if (oldListed.length > 0) {
      await kv.set(previousListedKey(region), oldListed, { ex: CACHE_TTL_SECONDS });
    }
    await kv.set(listedKey(region), free.titles, { ex: CACHE_TTL_SECONDS });
  }

  const freeKey = catalogKey(false, region);
  const premiumKey = catalogKey(true, region);

  const freeWrite = await writeIfFresh(freeKey, free.titles);
  const premiumWrite = await writeIfFresh(premiumKey, premium.titles);
  await kv.set('lastDailyRefresh', Date.now());

  return NextResponse.json({
    success: free.ok || freeWrite.stored > 0,
    mode,
    region,
    freeTitles: freeWrite.stored,
    premiumTitles: premiumWrite.stored,
    target: CATALOG_TARGET,
    watchmode: {
      freeOk: free.ok,
      freeFetched: free.titles.length,
      freeError: free.error || null,
      premiumOk: premium.ok,
      premiumFetched: premium.titles.length,
      premiumError: premium.error || null,
    },
    skipped: {
      free: freeWrite.skipped || null,
      premium: premiumWrite.skipped || null,
    },
    message: `Smart daily merge for ${region}`,
  });
}
