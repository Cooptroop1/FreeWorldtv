import { NextResponse } from 'next/server';
import { adminToken, isAdminRequest } from '@/lib/admin-auth';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function GET(request: Request) {
  if (!isAdminRequest(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const origin = new URL(request.url).origin;
  const token = adminToken();
  const jobs = [
    { region: 'GB', mode: 'daily' },
    { region: 'US', mode: 'daily' },
  ];

  const results = [];
  for (const job of jobs) {
    try {
      const res = await fetch(
        `${origin}/api/refresh-all-free?mode=${job.mode}&region=${job.region}`,
        {
          cache: 'no-store',
          headers: { Authorization: `Bearer ${token}` },
        }
      );
      const json = await res.json();
      results.push({ region: job.region, mode: job.mode, ok: res.ok, json });
    } catch (err) {
      results.push({ region: job.region, mode: job.mode, ok: false, error: String(err) });
    }
  }

  return NextResponse.json({ success: true, jobs, results });
}
