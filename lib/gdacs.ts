import { z } from 'zod';
import { deduplicateIntel, safeSourceUrl, type IntelEvent } from './intel';

const feature = z.object({ geometry: z.object({ type: z.literal('Point'), coordinates: z.tuple([z.number().finite().min(-180).max(180), z.number().finite().min(-90).max(90)]) }), properties: z.object({
  eventtype: z.enum(['EQ', 'TC', 'FL', 'VO', 'DR', 'WF']), eventid: z.number().int().positive(), name: z.string().min(1), description: z.string().optional(),
  country: z.string(), fromdate: z.string(), datemodified: z.string(), alertlevel: z.enum(['Green', 'Orange', 'Red']),
  url: z.object({ report: z.string() }), affectedcountries: z.array(z.object({ iso3: z.string() })).optional(),
  severitydata: z.object({ severitytext: z.string().optional() }).optional(),
}) });
// GDACS sends UTC timestamps without an offset. Never interpret them in the host's local zone.
const utc = (value: string) => Date.parse(/(?:Z|[+-]\d\d:\d\d)$/i.test(value) ? value : `${value}Z`);
export function parseGdacs(value: unknown, retrievedAt = Date.now()): IntelEvent[] {
  const data = z.object({ type: z.literal('FeatureCollection'), features: z.array(z.unknown()).max(500) }).parse(value);
  return deduplicateIntel(data.features.flatMap(raw => {
    const parsed = feature.safeParse(raw);
    if (!parsed.success) return [];
    const { properties: p, geometry } = parsed.data;
    const sourceUrl = safeSourceUrl(p.url.report), eventTime = utc(p.fromdate), updatedAt = utc(p.datemodified);
    if (!sourceUrl || new URL(sourceUrl).hostname !== 'www.gdacs.org' || !Number.isFinite(eventTime) || !Number.isFinite(updatedAt) || updatedAt > retrievedAt + 300_000) return [];
    return [{ id: `gdacs:${p.eventtype}:${p.eventid}`, category: 'disasters' as const, title: p.name.slice(0, 500),
      summary: [p.description, p.severitydata?.severitytext].filter(Boolean).join(' · ').slice(0, 1500),
      lat: geometry.coordinates[1], lon: geometry.coordinates[0], location: p.country, precision: 'region' as const,
      eventTime, publishedAt: null, observedAt: updatedAt, updatedAt, retrievedAt,
      sourceName: 'GDACS · EC-JRC / UN', sourceUrl, sourceSeverity: p.alertlevel, status: 'Official report' as const,
      countryCodes: [...new Set((p.affectedcountries ?? []).map(c => c.iso3).filter(c => /^[A-Z]{3}$/.test(c)))],
    }];
  }));
}
