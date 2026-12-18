import { unstable_cache } from 'next/cache';
import { parseGdacs } from '@/lib/gdacs';
export const maxDuration = 30;
const load = unstable_cache(async () => {
  const params = new URLSearchParams({ datemodified: new Date(Date.now() - 7 * 86400_000).toISOString().slice(0, 10), pageSize: '100', pageNumber: '1' });
  const r = await fetch(`https://www.gdacs.org/gdacsapi/api/Events/geteventlist/latest?${params}`, { signal: AbortSignal.timeout(12_000), cache: 'no-store' });
  if (!r.ok) throw new Error('GDACS unavailable');
  const updatedAt = Date.now();
  return { events: parseGdacs(await r.json(), updatedAt), updatedAt };
}, ['intel-gdacs-v1'], { revalidate: 600 });
export async function GET() {
  try {
    const data = await load();
    return Response.json({ ...data, status: Date.now() - data.updatedAt > 1200_000 ? 'stale' : 'ok' }, { headers: { 'Cache-Control': 'public, s-maxage=600, stale-while-revalidate=1200' } });
  } catch { return Response.json({ events: [], updatedAt: null, status: 'unavailable' }, { status: 503, headers: { 'Cache-Control': 'public, s-maxage=60' } }); }
}
