import records from './data/ucdp-country-2025.json';

const aliases: Record<string, string> = {
  'Congo, Dem. Rep.': 'DR Congo (Zaire)',
  'Congo, Rep.': 'Congo',
  "Cote d'Ivoire": 'Ivory Coast',
  'Korea, Dem. People\'s Rep.': 'North Korea',
  'Korea, Rep.': 'South Korea',
  'Russian Federation': 'Russia (Soviet Union)',
  'Türkiye': 'Turkey',
  'United States': 'United States of America',
  'Viet Nam': 'Vietnam (North Vietnam)',
};

const byName = new Map(records.map(record => [record.name, record]));
export function ucdpCountry(name: string) {
  return byName.get(aliases[name] ?? name) ?? null;
}
