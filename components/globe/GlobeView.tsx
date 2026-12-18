'use client';

import { useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from 'react';
import type {
  CanvasSource, ExpressionSpecification, GeoJSONSource, LayerSpecification, Map as MLMap, Marker,
  RasterTileSource, StyleSpecification, VectorSourceSpecification,
} from 'maplibre-gl';
import AirportTraffic from './AirportTraffic';
import type { Airport } from '@/lib/airport-traffic';
import type { Stream } from '@/lib/stream';
import { unitVector } from '@/lib/geo';
import { subsolarPoint, sunAltitude } from '@/lib/solar';
import {
  OVERLAYS, OVERLAY_IDS, SHADE_COORDS, SKY_BLEND, SKY_DAY, SKY_NIGHT, SKY_OFF, TERRAIN, drawShade, fadeBy, lightingMode, registerSky, skyTiles, useAurora, useClock, useGeoFrames, type Sky,
} from '@/lib/sky';
import { readout } from '@/lib/readout';
import { formatAlt, project, type Flight } from '@/lib/flights';
import { shipType, type Ship } from '@/lib/ships';
import { EVENT_COLORS, EVENT_LABELS, type EarthEvent, type Planet, type Quake } from '@/lib/events';
import type { Fires } from '@/lib/fires';
import type { Station } from '@/lib/radio';
import { GROUP_LABEL, footprint, groundTrack, periodMin, positions, subpoint, type Sat } from '@/lib/satellites';
import ExploreLayers, { type ExploreMapProps } from './ExploreLayers';
import { sourceStatus } from '@/lib/sources';
import IntelLayers from './IntelLayers';
import type { IntelEvent } from '@/lib/intel';
import type { ThreeDManager } from 'maplibre-gl-three';

export interface Camera { lon: number; lat: number; zoom: number; bearing?: number; pitch?: number }
export interface GlobeHandle {
  /** `travel` arcs out and back in across the planet (random, search); `near` is a short glide. */
  flyToStream(stream: Stream, mode: 'near' | 'travel'): void;
  flyTo(lon: number, lat: number, mode: 'near' | 'travel'): void;
  flyToCity(city: 'helsinki' | 'tokyo'): void;
  stopRotation(): void;
  getCamera(): Camera | null;
  getBounds(): [number, number, number, number] | null;
}

interface Props {
  intel: IntelEvent[];
  onIntel(event: IntelEvent): void;
  ref?: Ref<GlobeHandle>;
  explore: ExploreMapProps;
  streams: Stream[] | null;
  /** Where the pulse sits: the open stream or dossier target. */
  focus: { lat: number; lon: number } | null;
  flights: Flight[] | null;
  flightId: string | null;
  ships: Ship[] | null;
  shipId: number | null;
  shipTrail: number[][][];
  airports: boolean;
  /** Dossier mode: a click on empty globe opens a dossier there. */
  dossier: boolean;
  initialCamera: Camera | null;
  reducedMotion: boolean;
  /** Auto-rotate until first touch (off for shared links and reduced motion). */
  rotate: boolean;
  /** Play the once-per-session pin sweep. */
  intro: boolean;
  /** Pixels hidden under the mobile bottom sheet, so fly-to targets stay visible. */
  bottomInset: number;
  /** Imagery overlays: live clouds, night lights, senses, aurora, lightning. */
  sky: Sky;
  /** The time machine's moment; null = now. */
  time: number | null;
  /** Earthquakes, fires, storms, ice (null = the Earth layer is off). */
  planet: Planet | null;
  /** Everything in orbit (null = the layer is off and nothing in orbit is open). */
  sats: Sat[] | null;
  satId: number | null;
  /** Keep the camera under the open satellite as it moves. */
  follow: boolean;
  onSatellite(id: number): void;
  onUnfollow(): void;
  /** Radio stations (null = the radio layer is off); the one on air is ringed. */
  stations: Station[] | null;
  radioId: string | null;
  onRadio(id: string): void;
  onSelect(id: string): void;
  onFlight(flight: Flight): void;
  onShip(ship: Ship): void;
  onDossier(lat: number, lon: number): void;
  onCamera(camera: Camera): void;
}

const BASE_STYLES = [
  'https://tiles.openfreemap.org/styles/dark',
  'https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json',
];

const C = {
  void: '#040508', ocean: '#0A1A2E', raised: '#12161E', subtle: '#181D27', strong: '#29313F',
  tertiary: '#565E70', primary: '#E6EAF2', accent: '#4DE1FF', accentMuted: '#1B5567', accentGlow: 'rgba(77,225,255,0.15)',
  live: '#2BE88A', night: '#6C7BA8', plane: '#FFB547',
  // Kept in step with --flight-mil / --flight-emer / --quake / --sat / --radio in globals.css (MapLibre can't read CSS vars).
  mil: '#7CFC4B', emergency: '#FF3B4E', quake: '#FF7A45', sat: '#B48CFF', radio: '#FF5CC8',
  fireLow: '#FFC23D', fire: '#FF7A1A', fireHot: '#FF3B1F', starlink: '#8B94A7', gnss: '#FFD27A', geo: '#7CE3C4',
};

/** Satellites by kind; the open one ringed in accent. A zoom curve must be the top-level expression. */
const satRadius = (id: number): ExpressionSpecification => {
  const sel: ExpressionSpecification = ['==', ['get', 'id'], id];
  return ['interpolate', ['linear'], ['zoom'],
    1, ['case', sel, 4.5, ['match', ['get', 'g'], 'station', 4, 'starlink', 0.9, 1.4]],
    6, ['case', sel, 7, ['match', ['get', 'g'], 'station', 6, 'starlink', 2, 3]]];
};
const satStroke = (id: number): ExpressionSpecification =>
  ['case', ['==', ['get', 'id'], id], 2, ['match', ['get', 'g'], 'station', 1.5, 0]];
const satStrokeColor = (id: number): ExpressionSpecification => ['case', ['==', ['get', 'id'], id], C.accent, C.void];

/** "12 min ago" from an age in hours. */
const ago = (hours: number) => (hours < 1 ? `${Math.max(1, Math.round(hours * 60))} min ago` : `${Math.round(hours)} h ago`);

/** Top-down airliner silhouette, drawn white so the SDF icon can be tinted per aircraft. */
function planeIcon(dpr: number): ImageData | null {
  const s = 24 * dpr;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = s;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.scale(dpr, dpr);
  ctx.fillStyle = '#fff';
  ctx.fill(new Path2D('M12 1.5c.9 0 1.4 1 1.4 2.2v5.6l8.1 4.6v2.2l-8.1-2.4v4.6l2.2 1.7v1.8L12 21l-3.6.8V20l2.2-1.7v-4.6l-8.1 2.4v-2.2l8.1-4.6V3.7c0-1.2.5-2.2 1.4-2.2Z'));
  return ctx.getImageData(0, 0, s, s);
}

function planeData(flights: Flight[], now: number): GeoJSON.FeatureCollection<GeoJSON.Point> {
  return {
    type: 'FeatureCollection',
    features: flights.map((f) => {
      const p = project(f, now);
      return {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [p.lon, p.lat] },
        properties: { hex: f.hex, track: f.track, ground: f.ground, mil: f.mil, emergency: f.emergency,
          age: Math.max(0, (now - f.at) / 60_000) },
      };
    }),
  };
}

function shipData(ships: Ship[]): GeoJSON.FeatureCollection<GeoJSON.Point> {
  return { type: 'FeatureCollection', features: ships.map((s) => ({
    type: 'Feature', geometry: { type: 'Point', coordinates: [s.lon, s.lat] },
    properties: { mmsi: s.mmsi, name: s.name ?? '', type: shipType(s.type), speed: s.speed ?? 0 },
  })) };
}

// A zoom curve must be the top-level expression, so the selected-aircraft case goes inside each stop.
// An emergency is drawn selected-size at every zoom: it should be findable on a globe full of traffic.
const planeSize = (hex: string): ExpressionSpecification => {
  const big: ExpressionSpecification = ['any', ['==', ['get', 'hex'], hex], ['get', 'emergency']];
  return ['interpolate', ['linear'], ['zoom'], 2, ['case', big, 1.1, 0.55], 8, ['case', big, 1.5, 1]];
};
/** Emergency outranks selection — losing the red would hide the one aircraft that matters. */
const planeColor = (hex: string): ExpressionSpecification => [
  'case',
  ['get', 'emergency'], C.emergency,
  ['==', ['get', 'hex'], hex], C.accent,
  ['get', 'mil'], C.mil,
  ['get', 'ground'], C.tertiary,
  C.plane,
];

/** cubic-bezier(0.16, 1, 0.3, 1) — the --ease token, for MapLibre camera animations. */
function ease(t: number): number {
  const bez = (u: number, a: number, b: number) => 3 * a * u * (1 - u) ** 2 + 3 * b * u * u * (1 - u) + u ** 3;
  let u = t;
  for (let i = 0; i < 8; i++) {
    const x = bez(u, 0.16, 0.3) - t;
    const dx = 3 * 0.16 * (1 - u) ** 2 + 6 * (0.3 - 0.16) * u * (1 - u) + 3 * (1 - 0.3) * u * u;
    if (Math.abs(x) < 1e-5 || dx === 0) break;
    u = Math.min(1, Math.max(0, u - x / dx));
  }
  return bez(u, 1, 1);
}

/** Zoom at which the whole globe fits the viewport with some space around it. */
function fitZoom(el: HTMLElement): number {
  const min = Math.min(el.clientWidth, el.clientHeight || 600);
  return Math.max(0.6, Math.log2((0.36 * min * 2 * Math.PI) / 512));
}

interface Base { source: VectorSourceSpecification; glyphs: string; font: string[] }

async function loadBase(): Promise<Base | null> {
  for (const url of BASE_STYLES) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) continue;
      const style = (await res.json()) as StyleSpecification;
      const source = Object.values(style.sources).find((s): s is VectorSourceSpecification => s.type === 'vector');
      const font = style.layers.map((l) => (l.type === 'symbol' ? l.layout?.['text-font'] : undefined))
        .find((f): f is string[] => Array.isArray(f) && f.every((x) => typeof x === 'string'));
      if (source && style.glyphs && font) return { source, glyphs: style.glyphs, font: [font[0]] };
    } catch { /* try the next style */ }
  }
  return null;
}

/**
 * Esri World Imagery (no key) at every zoom: seamless mosaic far out, sub-metre close in.
 * (Sentinel-2 cloudless 2016 showed its orbit-swath seams as stripes across the continents.)
 */
export const SATELLITE = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';
const SATELLITE_MAXZOOM = 19;
const MIN_VIEW_DOT = Math.cos(9000 / 6371);
/** Deepest level Esri still has real imagery for in the polar tile rows; at z4 they are flat filler. */
const POLAR_Z = 3;

type DetailedCity = 'tokyo' | 'helsinki';
const CITY_TILESETS: Record<DetailedCity, string> = {
  tokyo: 'https://api.plateauview.mlit.go.jp/datacatalog/3dtiles/13-bldg-lod2-texture-2025/tileset.json',
  helsinki: 'https://kartta.hel.fi/3d/mesh/Helsinki_2024/tileset.json',
};

function detailedCity(map: MLMap): DetailedCity | null {
  if (map.getZoom() < 14) return null;
  const c = map.getCenter();
  if (c.lng >= 139.68 && c.lng <= 139.85 && c.lat >= 35.62 && c.lat <= 35.75) return 'tokyo';
  if (c.lng >= 24.83 && c.lng <= 25.25 && c.lat >= 60.12 && c.lat <= 60.30) return 'helsinki';
  return null;
}

/** Satellite imagery, with a light OpenMapTiles overlay (borders, places) from whichever base style loaded. */
function buildStyle(base: Base | null): StyleSpecification {
  const layers: LayerSpecification[] = [
    { id: 'space-fill', type: 'background', paint: { 'background-color': C.ocean } },
    {
      id: 'satellite', type: 'raster', source: 'satellite',
      paint: { 'raster-fade-duration': 500, 'raster-contrast': 0.02, 'raster-saturation': 0 },
    },
    // Every sky overlay, hidden until switched on: a hidden layer's tiles are never fetched.
    ...OVERLAYS.map((o): LayerSpecification => ({
      id: o.id, type: 'raster', source: o.id, layout: { visibility: 'none' },
      // Zero opacity still fetches tiles; a layer zoom limit stops invisible weather work.
      maxzoom: o.fadeOutZoom,
      paint: { 'raster-opacity': o.opacity, 'raster-fade-duration': 300 },
    })),
  ];
  if (base) {
    const src = { source: 'omt' } as const;
    layers.push(
      {
        id: 'airport-areas', type: 'fill', ...src, 'source-layer': 'aeroway', minzoom: 10,
        layout: { visibility: 'none' },
        filter: ['in', ['get', 'class'], ['literal', ['aerodrome', 'runway', 'taxiway', 'apron']]],
        paint: { 'fill-color': C.accent, 'fill-opacity': 0.22 },
      },
      {
        id: 'airport-runways', type: 'line', ...src, 'source-layer': 'aeroway', minzoom: 10,
        layout: { visibility: 'none' }, filter: ['==', ['get', 'class'], 'runway'],
        paint: { 'line-color': C.accent, 'line-opacity': 0.9, 'line-width': 2 },
      },
      {
        id: 'airports', type: 'circle', ...src, 'source-layer': 'aerodrome_label', minzoom: 5,
        layout: { visibility: 'none' },
        paint: {
          'circle-color': C.accent, 'circle-radius': ['interpolate', ['linear'], ['zoom'], 5, 4, 12, 7],
          'circle-stroke-color': C.void, 'circle-stroke-width': 2,
        },
      },
      {
        id: 'airport-labels', type: 'symbol', ...src, 'source-layer': 'aerodrome_label', minzoom: 7,
        layout: {
          visibility: 'none', 'text-font': base.font, 'text-size': 11,
          'text-field': ['coalesce', ['get', 'name:en'], ['get', 'name'], ['get', 'icao'], 'Airport'],
          'text-anchor': 'top', 'text-offset': [0, 1],
        },
        paint: { 'text-color': C.accent, 'text-halo-color': C.void, 'text-halo-width': 1.5 },
      },
      {
        // Shown with 3D terrain (the Sky menu), from street level up.
        id: 'buildings', type: 'fill-extrusion', ...src, 'source-layer': 'building', minzoom: 14, layout: { visibility: 'none' },
        paint: {
          'fill-extrusion-color': '#C5C1B8',
          'fill-extrusion-height': ['coalesce', ['get', 'render_height'], 8],
          'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0],
          'fill-extrusion-opacity': 0.96,
          'fill-extrusion-vertical-gradient': true,
        },
      },
      {
        id: 'states', type: 'line', ...src, 'source-layer': 'boundary', minzoom: 5,
        filter: ['all', ['==', ['get', 'admin_level'], 4], ['!=', ['get', 'maritime'], 1]],
        paint: { 'line-color': '#FFFFFF', 'line-opacity': 0.18, 'line-width': 0.75, 'line-dasharray': [3, 2] },
      },
      {
        id: 'borders', type: 'line', ...src, 'source-layer': 'boundary', minzoom: 2.5,
        filter: ['all', ['==', ['get', 'admin_level'], 2], ['!=', ['get', 'maritime'], 1]],
        paint: { 'line-color': '#FFFFFF', 'line-opacity': 0.35, 'line-width': 1 },
      },
      {
        id: 'places', type: 'symbol', ...src, 'source-layer': 'place', minzoom: 4,
        filter: ['match', ['get', 'class'], ['country', 'city', 'town'], true, false],
        layout: {
          'text-field': ['coalesce', ['get', 'name:latin'], ['get', 'name']],
          'text-font': base.font,
          'text-size': ['match', ['get', 'class'], 'country', 10, 11],
          'text-transform': ['match', ['get', 'class'], 'country', 'uppercase', 'none'],
          'text-letter-spacing': ['match', ['get', 'class'], 'country', 0.08, 0],
          'symbol-sort-key': ['coalesce', ['get', 'rank'], 99],
        },
        paint: { 'text-color': '#E6EAF2', 'text-opacity': 0.85, 'text-halo-color': 'rgba(4,5,8,0.85)', 'text-halo-width': 1.2 },
      },
    );
  }
  return {
    version: 8,
    projection: { type: 'globe' },
    sources: {
      satellite: {
        type: 'raster', tiles: [SATELLITE], tileSize: 256, maxzoom: SATELLITE_MAXZOOM,
        attribution: 'Esri, Maxar, Earthstar Geographics, and the GIS User Community',
      },
      // Real tiles are set when an overlay is first shown (skyTiles); this one is never requested.
      ...Object.fromEntries(OVERLAYS.map((o) => [o.id, {
        type: 'raster' as const, tiles: ['placeholder://{z}/{x}/{y}'], tileSize: 256, maxzoom: o.maxzoom, attribution: o.attribution,
      }])),
      ...(base ? { omt: base.source } : {}),
      dem: { type: 'raster-dem', tiles: [TERRAIN], tileSize: 256, maxzoom: 14, encoding: 'terrarium' },
    },
    ...(base ? { glyphs: base.glyphs } : {}),
    layers,
  };
}

type PinFeature = GeoJSON.Feature<GeoJSON.Point, { id: string; night: boolean; snap: boolean; rank: number }>;

function pinData(streams: Stream[], sweepFromLon: number): GeoJSON.FeatureCollection<GeoJSON.Point> {
  const sun = subsolarPoint(new Date());
  return {
    type: 'FeatureCollection',
    features: streams.map((s): PinFeature => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [s.longitude, s.latitude] },
      properties: {
        id: s.id,
        night: sunAltitude(s.latitude, s.longitude, sun) < -0.833,
        snap: s.kind === 'snapshot',
        // 0→1 around the globe eastward from the left limb: drives the first-load sweep.
        rank: ((((s.longitude - sweepFromLon) % 360) + 360) % 360) / 360,
      },
    })),
  };
}

const EMPTY: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };
const pt = (lon: number, lat: number, properties: GeoJSON.GeoJsonProperties): GeoJSON.Feature =>
  ({ type: 'Feature', geometry: { type: 'Point', coordinates: [lon, lat] }, properties });

const collection = (features: GeoJSON.Feature[]): GeoJSON.FeatureCollection => ({ type: 'FeatureCollection', features });

/** The Earth layer's sources, each rebuilt only when its own feed changes (fires are ~47k points). */
function fireData(fires: Fires | null | undefined) {
  const out: GeoJSON.Feature[] = [];
  const f = fires?.f ?? [];
  for (let i = 0; i + 2 < f.length; i += 3) out.push(pt(f[i + 1], f[i], { frp: f[i + 2] }));
  return collection(out);
}
/** Quakes up to `now`, their age in hours driving colour and fade. */
const quakeData = (quakes: Quake[] | null | undefined, now: number) => collection((quakes ?? []).filter((q) => q.at <= now)
  .map((q) => pt(q.lon, q.lat, { id: q.id, mag: q.mag, place: q.place, age: (now - q.at) / 3600_000, depth: q.depth })));
const eventData = (events: EarthEvent[] | null | undefined) => ({
  events: collection((events ?? []).map((e) => pt(e.lon, e.lat, {
    id: e.id, title: e.title, category: EVENT_LABELS[e.category] ?? e.category, color: EVENT_COLORS[e.category] ?? C.tertiary,
  }))),
  tracks: collection((events ?? []).filter((e) => e.track.length > 1).map((e) => ({
    type: 'Feature', geometry: { type: 'LineString', coordinates: e.track }, properties: { color: EVENT_COLORS[e.category] ?? C.tertiary },
  }))),
});

/** Layers a click or hover can land on, topmost first. */
const HIT_LAYERS = ['planes', 'pins', 'clusters', 'ships', 'radio', 'sats', 'quakes', 'events', 'airports', 'airport-labels'];

/** Satellites are placed at the moment on screen, while their elements still mean something there. */
const satTime = (time: number | null) => (time === null ? Date.now() : Math.abs(time - Date.now()) < 7 * 86400_000 ? time : null);

/** Opacity for the sweep at progress p (0→1), using each pin's / cluster's earliest rank. */
const reveal = (p: number): ExpressionSpecification =>
  ['min', 1, ['max', 0, ['*', 8, ['-', p, ['coalesce', ['get', 'minRank'], ['get', 'rank'], 0]]]]];

const AIRPORT_LAYERS = ['airport-areas', 'airport-runways', 'airports', 'airport-labels'];

const SWEEP_LAYERS = [
  ['cluster-glow', []],
  ['clusters', ['circle-opacity', 'circle-stroke-opacity']],
  ['cluster-count', ['icon-opacity']],
  ['pins', ['circle-opacity', 'circle-stroke-opacity']],
] as const;

export default function GlobeView(props: Props) {
  const { ref, streams, focus, flights, flightId, initialCamera, reducedMotion, rotate, intro, bottomInset, sky, time, planet, sats, satId, follow } = props;
  const [airport, setAirport] = useState<Airport | null>(null);
  const [airportFlights, setAirportFlights] = useState<Flight[]>([]);
  const visibleFlights = useMemo(() => {
    const all = new Map((flights ?? []).map((f) => [f.hex, f]));
    if (props.airports && airport) for (const f of airportFlights) {
      if (!all.has(f.hex) || all.get(f.hex)!.at < f.at) all.set(f.hex, f);
    }
    return [...all.values()];
  }, [flights, props.airports, airport, airportFlights]);
  const container = useRef<HTMLDivElement>(null);
  const hoverLabel = useRef<HTMLDivElement>(null);
  const halo = useRef<HTMLDivElement>(null);

  /**
   * MapLibre scales the globe up by 1/cos(centre latitude) but leaves `zoom` — and so the tile
   * level — where it was, so a pole-centred globe comes back several levels coarser than the same
   * globe seen from the equator: at 85° it drops to a single z0 tile for the whole planet.
   * Shrinking the declared tile size buys those levels back, and `tileSize` is re-read on every
   * tile-cover pass, so the change lands on the next frame.
   *
   * It is pinned to exactly POLAR_Z rather than left to run free: Esri stops carrying real imagery
   * in the top and bottom tile rows past z3 and serves flat filler there, which paints the cap as a
   * plain disc. `maxzoom` is clamped to match so nothing can overshoot into the filler.
   */
  const sharpenPoles = (map: MLMap) => {
    const src = map.getSource<RasterTileSource>('satellite');
    if (!src) return;
    const zoom = map.getZoom();
    const natural = Math.floor(zoom + 1); // the level MapLibre would pick for a 256px source
    const polar = Math.abs(map.getCenter().lat) >= 60 && natural < POLAR_Z;
    // floor(zoom + log2(512 / tileSize)) then lands on POLAR_Z exactly.
    const size = polar ? 256 >> Math.min(5, POLAR_Z - natural) : 256;
    const maxzoom = polar ? POLAR_Z : SATELLITE_MAXZOOM;
    if (src.tileSize === size && src.maxzoom === maxzoom) return;
    src.tileSize = size;
    src.maxzoom = maxzoom;
    map.triggerRepaint();
  };

  /**
   * Rim light at the limb. MapLibre's built-in atmosphere can't be tinted, so we find the
   * silhouette by projecting points outward from the view centre and ring it in CSS.
   */
  const placeHalo = (map: MLMap) => {
    const el = halo.current;
    if (!el) return;
    if (map.getZoom() >= 5) { el.style.opacity = '0'; return; }
    const c = map.getCenter();
    const mid = map.project(c);
    const bearing = c.lat > 0 ? Math.PI : 0; // walk toward the equator side, away from pole clipping
    let r = 0;
    for (let deg = 50; deg <= 90; deg += 1) {
      const d = (deg * Math.PI) / 180;
      const lat1 = (c.lat * Math.PI) / 180;
      const lat2 = Math.asin(Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(bearing));
      const p = map.project([c.lng, (lat2 * 180) / Math.PI]);
      r = Math.max(r, Math.hypot(p.x - mid.x, p.y - mid.y));
    }
    const visible = map.getZoom() < 5 && r > 20;
    el.style.opacity = visible ? '1' : '0';
    if (!visible) return;
    const size = 2 * r + 80;
    el.style.width = el.style.height = `${size}px`;
    el.style.transform = `translate(${mid.x - size / 2}px, ${mid.y - size / 2}px)`;
    el.style.background = `radial-gradient(circle closest-side, transparent ${r - 1}px, rgba(145,196,240,0.4) ${r}px, rgba(90,150,220,0.12) ${r + 4}px, transparent ${r + 18}px)`;
  };
  /**
   * The descent into 3D: tilt and rotation unlock as the globe gives way to a landscape (pitch up to
   * 70° by z8.5), real terrain from z8 (off again below 7.5, so it doesn't flicker at the threshold),
   * buildings from z14, and a sky at the horizon. Zooming back out past z4 turns north up again.
   */
  const apply3d = (map: MLMap) => {
    if (!styled.current) return; // terrain and sky can't be set before the style is in
    const on = cb.current.sky.terrain;
    const quality = cb.current.sky.quality ?? 'automatic';
    const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 8;
    const modest = memory <= 4 || (navigator.hardwareConcurrency || 8) <= 4;
    const detailed = quality === 'enhanced' || quality === 'photorealistic' || (quality === 'automatic' && !modest);
    const ratio = Math.min(window.devicePixelRatio || 1, detailed ? 1.5 : 1);
    if (map.getPixelRatio() !== ratio) map.setPixelRatio(ratio);
    const z = map.getZoom();
    const cap = on ? Math.round(Math.max(0, Math.min(70, (z - 5) * 20))) : 0;
    if (map.getMaxPitch() !== cap) map.setMaxPitch(cap);
    const rotate = on && z >= 5;
    if (rotate !== map.dragRotate.isEnabled()) {
      if (rotate) { map.dragRotate.enable(); map.touchZoomRotate.enableRotation(); }
      else { map.dragRotate.disable(); map.touchZoomRotate.disableRotation(); }
    }
    const has = !!map.getTerrain();
    const want = on && z >= (has ? 7.5 : 8);
    if (want !== has) {
      map.setTerrain(want ? { source: 'dem', exaggeration: 1 } : null);
    }
    const c = map.getCenter();
    const altitude = sunAltitude(c.lat, c.lng, subsolarPoint(new Date()));
    const lighting = lightingMode(cb.current.sky);
    const night = lighting === 'night' || (lighting === 'automatic' && altitude < -6);
    const skyKey = `${want}:${night}`;
    if (skyKey !== appliedHorizon.current) {
      appliedHorizon.current = skyKey;
      const colors = night ? SKY_NIGHT : SKY_DAY;
      map.setSky(want ? {
        ...colors, ...SKY_BLEND,
        'horizon-color': colors['sky-color'], 'fog-color': colors['sky-color'], 'fog-ground-blend': 1,
      } : SKY_OFF);
      map.setLight({ anchor: 'map', color: night ? '#A8BAD7' : '#FFF5E4', intensity: night ? 0.18 : 0.45, position: [1.5, 210, night ? 80 : 35] });
    }
    const visibility = on && detailed ? 'visible' : 'none';
    if (map.getLayer('buildings') && map.getLayoutProperty('buildings', 'visibility') !== visibility) {
      map.setLayoutProperty('buildings', 'visibility', visibility);
    }
    if (map.getLayer('buildings')) {
      const city = quality === 'photorealistic' ? detailedCity(map) : null;
      const opacity = city === 'tokyo' ? 0.32 : city === 'helsinki' ? 0.2 : 0.96;
      if (map.getPaintProperty('buildings', 'fill-extrusion-opacity') !== opacity) {
        map.setPaintProperty('buildings', 'fill-extrusion-opacity', opacity);
      }
    }
    if (z < 4 && map.getBearing() !== 0 && !map.isMoving()) map.easeTo({ bearing: 0, duration: 400 });
  };
  const mapRef = useRef<MLMap | null>(null);
  const appliedHorizon = useRef('');
  const styled = useRef(false);
  const markerRef = useRef<Marker | null>(null);
  const rotating = useRef(false);
  const streamsRef = useRef<Stream[]>([]);
  const streamVectors = useRef(new Float32Array(0));
  const flightsRef = useRef<Flight[]>([]);
  const shipsById = useRef(new Map<number, Ship>());
  const sweepFrom = useRef(0);
  const cb = useRef(props);
  cb.current = props;
  const satsRef = useRef<Sat[]>([]);

  /** Every satellite where it is now; the open one with its ground track and footprint (and the camera, when following). */
  const drawSats = (map: MLMap) => {
    const src = map.getSource<GeoJSONSource>('sats');
    if (!src) return;
    const list = satsRef.current;
    const at = satTime(cb.current.time);
    const clear = (ids: string[]) => { for (const id of ids) map.getSource<GeoJSONSource>(id)?.setData(EMPTY); };
    if (!list.length || at === null) { clear(['sats', 'sat-track', 'sat-foot']); return; }
    const date = new Date(at);
    const pos = positions(list, date);
    const features: GeoJSON.Feature[] = [];
    for (let i = 0; i < list.length; i++) {
      if (Number.isNaN(pos[3 * i])) continue;
      features.push(pt(pos[3 * i + 1], pos[3 * i], { id: list[i].id, name: list[i].name, g: list[i].group, alt: Math.round(pos[3 * i + 2]) }));
    }
    src.setData({ type: 'FeatureCollection', features });
    const sel = list.find((x) => x.id === cb.current.satId);
    const p = sel && subpoint(sel, date);
    if (!sel || !p) { clear(['sat-track', 'sat-foot']); return; }
    const per = periodMin(sel);
    map.getSource<GeoJSONSource>('sat-track')?.setData({
      type: 'Feature', properties: {}, geometry: { type: 'MultiLineString', coordinates: groundTrack(sel, date, per * 0.4, per, per / 180) },
    });
    map.getSource<GeoJSONSource>('sat-foot')?.setData({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: footprint(p) } });
    if (cb.current.follow && cb.current.time === null && !map.isMoving()) {
      map.easeTo({ center: [p.lon, p.lat], duration: 1900, easing: (x) => x });
    }
  };
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    const c = map.getCenter();
    cb.current.onCamera({ lon: c.lng, lat: c.lat, zoom: map.getZoom(), bearing: map.getBearing(), pitch: map.getPitch() });
  }, [ready]);
  /** A fly requested before the map existed (e.g. a shared link that resolves before the map loads). */
  const pendingFly = useRef<[number, number, 'near' | 'travel'] | null>(null);
  const flyOpts = useRef({ bottomInset, reducedMotion });
  flyOpts.current = { bottomInset, reducedMotion };

  const fly = (map: MLMap, lon: number, lat: number, mode: 'near' | 'travel') => {
    rotating.current = false;
    const center: [number, number] = [lon, lat];
    const padding = { top: 0, left: 0, right: 0, bottom: flyOpts.current.bottomInset };
    const zoom = mode === 'travel' ? 5 : Math.max(map.getZoom(), 3.5);
    if (flyOpts.current.reducedMotion) map.jumpTo({ center, zoom, padding });
    else if (mode === 'travel') map.flyTo({ center, zoom, padding, duration: 1400, curve: 1.6, easing: ease, essential: true });
    else map.easeTo({ center, zoom, padding, duration: 600, easing: ease });
  };
  const [mlLib, setMlLib] = useState<typeof import('maplibre-gl') | null>(null);

  // ── map lifecycle ──────────────────────────────────────────────────────────
  useEffect(() => {
    let cancelled = false;
    let raf = 0;
    let minuteTimer = 0;
    let planeTimer = 0;
    let satTimer = 0;
    let pending = 0;
    let map: MLMap | null = null;

    (async () => {
      const [ml, base] = await Promise.all([import('maplibre-gl'), loadBase()]);
      const el = container.current;
      if (cancelled || !el) return;
      setMlLib(ml);

      const mono = getComputedStyle(document.documentElement).getPropertyValue('--font-geist-mono').trim() || 'monospace';
      await document.fonts.load(`500 10px ${mono}`).catch(() => undefined);

      const zoom = initialCamera?.zoom ?? fitZoom(el);
      const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
      const modest = navigator.hardwareConcurrency <= 4 || (memory !== undefined && memory <= 4);
      // MapLibre 6's worker is a separate module; Next cannot resolve its package-relative URL.
      ml.setWorkerUrl('/vendor/maplibre-gl-worker.mjs');
      registerSky(ml);
      map = new ml.Map({
        container: el,
        style: buildStyle(base),
        center: initialCamera ? [initialCamera.lon, initialCamera.lat] : [-30, 20],
        zoom,
        minZoom: 0.5,
        maxZoom: 18,
        bearing: initialCamera?.bearing ?? 0,
        pitch: initialCamera?.pitch ?? 0,
        maxPitch: initialCamera?.pitch ?? 0, // raised with zoom by apply3d
        attributionControl: false,
        dragRotate: false, // enabled once zoomed in, by apply3d
        fadeDuration: 0,
        // Bound GPU fill and tile memory on integrated graphics, while keeping CSS text sharp.
        pixelRatio: Math.min(window.devicePixelRatio || 1, modest ? 1 : 1.5),
        maxTileCacheSize: modest ? 96 : 192,
        // Keep coarse imagery arriving underneath detailed tiles during a zoom.
        cancelPendingTileRequestsWhileZooming: false,
      });
      map.touchZoomRotate.disableRotation();
      // Imagery tiles over open ocean, outside a satellite's disk or past a layer's newest date fail;
      // that's expected, not an error.
      map.on('error', (e) => {
        const id = (e as { sourceId?: string }).sourceId;
        if (id && (id === 'satellite' || OVERLAY_IDS.has(id))) sourceStatus(`Map tiles · ${id}`, id === 'satellite' ? 0 : 300000, 'error');
        if (id === 'satellite' || id?.startsWith('weather-') || (id && OVERLAY_IDS.has(id))) return;
        console.error(e.error);
      });
      mapRef.current = map;
      const sourceTimes = new Map<string, number>();
      map.on('sourcedata', (e) => {
        const id = e.sourceId;
        if (!e.isSourceLoaded || !id || (id !== 'satellite' && !OVERLAY_IDS.has(id)) || (map?.getLayer(id) && map.getLayoutProperty(id, 'visibility') === 'none')) return;
        if (Date.now() - (sourceTimes.get(id) ?? 0) < 30000) return;
        sourceTimes.set(id, Date.now()); sourceStatus(`Map tiles · ${id}`, id === 'satellite' ? 0 : 300000, 'ok');
      });
      sweepFrom.current = (initialCamera?.lon ?? -30) - 90;

      // Cluster counts are drawn in Geist Mono via canvas, since map glyph servers only carry sans fonts.
      map.on('styleimagemissing', (e) => {
        if (!map || !e.id.startsWith('n:')) return;
        const text = e.id.slice(2);
        const dpr = Math.min(3, Math.ceil(window.devicePixelRatio || 1));
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        const font = `500 ${10 * dpr}px ${mono}`;
        ctx.font = font;
        canvas.width = Math.ceil(ctx.measureText(text).width) + 2 * dpr;
        canvas.height = 14 * dpr;
        ctx.font = font;
        ctx.fillStyle = C.primary;
        ctx.textBaseline = 'middle';
        ctx.fillText(text, dpr, canvas.height / 2 + dpr * 0.5);
        map.addImage(e.id, ctx.getImageData(0, 0, canvas.width, canvas.height), { pixelRatio: dpr });
      });

      // 'style.load', not 'load': 'load' waits for every initial satellite tile, which can keep pins
      // off the globe for seconds on a slow connection.
      map.once('style.load', () => {
        if (!map) return;
        // The Earth layer sits beneath every pin: fires glow, storms trail their tracks, quakes ring by age.
        for (const id of ['fires', 'quakes', 'events', 'tracks']) map.addSource(id, { type: 'geojson', data: EMPTY });
        map.addLayer({
          id: 'fires', type: 'circle', source: 'fires',
          paint: {
            'circle-radius': ['interpolate', ['linear'], ['zoom'],
              1, ['interpolate', ['linear'], ['get', 'frp'], 0, 0.9, 100, 2.2, 1000, 3.6],
              9, ['interpolate', ['linear'], ['get', 'frp'], 0, 3, 100, 6, 1000, 10]],
            'circle-color': ['interpolate', ['linear'], ['get', 'frp'], 0, C.fireLow, 30, C.fire, 300, C.fireHot],
            'circle-blur': 0.6, 'circle-opacity': 0.85,
          },
        });
        map.addLayer({
          id: 'tracks', type: 'line', source: 'tracks',
          paint: { 'line-color': ['get', 'color'], 'line-width': 1.5, 'line-opacity': 0.7, 'line-dasharray': [2, 2] },
        });
        map.addLayer({
          id: 'quakes', type: 'circle', source: 'quakes',
          paint: {
            'circle-radius': ['interpolate', ['exponential', 1.6], ['get', 'mag'], 2.5, 2.5, 5, 7, 7, 16, 9, 30],
            // Red under an hour old, orange under six, amber for the rest of the day.
            'circle-color': ['step', ['get', 'age'], C.emergency, 1, C.quake, 6, C.plane],
            'circle-opacity': ['interpolate', ['linear'], ['get', 'age'], 0, 0.7, 24, 0.25],
            'circle-stroke-width': 1, 'circle-stroke-color': ['step', ['get', 'age'], C.emergency, 1, C.quake, 6, C.plane],
          },
        });
        map.addLayer({
          id: 'events', type: 'circle', source: 'events',
          paint: { 'circle-radius': 5.5, 'circle-color': ['get', 'color'], 'circle-stroke-width': 1.5, 'circle-stroke-color': C.void },
        });

        // Everything in orbit, beneath the pins: ~16,600 dots, the stations ringed.
        for (const id of ['sats', 'sat-track', 'sat-foot']) map.addSource(id, { type: 'geojson', data: EMPTY });
        map.addLayer({ id: 'sat-foot', type: 'line', source: 'sat-foot', paint: { 'line-color': C.sat, 'line-width': 1, 'line-opacity': 0.55, 'line-dasharray': [3, 3] } });
        map.addLayer({ id: 'sat-track', type: 'line', source: 'sat-track', paint: { 'line-color': C.sat, 'line-width': 1.2, 'line-opacity': 0.75 } });
        map.addLayer({
          id: 'sats', type: 'circle', source: 'sats',
          paint: {
            'circle-radius': satRadius(-1),
            'circle-color': ['match', ['get', 'g'], 'station', C.accent, 'starlink', C.starlink, 'gnss', C.gnss, 'geo', C.geo, C.sat],
            'circle-opacity': ['match', ['get', 'g'], 'starlink', 0.55, 0.9],
            'circle-stroke-width': satStroke(-1), 'circle-stroke-color': satStrokeColor(-1),
          },
        });

        map.addSource('radio', { type: 'geojson', data: EMPTY });
        map.addLayer({
          id: 'radio', type: 'circle', source: 'radio',
          paint: {
            'circle-radius': ['interpolate', ['linear'], ['zoom'], 1, 2, 8, 4.5],
            'circle-color': C.radio, 'circle-opacity': 0.85,
            'circle-stroke-width': 0.5, 'circle-stroke-color': C.void,
          },
        });

        map.addSource('streams', {
          type: 'geojson',
          data: { type: 'FeatureCollection', features: [] },
          cluster: true,
          clusterRadius: 45,
          clusterMaxZoom: 8,
          clusterProperties: { minRank: ['min', ['get', 'rank']] },
        });
        const op = intro ? reveal(0) : 1;
        const hovered: ExpressionSpecification = ['boolean', ['feature-state', 'hover'], false];
        const radius: ExpressionSpecification = ['step', ['get', 'point_count'], 14, 10, 18, 100, 23];
        map.addLayer({
          id: 'cluster-glow', type: 'circle', source: 'streams', filter: ['has', 'point_count'],
          paint: { 'circle-radius': ['+', radius, 5], 'circle-color': C.accent, 'circle-blur': 0.6, 'circle-opacity': ['case', hovered, 0.18, 0] },
        });
        map.addLayer({
          id: 'clusters', type: 'circle', source: 'streams', filter: ['has', 'point_count'],
          paint: {
            'circle-radius': radius, 'circle-color': C.raised, 'circle-stroke-width': 1,
            'circle-stroke-color': ['case', hovered, C.accent, C.accentMuted],
            'circle-opacity': op, 'circle-stroke-opacity': op,
          },
        });
        map.addLayer({
          id: 'cluster-count', type: 'symbol', source: 'streams', filter: ['has', 'point_count'],
          layout: { 'icon-image': ['concat', 'n:', ['get', 'point_count_abbreviated']], 'icon-allow-overlap': true, 'icon-ignore-placement': true },
          paint: { 'icon-opacity': op },
        });
        map.addLayer({
          id: 'pins', type: 'circle', source: 'streams', filter: ['!', ['has', 'point_count']],
          paint: {
            // Snapshot cameras are smaller: present, but visually secondary to live video.
            'circle-radius': ['case', ['get', 'snap'], 3, 4.5],
            'circle-color': ['case', ['get', 'night'], C.night, C.live],
            'circle-stroke-width': 1, 'circle-stroke-color': C.void,
            'circle-opacity': op, 'circle-stroke-opacity': op,
          },
        });

        map.addSource('ship-trail', { type: 'geojson', data: EMPTY });
        map.addLayer({ id: 'ship-trail', type: 'line', source: 'ship-trail',
          paint: { 'line-color': C.accent, 'line-width': 2, 'line-opacity': 0.75, 'line-dasharray': [2, 1] } });
        map.addSource('ships', { type: 'geojson', data: EMPTY });
        map.addLayer({ id: 'ships', type: 'circle', source: 'ships',
          paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 1, 1.3, 5, 2.5, 9, 4],
            'circle-color': C.accent, 'circle-opacity': 0.72,
            'circle-stroke-color': C.void, 'circle-stroke-width': 0.6 } });

        const planeImg = planeIcon(2);
        if (planeImg) map.addImage('plane', planeImg, { pixelRatio: 2, sdf: true });
        map.addSource('planes', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
        map.addLayer({
          id: 'planes', type: 'symbol', source: 'planes',
          layout: {
            'icon-image': 'plane', 'icon-rotate': ['get', 'track'], 'icon-rotation-alignment': 'map',
            'icon-allow-overlap': true, 'icon-ignore-placement': true, 'icon-size': planeSize(''),
          },
          paint: { 'icon-color': planeColor(''), 'icon-opacity': ['interpolate', ['linear'], ['get', 'age'], 0, 1, 2, 0.9, 10, 0.45, 20, 0.3],
            'icon-halo-color': C.void, 'icon-halo-width': 1 },
        });
        // The night shade: one canvas over the whole world, under the city lights (see drawShade).
        shadeCanvas.current = document.createElement('canvas');
        drawShade(shadeCanvas.current, Date.now());
        map.addSource('shade', { type: 'canvas', canvas: shadeCanvas.current, coordinates: SHADE_COORDS, animate: false });
        map.addLayer({
          id: 'shade', type: 'raster', source: 'shade', maxzoom: 11, layout: { visibility: 'none' },
          paint: { 'raster-opacity': fadeBy(8, 11), 'raster-fade-duration': 0 },
        }, 'night');

        map.addSource('airport-selection', { type: 'geojson', data: EMPTY });
        map.addLayer({
          id: 'airport-selection', type: 'circle', source: 'airport-selection',
          paint: { 'circle-radius': 13, 'circle-color': C.accent, 'circle-opacity': 0.15,
            'circle-stroke-color': C.accent, 'circle-stroke-width': 3 },
        });
        styled.current = true;
        setReady(true);
      });

      // Night-side pins follow the sun every five minutes, without constantly rebuilding clusters.
      minuteTimer = window.setInterval(() => {
        if (document.hidden || !map?.getSource('streams')) return;
        map.getSource<GeoJSONSource>('streams')?.setData(pinData(streamsRef.current, sweepFrom.current));
      }, 300_000);

      // Aircraft move between polls; give dragging and background tabs priority over these updates.
      planeTimer = window.setInterval(() => {
        if (!document.hidden && !map?.isMoving() && flightsRef.current.length) map?.getSource<GeoJSONSource>('planes')?.setData(planeData(flightsRef.current, Date.now()));
      }, modest ? 2000 : 1000);
      // Satellites by SGP4 every 2 s (~30 ms for all of them); Starlink moves ~15 km in that time.
      satTimer = window.setInterval(() => { if (!document.hidden && map && satsRef.current.length) drawSats(map); }, modest ? 4000 : 2000);

      // ── interaction ──
      let hoverCluster: number | string | undefined;
      const setClusterHover = (id: number | string | undefined) => {
        if (!map || id === hoverCluster) return;
        if (hoverCluster !== undefined) map.setFeatureState({ source: 'streams', id: hoverCluster }, { hover: false });
        if (id !== undefined) map.setFeatureState({ source: 'streams', id }, { hover: true });
        hoverCluster = id;
      };

      map.on('mousemove', (e) => {
        if (!map) return;
        readout.set({ cursor: { lat: e.lngLat.lat, lon: e.lngLat.lng } });
        const hit = map.getLayer('planes') ? map.queryRenderedFeatures(e.point, { layers: HIT_LAYERS.filter((id) => map!.getLayer(id)) })[0] : undefined;
        map.getCanvas().style.cursor = hit ? 'pointer' : cb.current.dossier ? 'crosshair' : '';
        setClusterHover(hit?.layer.id === 'clusters' ? hit.id : undefined);
        const label = hoverLabel.current;
        if (!label) return;
        const s = hit?.layer.id === 'pins' ? streamsRef.current.find((x) => x.id === hit.properties.id) : undefined;
        const f = hit?.layer.id === 'planes' ? flightsRef.current.find((x) => x.hex === hit.properties.hex) : undefined;
        const ship = hit?.layer.id === 'ships' ? shipsById.current.get(Number(hit.properties.mmsi)) : undefined;
        const q = hit?.layer.id === 'quakes' ? hit.properties : undefined;
        const ev = hit?.layer.id === 'events' ? hit.properties : undefined;
        const sat = hit?.layer.id === 'sats' ? hit.properties : undefined;
        const fm = hit?.layer.id === 'radio' ? hit.properties : undefined;
        const ap = hit && ['airports', 'airport-labels'].includes(hit.layer.id) ? hit.properties : undefined;
        const text = ap ? [String(ap['name:en'] || ap.name || 'Airport'), [ap.iata, ap.icao, ap.class].filter(Boolean).join(' · ')]
          : s ? [s.name, `${s.place} · ${s.country}`]
          : f ? [f.callsign, `${f.type ?? '—'} · ${formatAlt(f)} · ${Math.round(f.gs)} kt`]
          : ship ? [ship.name || `MMSI ${ship.mmsi}`, `${shipType(ship.type)} · ${ship.speed?.toFixed(1) ?? '—'} kt`]
          : q ? [`M${Number(q.mag).toFixed(1)} earthquake`, `${q.place} · ${ago(Number(q.age))}`]
          : ev ? [String(ev.title), String(ev.category)]
          : fm ? [String(fm.name), [fm.cc, fm.tags].filter(Boolean).join(' · ') || 'Radio']
          : sat ? [String(sat.name), `${GROUP_LABEL[sat.g as Sat['group']]} · ${Number(sat.alt).toLocaleString('en-US')} km up`]
          : null;
        if (text) {
          label.firstElementChild!.textContent = text[0];
          label.lastElementChild!.textContent = text[1];
          label.style.transform = `translate(${e.point.x + 12}px, ${e.point.y - 10}px)`;
          label.style.opacity = '1';
        } else {
          label.style.opacity = '0';
        }
      });
      map.on('mouseout', () => {
        readout.set({ cursor: null });
        setClusterHover(undefined);
        if (hoverLabel.current) hoverLabel.current.style.opacity = '0';
      });

      for (const layer of base ? ['airports', 'airport-labels'] : []) map.on('click', layer, (e) => {
        if (!map || !cb.current.airports || cb.current.explore.measureMode !== 'off') return;
        const feature = e.features?.[0];
        if (feature?.geometry.type !== 'Point') return;
        const p = feature.properties;
        let lon = feature.geometry.coordinates[0];
        while (Math.abs(e.lngLat.lng - lon) > 180) lon += e.lngLat.lng > lon ? 360 : -360;
        setAirportFlights([]);
        setAirport({ name: String(p['name:en'] || p.name || 'Airport'), code: [p.iata, p.icao].filter(Boolean).join(' / '),
          kind: String(p.class || 'Airport'), lon, lat: feature.geometry.coordinates[1] });
      });

      map.on('click', 'pins', (e) => {
        if (cb.current.explore.measureMode !== 'off') return;
        const id = e.features?.[0]?.properties.id;
        if (typeof id === 'string') cb.current.onSelect(id);
      });
      map.on('click', 'planes', (e) => {
        if (cb.current.explore.measureMode !== 'off') return;
        const hex = e.features?.[0]?.properties.hex;
        const flight = flightsRef.current.find((f) => f.hex === hex);
        if (flight) cb.current.onFlight(flight);
      });
      map.on('click', 'ships', (e) => {
        if (cb.current.explore.measureMode !== 'off') return;
        if (map?.queryRenderedFeatures(e.point, { layers: ['planes', 'pins', 'clusters'] }).length) return;
        const ship = shipsById.current.get(Number(e.features?.[0]?.properties.mmsi));
        if (ship) cb.current.onShip(ship);
      });
      map.on('click', 'radio', (e) => {
        if (cb.current.explore.measureMode !== 'off') return;
        const id = e.features?.[0]?.properties.id;
        if (map?.queryRenderedFeatures(e.point, { layers: ['planes', 'pins', 'clusters'] }).length) return;
        if (typeof id === 'string') cb.current.onRadio(id);
      });
      map.on('click', 'sats', (e) => {
        if (cb.current.explore.measureMode !== 'off') return;
        const id = e.features?.[0]?.properties.id;
        if (map?.queryRenderedFeatures(e.point, { layers: ['planes', 'pins', 'clusters'] }).length) return;
        if (id !== undefined) cb.current.onSatellite(Number(id));
      });
      // Any hand on the globe ends following.
      for (const ev of ['mousedown', 'touchstart', 'wheel'] as const) {
        map.on(ev, () => { if (cb.current.follow) cb.current.onUnfollow(); });
      }
      // A quake or event opens the dossier on the spot: weather, nearby cameras, aircraft, history.
      for (const layer of ['quakes', 'events']) {
        map.on('click', layer, (e) => {
          if (cb.current.explore.measureMode !== 'off') return;
          const g = e.features?.[0]?.geometry;
          if (g?.type === 'Point' && !map?.queryRenderedFeatures(e.point, { layers: ['planes', 'pins', 'clusters'] }).length) {
            cb.current.onDossier(g.coordinates[1], g.coordinates[0]);
          }
        });
      }
      map.on('click', (e) => {
        if (cb.current.explore.measureMode !== 'off') { cb.current.explore.onMeasurePoint(e.lngLat.lng, e.lngLat.lat); return; }
        if (!map || !cb.current.dossier) return;
        if (map.queryRenderedFeatures(e.point, { layers: [...HIT_LAYERS, 'intel-points', 'intel-clusters'].filter((id) => map!.getLayer(id)) }).length) return;
        cb.current.onDossier(e.lngLat.lat, e.lngLat.lng);
      });
      map.on('click', 'clusters', async (e) => {
        if (cb.current.explore.measureMode !== 'off') return;
        const f = e.features?.[0];
        if (!map || !f || f.geometry.type !== 'Point') return;
        const zoom = await map.getSource<GeoJSONSource>('streams')!.getClusterExpansionZoom(f.properties.cluster_id);
        const center = f.geometry.coordinates as [number, number];
        if (reducedMotion) map.jumpTo({ center, zoom });
        else map.flyTo({ center, zoom, duration: 600, easing: ease });
      });

      // ── auto-rotation: until the first touch, never again ──
      const stop = () => { rotating.current = false; cancelAnimationFrame(raf); };
      if (rotate && !modest) {
        rotating.current = true;
        let last = performance.now();
        const spin = (t: number) => {
          if (!rotating.current || !map) return;
          if (document.hidden || t - last < 33) { if (document.hidden) last = t; raf = requestAnimationFrame(spin); return; }
          const c = map.getCenter();
          map.setCenter([c.lng - (t - last) * 0.0025, c.lat]);
          last = t;
          raf = requestAnimationFrame(spin);
        };
        raf = requestAnimationFrame(spin);
      }
      for (const ev of ['mousedown', 'touchstart', 'wheel'] as const) map.on(ev, stop);

      // ── readouts ──
      let lastCount = -Infinity;
      const countInView = () => {
        pending = 0;
        if (!map) return;
        placeHalo(map);
        sharpenPoles(map);
        apply3d(map);
        // The status count can update four times a second; scanning 60k cameras every frame stalls dragging.
        const now = performance.now();
        if (now - lastCount < 250) return;
        lastCount = now;
        const c = map.getCenter();
        const bounds = map.getBounds();
        const zoom = map.getZoom();
        const [x, y, z] = unitVector(c.lat, c.lng);
        let n = 0;
        for (let i = 0; i < streamsRef.current.length; i++) {
          const s = streamsRef.current[i];
          // On a globe, "in view" = on the visible hemisphere and inside the viewport bounds
          // (bounds first: it's the cheap test, and rejects almost everything once zoomed in).
          if (zoom > 3 && !bounds.contains([s.longitude, s.latitude])) continue;
          const j = i * 3;
          if (x * streamVectors.current[j] + y * streamVectors.current[j + 1] + z * streamVectors.current[j + 2] < MIN_VIEW_DOT) continue;
          n++;
        }
        readout.set({ inView: n, zoom });
      };
      map.on('move', () => { if (!pending) pending = requestAnimationFrame(countInView); });
      map.on('moveend', () => {
        if (!map) return;
        if (!rotating.current) lastCount = -Infinity;
        countInView();
        if (rotating.current) return;
        const c = map.getCenter();
        cb.current.onCamera({ lon: c.lng, lat: c.lat, zoom: map.getZoom(), bearing: map.getBearing(), pitch: map.getPitch() });
      });
      map.once('idle', countInView);
      map.once('style.load', countInView);
      if (pendingFly.current) { const [lon, lat, m] = pendingFly.current; pendingFly.current = null; fly(map, lon, lat, m); }
    })();

    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      cancelAnimationFrame(pending);
      clearInterval(minuteTimer);
      clearInterval(planeTimer);
      clearInterval(satTimer);
      markerRef.current?.remove();
      map?.remove();
      mapRef.current = null;
      styled.current = false;
    };
    // The map is created once; later prop changes are applied by the effects below.
  }, []);

  // Stream open city tiles only for close views; mapped buildings fill any data gaps.
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map || sky.quality !== 'photorealistic' || !sky.terrain) return;
    let manager: ThreeDManager | null = null;
    let loading = false;
    let failedCity: DetailedCity | null = null;
    let generation = 0;
    let disposed = false;
    let currentCity: DetailedCity | null = null;
    const clear = () => {
      generation++;
      loading = false;
      if (mapRef.current === map && map.getLayer('city-photogrammetry')) map.removeLayer('city-photogrammetry');
      manager?.destroy();
      manager = null;
      currentCity = null;
    };
    const update = () => {
      const city = detailedCity(map);
      if (!city) { if (manager || loading) clear(); return; }
      if (currentCity && currentCity !== city) clear();
      if (manager || loading || failedCity === city) return;
      loading = true;
      currentCity = city;
      const request = ++generation;
      void (async () => {
        let next: ThreeDManager | null = null;
        try {
          const { ThreeDManager } = await import('maplibre-gl-three');
          next = new ThreeDManager();
          await next.init();
          if (disposed || request !== generation || detailedCity(map) !== city) { next.destroy(); return; }
          const layer = next.createLayer({ id: 'city-photogrammetry' });
          map.addLayer(layer, 'events');
          manager = next;
          await layer.load3dTiles({ tilesetUrl: CITY_TILESETS[city] });
          if (disposed || request !== generation) return;
        } catch (error) {
          if (request === generation && !disposed) {
            failedCity = city;
            console.warn(`${city} textured city tiles unavailable; keeping mapped buildings.`, error);
            clear();
          } else next?.destroy();
        } finally {
          if (request === generation) loading = false;
        }
      })();
    };
    map.on('moveend', update);
    update();
    return () => { disposed = true; map.off('moveend', update); clear(); };
  }, [ready, sky.quality, sky.terrain]);

  // ── pins ───────────────────────────────────────────────────────────────────
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map || !streams) return;
    streamsRef.current = streams;
    const vectors = new Float32Array(streams.length * 3);
    streams.forEach((s, i) => {
      const [x, y, z] = unitVector(s.latitude, s.longitude);
      vectors[i * 3] = x;
      vectors[i * 3 + 1] = y;
      vectors[i * 3 + 2] = z;
    });
    streamVectors.current = vectors;
    map.getSource<GeoJSONSource>('streams')?.setData(pinData(streams, sweepFrom.current));
    map.once('idle', () => map.fire('move'));
  }, [ready, streams]);

  // ── sky: each overlay's tiles for this moment; hidden layers fetch nothing ─
  const now = useClock(5 * 60_000);
  const frames = useGeoFrames(ready && sky.live);
  const aurora = useAurora(ready && sky.aurora);
  const applied = useRef<Record<string, string>>({});
  const shadeCanvas = useRef<HTMLCanvasElement | null>(null);
  const minute = useClock(60_000);
  const shadeAt = useRef(0);
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map || !shadeCanvas.current) return;
    const lighting = lightingMode(sky);
    map.setLayoutProperty('shade', 'visibility', lighting !== 'day' ? 'visible' : 'none');
    const at = time ?? minute;
    const key = lighting === 'night' ? -1 : at;
    if (lighting === 'day' || key === shadeAt.current) return;
    shadeAt.current = key;
    drawShade(shadeCanvas.current, at, lighting === 'night');
    // A still canvas source re-uploads only while playing: play for one frame.
    const src = map.getSource<CanvasSource>('shade');
    src?.play();
    map.once('render', () => src?.pause());
  }, [ready, sky.night, sky.lighting, time, minute]);
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    const want = skyTiles(sky, { t: time, now, frames, aurora });
    for (const { id } of OVERLAYS) {
      const tiles = want[id];
      // Tiles first: a layer made visible with its placeholder URL would request it.
      if (tiles && applied.current[id] !== tiles[0]) {
        map.getSource<RasterTileSource>(id)?.setTiles(tiles);
        applied.current[id] = tiles[0];
      }
      const visibility = tiles ? 'visible' : 'none';
      if (map.getLayoutProperty(id, 'visibility') !== visibility) map.setLayoutProperty(id, 'visibility', visibility);
    }
  }, [ready, sky, time, now, frames, aurora]);

  useEffect(() => {
    if (!airport) return;
    const clear = (e: KeyboardEvent) => { if (e.key === 'Escape') setAirport(null); };
    document.addEventListener('keydown', clear);
    return () => document.removeEventListener('keydown', clear);
  }, [airport]);

  useEffect(() => {
    const map = mapRef.current;
    if (!props.airports) setAirport(null);
    if (!ready || !map) return;
    for (const id of AIRPORT_LAYERS) {
      if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', props.airports ? 'visible' : 'none');
    }
    map.getSource<GeoJSONSource>('airport-selection')?.setData(props.airports && airport ? {
      type: 'FeatureCollection', features: [pt(airport.lon, airport.lat, {})],
    } : EMPTY);
  }, [ready, props.airports, airport]);

  // ── aircraft ───────────────────────────────────────────────────────────────
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    flightsRef.current = visibleFlights;
    map.getSource<GeoJSONSource>('planes')?.setData(planeData(flightsRef.current, Date.now()));
  }, [ready, visibleFlights]);
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    map.setLayoutProperty('planes', 'icon-size', planeSize(flightId ?? ''));
    map.setPaintProperty('planes', 'icon-color', planeColor(flightId ?? ''));
  }, [ready, flightId]);

  // ── AIS ships and the selected vessel's received track ────────────────────
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    shipsById.current = new Map((props.ships ?? []).map((s) => [s.mmsi, s]));
    map.getSource<GeoJSONSource>('ships')?.setData(shipData(props.ships ?? []));
  }, [ready, props.ships]);
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    map.getSource<GeoJSONSource>('ship-trail')?.setData(props.shipId && props.shipTrail.length
      ? { type: 'Feature', geometry: { type: 'MultiLineString', coordinates: props.shipTrail }, properties: {} }
      : EMPTY);
    map.setPaintProperty('ships', 'circle-color', ['case', ['==', ['get', 'mmsi'], props.shipId ?? -1], C.live, C.accent]);
  }, [ready, props.shipId, props.shipTrail]);

  // ── 3D: re-applied on every move; this catches the Sky menu's toggle ──────
  useEffect(() => {
    const map = mapRef.current;
    if (ready && map) apply3d(map);
    // apply3d reads the toggle through cb.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, sky.terrain, sky.quality, sky.night, sky.lighting, minute]);

  // ── radio ──────────────────────────────────────────────────────────────────
  const { stations, radioId } = props;
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    map.getSource<GeoJSONSource>('radio')?.setData({
      type: 'FeatureCollection',
      features: (stations ?? []).map((s) => pt(s.lon, s.lat, { id: s.id, name: s.name, cc: s.cc, tags: s.tags })),
    });
  }, [ready, stations]);
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    const on: ExpressionSpecification = ['==', ['get', 'id'], radioId ?? ''];
    map.setPaintProperty('radio', 'circle-stroke-width', ['case', on, 2, 0.5]);
    map.setPaintProperty('radio', 'circle-stroke-color', ['case', on, C.primary, C.void]);
  }, [ready, radioId]);

  // ── satellites ─────────────────────────────────────────────────────────────
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    satsRef.current = sats ?? [];
    map.setPaintProperty('sats', 'circle-radius', satRadius(satId ?? -1));
    map.setPaintProperty('sats', 'circle-stroke-width', satStroke(satId ?? -1));
    map.setPaintProperty('sats', 'circle-stroke-color', satStrokeColor(satId ?? -1));
    drawSats(map);
    // drawSats reads time and follow through cb; they're listed so a change redraws at once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, sats, satId, time, follow]);

  // ── the Earth layer; quakes under an hour old ring like the selected pin ───
  const fires = planet?.fires;
  const quakes = planet?.quakes;
  const events = planet?.events;
  useEffect(() => {
    if (ready) mapRef.current?.getSource<GeoJSONSource>('fires')?.setData(fireData(fires));
  }, [ready, fires]);
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    const d = eventData(events);
    map.getSource<GeoJSONSource>('events')?.setData(d.events);
    map.getSource<GeoJSONSource>('tracks')?.setData(d.tracks);
  }, [ready, events]);
  const quakeMarks = useRef(new Map<string, Marker>());
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map || !mlLib) return;
    const at = time ?? Date.now();
    map.getSource<GeoJSONSource>('quakes')?.setData(quakeData(quakes, at));
    const fresh = new Map((quakes ?? []).filter((q) => q.at <= at && at - q.at < 3600_000).map((q) => [q.id, q]));
    for (const [id, m] of quakeMarks.current) if (!fresh.has(id)) { m.remove(); quakeMarks.current.delete(id); }
    for (const [id, q] of fresh) {
      if (quakeMarks.current.has(id)) continue;
      const el = document.createElement('div');
      el.className = 'quake-ring';
      el.style.setProperty('--size', `${Math.round(6 + q.mag * 4)}px`);
      quakeMarks.current.set(id, new mlLib.Marker({ element: el }).setLngLat([q.lon, q.lat]).addTo(map));
    }
  }, [ready, mlLib, quakes, time]);

  // ── first-load sweep: pins come online around the globe over ~900ms ──────
  const swept = useRef(false);
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map || !streams || swept.current || !intro) return;
    swept.current = true;
    let raf = 0;
    const set = (value: ExpressionSpecification | number) => {
      if (mapRef.current !== map) return; // map already torn down
      for (const [layer, props] of SWEEP_LAYERS) for (const p of props) map.setPaintProperty(layer, p, value);
    };
    const delay = window.setTimeout(() => {
      const start = performance.now();
      const step = (t: number) => {
        const p = Math.min(1, (t - start) / 900) * 1.15; // overshoot so the last pins finish fading
        if (p >= 1.15) { set(1); return; }
        set(reveal(p));
        raf = requestAnimationFrame(step);
      };
      raf = requestAnimationFrame(step);
    }, 500);
    return () => { clearTimeout(delay); cancelAnimationFrame(raf); set(1); };
  }, [ready, streams, intro]);

  // ── the one pulse, on the open stream or dossier ─────────────────────────
  const focusLat = focus?.lat;
  const focusLon = focus?.lon;
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mlLib) return;
    if (focusLat === undefined || focusLon === undefined) { markerRef.current?.remove(); markerRef.current = null; return; }
    if (!markerRef.current) {
      const el = document.createElement('div');
      el.className = 'pulse';
      markerRef.current = new mlLib.Marker({ element: el }).setLngLat([focusLon, focusLat]).addTo(map);
    } else {
      markerRef.current.setLngLat([focusLon, focusLat]);
    }
  }, [focusLat, focusLon, mlLib]);

  // ── imperative camera ──────────────────────────────────────────────────────
  useImperativeHandle(ref, () => ({
    getBounds() { const b = mapRef.current?.getBounds(); return b ? [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()] : null; },
    stopRotation() { rotating.current = false; },
    getCamera() { const m = mapRef.current; if (!m) return null; const c = m.getCenter(); return { lon: c.lng, lat: c.lat, zoom: m.getZoom(), bearing: m.getBearing(), pitch: m.getPitch() }; },
    flyToStream(s, mode) { this.flyTo(s.longitude, s.latitude, mode); },
    flyTo(lon, lat, mode) {
      const map = mapRef.current;
      if (map) fly(map, lon, lat, mode);
      else pendingFly.current = [lon, lat, mode];
    },
    flyToCity(city) {
      const map = mapRef.current;
      if (!map) return;
      rotating.current = false;
      const target = city === 'helsinki' ? [24.942, 60.17] : [139.77, 35.69];
      const camera = { center: target as [number, number], zoom: 15.2, pitch: 55, bearing: 0 };
      if (flyOpts.current.reducedMotion) map.jumpTo(camera);
      else map.flyTo({ ...camera, duration: 2000, curve: 1.6, essential: true });
    },
  }), []);

  return (
    <div className="absolute inset-0">
      {/* maplibre forces position:relative on its container, so size it with h/w, not inset. */}
      <div ref={halo} className="pointer-events-none absolute left-0 top-0 rounded-full opacity-0" aria-hidden />
      <div ref={container} className="relative h-full w-full" />
      <ExploreLayers map={ready ? mapRef.current : null} {...props.explore} />
      <IntelLayers map={ready ? mapRef.current : null} events={props.intel} onPick={props.onIntel} reducedMotion={reducedMotion} />
      {props.explore.measureMode !== 'off' && <div className="pointer-events-none absolute bottom-10 left-3 z-10 rounded border border-accent-muted bg-panel p-2 text-xs text-accent">Tap the globe to measure {props.explore.measureMode} · {props.explore.points.length}/100 points</div>}
      {props.airports && airport && (
        <div className="absolute right-3 top-3 z-10 max-h-[calc(100%-24px)] w-72 max-w-[calc(100%-24px)] overflow-y-auto overscroll-contain rounded-[4px] border border-accent-muted bg-panel/95 p-3 shadow-xl">
            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1">
                <div className="font-mono text-[11px] uppercase text-accent" aria-live="polite">{airport.code || 'Airport'}</div>
                <h2 className="mt-1 text-sm font-medium text-primary">{airport.name}</h2>
              </div>
              <button type="button" onClick={() => setAirport(null)} aria-label="Clear highlighted airport"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded text-secondary hover:bg-hover hover:text-primary">×</button>
            </div>
            <p className="mt-2 text-xs capitalize text-secondary">{airport.kind === 'Airport' ? 'Airport' : `${airport.kind} airport`}</p>
            <button type="button" className="mt-3 min-h-10 w-full rounded-[2px] border border-accent-muted bg-accent-glow text-xs text-accent hover:bg-accent/20"
              onClick={() => {
                const map = mapRef.current;
                if (!map) return;
                rotating.current = false;
                map.flyTo({ center: [airport.lon, airport.lat], zoom: 13, pitch: 0, bearing: 0,
                  duration: reducedMotion ? 0 : 900, padding: { top: 0, left: 0, right: 0, bottom: bottomInset } });
              }}>Explore airport</button>
            <button type="button" className="mt-1 min-h-10 w-full rounded-[2px] border border-subtle text-xs text-secondary hover:bg-hover"
              onClick={() => {
                const span = 25 / 60;
                const width = span / Math.max(0.05, Math.cos(airport.lat * Math.PI / 180));
                rotating.current = false;
                mapRef.current?.fitBounds([[airport.lon - width, Math.max(-85, airport.lat - span)],
                  [airport.lon + width, Math.min(85, airport.lat + span)]], {
                  pitch: 0, bearing: 0, padding: 40, duration: reducedMotion ? 0 : 900,
                });
              }}>View nearby airspace</button>
            <AirportTraffic key={`${airport.lon},${airport.lat}`} airport={airport} onTraffic={setAirportFlights} onTrack={props.onFlight} />
        </div>
      )}
      <div
        ref={hoverLabel}
        className="pointer-events-none absolute left-0 top-0 z-10 max-w-64 rounded-[2px] border border-strong bg-panel/95 px-2 py-1 opacity-0 transition-opacity duration-200"
        aria-hidden
      >
        <div className="truncate text-[12px] text-primary" />
        <div className="truncate font-mono text-[10px] uppercase tracking-[0.08em] text-tertiary" />
      </div>
    </div>
  );
}
