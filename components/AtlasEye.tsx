'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Catalog, Stream } from '@/lib/stream';
import { byDistanceFrom, distanceKm } from '@/lib/geo';
import { parseFlights, project, useFlights, type Flight } from '@/lib/flights';
import { shipTrack, useShips, type Ship } from '@/lib/ships';
import { SKY_DEFAULT, type Sky } from '@/lib/sky';
import { earthItems, pulseItems, useNotify, usePlanet, type PulseItem } from '@/lib/events';
import { subpoint, useSatellites } from '@/lib/satellites';
import { nearestStations, useRadio, type Station } from '@/lib/radio';
import GlobeView, { type Camera, type GlobeHandle } from './globe/GlobeView';
import Header, { type Layer, type Layers, type Tool } from './chrome/Header';
import StatusBar from './chrome/StatusBar';
import type { SearchHandle } from './chrome/Search';
import StreamPanel from './stream/StreamPanel';
import type { PlayerHandle } from './stream/Player';
import FlightPanel from './flight/FlightPanel';
import ShipPanel from './ship/ShipPanel';
import DossierPanel from './dossier/DossierPanel';
import PulsePanel from './pulse/PulsePanel';
import SatellitePanel from './satellite/SatellitePanel';
import RadioBar from './radio/RadioBar';
import ExplorePanel, { type ExplorePoint, type ExploreTab, type ImportedLayer } from './explore/ExplorePanel';
import { appendFix, DEFAULT_FILTER, DEFAULT_LAYERS, matchesAlert, readPreferences, readScene, sceneQuery, WEATHER_OFF, wrapLon, type AlertFilter, type Fix, type MeasureMode, type Place, type Scene, type Target, type WeatherLayers } from '@/lib/explore';
import { sourceFetch, useFeed } from '@/lib/sources';
import { useRadar, useWarnings } from '@/lib/weather';
import type { SearchResult } from './chrome/Search';
import IntelPanel from './intel/IntelPanel';
import { deduplicateIntel, INTEL_DEFAULT, matchesIntelGeography, planetIntel, pulseIntel, readIntel, writeIntel, type IntelEvent, type IntelSettings } from '@/lib/intel';
import { useIntel } from '@/lib/use-intel';
import type { IntelCountry } from '@/lib/country-intel';

/** What the side panel shows when it isn't a stream (streams keep their own id for the URL). */
type Focus =
  | { kind: 'flight'; flight: Flight }
  | { kind: 'ship'; ship: Ship }
  | { kind: 'ship-link'; mmsi: number }
  | { kind: 'dossier'; lat: number; lon: number; countryCode?: string }
  /** The Pulse list; `at` is the item last flown to. */
  | { kind: 'pulse' | 'earth'; at?: { lat: number; lon: number }; eventId?: string }
  | { kind: 'satellite'; id: number }
  | { kind: 'flight-link'; hex: string }
  | { kind: 'tools'; point: ExplorePoint; tab?: ExploreTab; target: Target | null; stream: string | null };

interface Boot {
  scene: Scene;
  camera: Camera | null;
  selectId: string | null;
  reducedMotion: boolean;
  rotate: boolean;
  intro: boolean;
}

/** Read the shared-link state and motion preferences once, on the client. */
function readBoot(): Boot {
  const scene = readScene(window.location.search);
  const camera = scene.camera, selectId = scene.stream;
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  let intro = !reducedMotion && !selectId;
  try {
    if (sessionStorage.getItem('atlas-eye:intro')) intro = false;
    sessionStorage.setItem('atlas-eye:intro', '1');
  } catch { /* storage blocked: play it, it's harmless */ }
  return { scene, camera, selectId, reducedMotion, rotate: !reducedMotion && !camera && !selectId && !scene.target, intro: intro && !scene.target };
}

/**
 * A stream weighted toward hand-placed and confidently placed YouTube streams (the most interesting
 * and best named), then live agency video; snapshots only occasionally. With ~60k cameras this lands
 * roughly 2/3 YouTube, 1/4 live road video, <1/10 stills.
 */
function pickWeighted(pool: Stream[]): Stream | undefined {
  const kindWeight = { youtube: 1, hls: 0.05, mjpeg: 0.05, snapshot: 0.006 } as const;
  const weights = pool.map((s) => kindWeight[s.kind] * s.confidence ** 2 * (s.geocode === 'override' ? 3 : 1));
  let r = Math.random() * weights.reduce((a, b) => a + b, 0);
  return pool.find((_, i) => (r -= weights[i]) <= 0) ?? pool[pool.length - 1];
}

const SHEET_PEEK = 0.6;
const SHEET_FULL = 0.92;

export default function AtlasEye({ starfield }: { starfield: ReactNode }) {
  const [boot, setBoot] = useState<Boot | null>(null);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [layers, setLayers] = useState<Layers>(DEFAULT_LAYERS);
  const [other, setOther] = useState<Focus | null>(null);
  const [snapshots, setSnapshots] = useState(true);
  const [sky, setSky] = useState<Sky>(SKY_DEFAULT);
  const [intelOpen, setIntelOpen] = useState(false);
  const [intelEnabled, setIntelEnabled] = useState(false);
  const [intel, setIntel] = useState<IntelSettings>(INTEL_DEFAULT);
  const [bounds, setBounds] = useState<[number, number, number, number] | null>(null);
  const intelFeeds = useIntel(intelEnabled || other?.kind === 'pulse', intelEnabled ? (other?.kind === 'pulse' ? [...new Set([...intel.categories, 'disasters' as const])] : intel.categories) : ['disasters']);
  const intelCountries = useFeed<IntelCountry[]>('World Bank geographic directory', intelEnabled && (intel.scope === 'country' || intel.scope === 'region') ? '/api/intel/countries' : null, 86400_000, value => value);
  const [notify, setNotify] = useState(false);
  const [follow, setFollow] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [muted, setMuted] = useState(true);
  const [userPos, setUserPos] = useState<{ lat: number; lon: number } | null>(null);
  const [isMobile, setIsMobile] = useState(false);
  const [sheet, setSheet] = useState(SHEET_PEEK);
  const [viewportH, setViewportH] = useState(800);
  const [places, setPlaces] = useState<Place[]>([]);
  const [filter, setFilter] = useState<AlertFilter>(DEFAULT_FILTER);
  const [preferencesReady, setPreferencesReady] = useState(false), [storageError, setStorageError] = useState(false);
  const [weather, setWeather] = useState<WeatherLayers>(WEATHER_OFF);
  const [imports, setImports] = useState<ImportedLayer[]>([]);
  const [measureMode, setMeasureMode] = useState<MeasureMode>('off');
  const [measurePoints, setMeasurePoints] = useState<[number, number][]>([]);
  const [searching, setSearching] = useState(false);
  const [trail, setTrail] = useState<{ hex: string; fixes: Fix[] }>({ hex: '', fixes: [] });
  const [shipTrailLines, setShipTrailLines] = useState<number[][][]>([]);
  const warnings = useWarnings(weather.alerts);
  const radar = useRadar(weather.radar);

  const globe = useRef<GlobeHandle>(null);
  const search = useRef<SearchHandle>(null);
  const player = useRef<PlayerHandle>(null);
  const camera = useRef<Camera | null>(null);
  /** ←/→ walk outward from an anchor stream through its nearest neighbours. */
  const walk = useRef<{ list: Stream[]; i: number } | null>(null);

  useEffect(() => {
    const b = readBoot();
    const sharedIntel = new URLSearchParams(window.location.search).has('intel');
    setIntel(readIntel(window.location.search)); setIntelEnabled(sharedIntel); setIntelOpen(sharedIntel);
    camera.current = b.camera; // so the first URL write keeps a shared link's camera
    setLayers(b.scene.layers); setSky(b.scene.sky); setSnapshots(b.scene.snapshots); setWeather(b.scene.weather); setFollow(b.scene.follow);
    const target = b.scene.target;
    if (target?.kind === 'flight') setOther({ kind: 'flight-link', hex: target.hex });
    else if (target?.kind === 'ship') { setOther({ kind: 'ship-link', mmsi: target.mmsi }); setLayers((l) => ({ ...l, ships: true })); }
    else if (target?.kind === 'earth' || target?.kind === 'pulse') setOther({ kind: target.kind, eventId: target.eventId, at: target.lat !== undefined && target.lon !== undefined ? { lat: target.lat, lon: target.lon } : undefined });
    else if (target) setOther(target);
    try { const prefs = readPreferences(localStorage.getItem('atlas-eye:preferences:v1')); setPlaces(prefs.places); setFilter(prefs.filter); }
    catch { setStorageError(true); }
    setPreferencesReady(true);
    setBoot(b);
    const mq = window.matchMedia('(max-width: 1023px)');
    const sync = () => { setIsMobile(mq.matches); setViewportH(window.innerHeight); };
    sync();
    mq.addEventListener('change', sync);
    window.addEventListener('resize', sync);
    return () => { mq.removeEventListener('change', sync); window.removeEventListener('resize', sync); };
  }, []);

  useEffect(() => {
    if (!preferencesReady) return;
    try { localStorage.setItem('atlas-eye:preferences:v1', JSON.stringify({ places, filter })); }
    catch { setStorageError(true); }
  }, [places, filter, preferencesReady]);

  // ── catalog ────────────────────────────────────────────────────────────────
  useEffect(() => {
    const ctrl = new AbortController();
    setError(null);
    sourceFetch('Public camera catalog', 0, '/data/streams.json', { signal: ctrl.signal })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status} fetching /data/streams.json`);
        return r.json() as Promise<Catalog>;
      })
      .then((c) => {
        if (!Array.isArray(c.streams) || c.streams.length === 0) throw new Error('Catalog is empty or malformed');
        setCatalog(c);
      })
      .catch((e: unknown) => { if (!ctrl.signal.aborted) setError(e instanceof Error ? e.message : String(e)); });
    return () => ctrl.abort();
  }, [attempt]);

  const streams = useMemo(
    () => catalog
      ? (layers.cameras ? (snapshots ? catalog.streams : catalog.streams.filter((s) => s.kind !== 'snapshot')) : [])
      : null,
    [catalog, layers.cameras, snapshots],
  );
  const selected = useMemo(() => catalog?.streams.find((s) => s.id === selectedId) ?? null, [catalog, selectedId]);
  const snapshotCount = useMemo(() => catalog?.streams.filter((s) => s.kind === 'snapshot').length ?? 0, [catalog]);

  // ── flights: airliners worldwide; plus a 5 nm live poll around the aircraft in the cockpit, so it
  // updates every 10 s. (A wide live circle around the view would draw a visible disc of extra aircraft.)
  const tracked = other?.kind === 'flight' ? other.flight : null;
  const { flights, error: flightError, partial: flightPartial } = useFlights(layers.flights || !!tracked || searching, () =>
    tracked ? project(tracked, Date.now()) : null, 5, true);
  const liveTracked = tracked ? flights?.find((f) => f.hex === tracked.hex && Date.now() - f.at < 90_000)
    ?? (Date.now() - tracked.at < 90_000 ? tracked : undefined) : undefined;
  // Remember the latest fix, so the panel keeps the aircraft if it drops out of a poll.
  useEffect(() => {
    if (liveTracked) setOther((o) => (o?.kind === 'flight' && o.flight.hex === liveTracked.hex ? { kind: 'flight', flight: liveTracked } : o));
  }, [liveTracked]);
  const sharedHex = other?.kind === 'flight-link' ? other.hex : null;
  const sharedAircraft = useFeed('Shared aircraft', sharedHex ? `/api/flights/global?hex=${sharedHex}` : null, 10000,
    (j: { ac: Parameters<typeof parseFlights>[0]; now: number }) => parseFlights(j.ac ?? [], j.now ?? Date.now()));
  useEffect(() => { const f = sharedAircraft?.find((f) => f.hex === sharedHex); if (f) setOther({ kind: 'flight', flight: f }); }, [sharedAircraft, sharedHex]);
  const selectedShip = other?.kind === 'ship' ? other.ship : null;
  const linkedMmsi = other?.kind === 'ship-link' ? other.mmsi : null;
  const { ships, error: shipError } = useShips(layers.ships || !!selectedShip || linkedMmsi !== null);
  useEffect(() => {
    const mmsi = selectedShip?.mmsi ?? linkedMmsi;
    const fresh = ships?.find((s) => s.mmsi === mmsi);
    if (fresh && (linkedMmsi !== null || fresh.at !== selectedShip?.at)) setOther({ kind: 'ship', ship: fresh });
  }, [ships, selectedShip, linkedMmsi]);
  useEffect(() => {
    if (!selectedShip) { setShipTrailLines([]); return; }
    const ctrl = new AbortController();
    setShipTrailLines([]);
    fetch(`https://api.openseafeed.com/v1/history/${selectedShip.mmsi}?step=120&limit=1000`, { signal: ctrl.signal })
      .then((r) => r.ok ? r.json() : null)
      .then((j: { points?: { lat: number; lon: number; ts: string }[] } | null) => {
        if (!ctrl.signal.aborted) setShipTrailLines(shipTrack(j?.points ?? []));
      }).catch(() => undefined);
    return () => ctrl.abort();
  }, [selectedShip?.mmsi]);
  useEffect(() => {
    if (!tracked) return;
    setTrail((t) => ({ hex: tracked.hex, fixes: appendFix(t.hex === tracked.hex ? t.fixes : [], tracked, Date.now()) }));
  }, [tracked]);
  useEffect(() => {
    const timer = setInterval(() => setTrail((t) => {
      const fixes = t.fixes.filter((f) => Date.now() - f.at <= 30 * 60_000);
      return fixes.length === t.fixes.length ? t : { ...t, fixes };
    }), 30_000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => { if (other?.kind !== 'tools') setMeasureMode('off'); }, [other?.kind]);

  // ── the planet: events on the globe, and the Pulse built from them ─────────
  const pulseOpen = other?.kind === 'pulse';
  const earthOpen = other?.kind === 'earth';
  const planet = usePlanet(layers.events || intelEnabled || pulseOpen || earthOpen || notify || searching || other?.kind === 'tools', null);
  const intelEvents = useMemo(() => deduplicateIntel([
    ...planetIntel(planet, Date.now()), ...intel.categories.flatMap(id => intelFeeds[id]?.events ?? []),
    ...(pulseOpen && !intel.categories.includes('disasters') ? intelFeeds.disasters?.events ?? [] : []),
  ]), [planet, intel.categories, intelFeeds, pulseOpen]);
  const visibleIntel = useMemo(() => {
    const since = Date.now() - intel.hours * 3600_000, query = intel.query.toLocaleLowerCase();
    return intelEvents.filter(e => intel.categories.includes(e.category) && (e.updatedAt ?? e.observedAt) >= since
      && (!query || `${e.title} ${e.location} ${e.id}`.toLocaleLowerCase().includes(query))
      && matchesIntelGeography(e, intel, intelCountries)
      && (intel.scope !== 'viewport' || (bounds && e.lon !== null && e.lat !== null && e.lat >= bounds[1] && e.lat <= bounds[3]
        && (!camera.current || distanceKm(camera.current.lat, camera.current.lon, e.lat, e.lon) < 10000)
        && (bounds[2] - bounds[0] >= 360 || [e.lon, e.lon - 360, e.lon + 360].some(lon => lon >= bounds[0] && lon <= bounds[2])))));
  }, [intelEvents, intel, bounds, intelCountries]);
  const intelMarkers = useMemo(() => intelEnabled ? visibleIntel.filter(e => !layers.events || !e.earthId) : [], [intelEnabled, visibleIntel, layers.events]);
  const pickIntel = (event: IntelEvent) => {
    setIntelOpen(true); setIntelEnabled(true); setIntel(old => ({ ...old, selected: event.id }));
    globe.current?.stopRotation();
    if (event.lat !== null && event.lon !== null) globe.current?.flyTo(event.lon, event.lat, 'travel');
  };
  const earth = useMemo(() => earthItems(planet), [planet.quakes, planet.events]);
  const basePulse = useMemo(() => pulseItems(planet, Date.now()), [planet]);
  const pulse = useMemo(() => [...new Map([...basePulse, ...pulseIntel(intelEvents, Date.now())].map(item => [item.id, item])).values()]
    .sort((a, b) => b.level - a.level || b.at - a.at), [basePulse, intelEvents]);
  const allEvents = useMemo(() => [...new Map([...earth, ...basePulse].map((e) => [e.id, e])).values()], [earth, basePulse]);
  const alertMatches = useCallback((item: PulseItem) => matchesAlert(item, filter, places), [filter, places]);
  useNotify(allEvents, notify, alertMatches, planet);

  // ── orbit: loaded for the layer, an open satellite, or a dossier's "overhead now" ──
  const satId = other?.kind === 'satellite' ? other.id : null;
  const sats = useSatellites(layers.satellites || satId !== null || other?.kind === 'dossier' || searching);
  const openSat = sats && satId !== null ? sats.find((x) => x.id === satId) ?? null : null;

  // ── radio: the layer, a camera's local station, the dossier's list ─────────
  const [station, setStation] = useState<Station | null>(null);
  const [radioWanted, setRadioWanted] = useState(false);
  const stations = useRadio(layers.radio || radioWanted || other?.kind === 'dossier');
  const pendingTune = useRef<{ lat: number; lon: number } | null>(null);
  /** The nearest station to a point (within 400 km if there is one); `skip` moves on from the one playing. */
  const tune = useCallback((lat: number, lon: number, skip?: string) => {
    if (!stations) { pendingTune.current = { lat, lon }; setRadioWanted(true); return; }
    const near = nearestStations(stations, lat, lon, 8, 400).filter((x) => x.s.id !== skip);
    const pick = skip ? near[Math.floor(Math.random() * near.length)] : near[0];
    setStation((pick ?? nearestStations(stations, lat, lon, 2).find((x) => x.s.id !== skip))?.s ?? null);
  }, [stations]);
  useEffect(() => {
    const p = pendingTune.current;
    if (stations && p) { pendingTune.current = null; tune(p.lat, p.lon); }
  }, [stations, tune]);

  // ── selection ──────────────────────────────────────────────────────────────
  const select = useCallback((s: Stream, mode: 'near' | 'travel', keepWalk = false) => {
    if (!keepWalk) walk.current = null;
    setOther(null);
    setSelectedId(s.id);
    requestAnimationFrame(() => globe.current?.flyToStream(s, mode));
  }, []);

  const random = useCallback(() => {
    if (!streams?.length) return;
    const pick = pickWeighted(streams.filter((s) => s.id !== selectedId));
    if (pick) select(pick, 'travel');
  }, [streams, selectedId, select]);

  const step = useCallback((dir: 1 | -1) => {
    if (!selected || !streams?.length) return;
    if (!walk.current || walk.current.list[walk.current.i]?.id !== selected.id) {
      walk.current = { list: byDistanceFrom(selected, streams.some((s) => s.id === selected.id) ? streams : [selected, ...streams]), i: 0 };
    }
    const w = walk.current;
    const i = Math.max(0, Math.min(w.list.length - 1, w.i + dir));
    if (i === w.i) return;
    w.i = i;
    select(w.list[i], 'near', true);
  }, [selected, streams, select]);

  const close = useCallback(() => { setSelectedId(null); setOther(null); setMeasureMode('off'); walk.current = null; setSheet(SHEET_PEEK); }, []);

  const openFlight = useCallback((f: Flight) => {
    setSelectedId(null);
    walk.current = null;
    setOther({ kind: 'flight', flight: f });
    const p = project(f, Date.now());
    requestAnimationFrame(() => globe.current?.flyTo(p.lon, p.lat, 'near'));
  }, []);
  const openShip = useCallback((ship: Ship) => {
    setSelectedId(null);
    walk.current = null;
    setOther({ kind: 'ship', ship });
    requestAnimationFrame(() => globe.current?.flyTo(ship.lon, ship.lat, 'near'));
  }, []);
  const openDossier = useCallback((lat: number, lon: number, countryCode?: string) => {
    setSelectedId(null);
    walk.current = null;
    setOther({ kind: 'dossier', lat, lon, countryCode });
  }, []);
  const openSatellite = useCallback((id: number) => {
    setSelectedId(null);
    walk.current = null;
    setOther({ kind: 'satellite', id });
    setFollow(true);
  }, []);
  const togglePulse = useCallback(() => {
    setSelectedId(null);
    walk.current = null;
    setOther((o) => (o?.kind === 'pulse' ? null : { kind: 'pulse' }));
  }, []);
  const pickPulse = useCallback((it: PulseItem) => {
    setOther((o) => ({ kind: o?.kind === 'earth' ? 'earth' : 'pulse', at: { lat: it.lat, lon: it.lon }, eventId: it.id }));
    globe.current?.flyTo(it.lon, it.lat, 'travel');
  }, []);
  const openPulse = useCallback((it: PulseItem) => {
    const official = intelEvents.find(e => (e.id === it.id || e.earthId === it.id) && e.sourceSeverity);
    if (official) { pickIntel(official); return; }
    const f = it.hex ? planet.emergencies?.find((x) => x.hex === it.hex) : undefined;
    if (f) { openFlight(f); return; }
    globe.current?.flyTo(it.lon, it.lat, 'travel');
    openDossier(it.lat, it.lon);
  }, [planet, openFlight, openDossier, intelEvents]);

  // Shared link: once the catalog arrives, open the stream it names.
  const restored = useRef(false);
  useEffect(() => {
    if (restored.current || !catalog || !boot) return;
    restored.current = true;
    const s = boot.selectId ? catalog.streams.find((x) => x.id === boot.selectId) : undefined;
    if (!s) return;
    setSelectedId(s.id);
    if (!boot.camera) globe.current?.flyToStream(s, 'near');
  }, [catalog, boot]);

  // ── URL always reflects the selected stream and camera ─────────────────────
  const writeUrl = useCallback(() => {
    if (!restored.current) return;
    const params = new URLSearchParams(sceneQuery({ camera: camera.current, stream: other?.kind === 'tools' ? other.stream : selectedId, target: focusTarget(other), layers, sky, snapshots, weather, follow }));
    if (intelEnabled) writeIntel(params, intel);
    const qs = params.toString();
    if (window.location.search !== `?${qs}`) window.history.replaceState(null, '', `?${qs}`);
  }, [selectedId, other, layers, sky, snapshots, weather, follow, intelEnabled, intel]);
  useEffect(() => { if (restored.current) writeUrl(); }, [writeUrl]);
  const onCamera = useCallback((c: Camera) => { camera.current = c; setBounds(globe.current?.getBounds() ?? null); writeUrl(); }, [writeUrl]);
  const openTools = (tab: ExploreTab = 'places', point?: ExplorePoint) => {
    const c = globe.current?.getCamera() ?? camera.current ?? { lon: -30, lat: 20, zoom: 2 };
    camera.current = c;
    const event = other && 'eventId' in other ? allEvents.find((e) => e.id === other.eventId) : undefined;
    const sat = openSat && subpoint(openSat, new Date());
    const at = point ?? (other?.kind === 'tools' ? other.point : selected ? { lat: selected.latitude, lon: selected.longitude, name: selected.name }
      : event ? { lat: event.lat, lon: event.lon, name: event.title, event }
      : tracked ? { lat: tracked.lat, lon: tracked.lon, name: tracked.callsign }
      : selectedShip ? { lat: selectedShip.lat, lon: selectedShip.lon, name: selectedShip.name || `MMSI ${selectedShip.mmsi}` }
      : sat ? { lat: sat.lat, lon: sat.lon, name: openSat!.name }
      : other?.kind === 'dossier' ? { lat: other.lat, lon: other.lon, name: 'Selected location' }
      : { lat: c.lat, lon: wrapLon(c.lon), name: 'Map location' });
    setOther({ kind: 'tools', point: at, tab, target: focusTarget(other), stream: other?.kind === 'tools' ? other.stream : selectedId });
    setSelectedId(null); globe.current?.stopRotation();
  };
  const searchResult = (r: SearchResult) => {
    if (r.kind === 'intel') pickIntel(r.event);
    else if (r.kind === 'camera') { setLayers((l) => ({ ...l, cameras: true })); select(r.stream, 'travel'); }
    else if (r.kind === 'flight') openFlight(r.flight);
    else if (r.kind === 'ship') { setLayers((l) => ({ ...l, ships: true })); openShip(r.ship); }
    else if (r.kind === 'satellite') openSatellite(r.satellite.id);
    else if (r.kind === 'event') { setSelectedId(null); setOther({ kind: 'earth', eventId: r.event.id, at: r.event }); requestAnimationFrame(() => globe.current?.flyTo(r.event.lon, r.event.lat, 'travel')); }
    else { openDossier(r.lat, r.lon); requestAnimationFrame(() => globe.current?.flyTo(r.lon, r.lat, 'travel')); }
  };
  const exploreAction = useRef(openTools);
  exploreAction.current = openTools;

  // ── keyboard ───────────────────────────────────────────────────────────────
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      const actions: Record<string, () => void> = {
        '/': () => search.current?.focus(),
        r: random,
        ArrowRight: () => step(1),
        ArrowLeft: () => step(-1),
        Escape: close,
        f: () => player.current?.fullscreen(),
        m: () => setMuted((m) => !m),
        p: togglePulse,
        e: () => exploreAction.current(),
      };
      const action = actions[key];
      if (!action) return;
      e.preventDefault();
      globe.current?.stopRotation();
      action();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [random, step, close, togglePulse]);

  const locate = () => navigator.geolocation?.getCurrentPosition(
    (p) => setUserPos({ lat: p.coords.latitude, lon: p.coords.longitude }),
    () => undefined,
    { maximumAge: 600_000, timeout: 15_000 },
  );

  // ── mobile bottom sheet drag ──────────────────────────────────────────────
  const drag = useRef<{ y: number; h: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const sheetHandlers = {
    onPointerDown: (e: React.PointerEvent) => {
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      drag.current = { y: e.clientY, h: sheet };
      setDragging(true);
    },
    onPointerMove: (e: React.PointerEvent) => {
      if (!drag.current) return;
      setSheet(Math.min(SHEET_FULL, Math.max(0.2, drag.current.h - (e.clientY - drag.current.y) / viewportH)));
    },
    onPointerUp: () => {
      if (!drag.current) return;
      const moved = Math.abs(sheet - drag.current.h) > 0.02;
      drag.current = null;
      setDragging(false);
      if (!moved) setSheet((h) => (h < SHEET_FULL ? SHEET_FULL : SHEET_PEEK)); // tap toggles
      else if (sheet < 0.38) close();
      else setSheet(sheet > 0.76 ? SHEET_FULL : SHEET_PEEK);
    },
  };

  const panelOpen = !!(selected && catalog) || !!other;

  const tools: Tool[] = [
    { id: 'pulse', label: 'Pulse', key: 'P', title: 'What is happening on Earth right now', on: pulseOpen, count: pulse.filter((i) => i.level > 0).length },
    { id: 'explore', label: 'Explore', key: 'E', title: 'Saved places, alerts, weather, imagery and tools', on: other?.kind === 'tools' },
  ];
  const onTool = (id: string) => {
    globe.current?.stopRotation();
    if (id === 'pulse') togglePulse();
    if (id === 'explore') openTools();
  };
  const bottomInset = panelOpen && isMobile ? Math.round(sheet * viewportH) : 0;

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-void">
      <Header
        streams={catalog?.streams ?? []}
        searchRef={search}
        searchData={{ flights, ships, sats, events: allEvents, intel: intelEnabled ? intelEvents : [], onActive: setSearching, onResult: searchResult }}
        intelOpen={intelOpen}
        onIntel={() => { setIntelOpen(v => !v); setIntelEnabled(true); globe.current?.stopRotation(); }}
        layers={layers}
        counts={{
          cameras: streams?.length ?? null,
          flights: layers.flights ? (flightError && !flights ? null : flights?.length ?? null) : null,
          ships: layers.ships ? (shipError && !ships ? null : ships?.length ?? null) : null,
          satellites: layers.satellites ? sats?.length ?? null : null,
          events: layers.events && planet.quakes ? earth.length : null,
          radio: layers.radio ? stations?.length ?? null : null,
        }}
        onEarthEvents={() => { setSelectedId(null); walk.current = null; setOther({ kind: 'earth' }); }}
        onToggleLayer={(l: Layer) => setLayers((prev) => ({ ...prev, [l]: !prev[l] }))}
        snapshots={snapshots}
        snapshotCount={snapshotCount}
        onToggleSnapshots={() => setSnapshots((v) => !v)}
        sky={sky}
        onSky={setSky}
        onVisitPhotoCity={(city) => globe.current?.flyToCity(city)}
        tools={tools}
        onTool={onTool}
        onPick={(s) => select(s, 'travel')}
        onRandom={random}
      />

      <main className="relative flex min-h-0 flex-1">
        <section className="relative min-w-0 flex-1 overflow-hidden" aria-label="Globe">
          {starfield}
          {boot && (
            <GlobeView
              ref={globe}
              intel={intelMarkers}
              onIntel={pickIntel}
              explore={{ places, imports, trail: trail.fixes, measureMode, points: measurePoints, weather, warnings, radar,
                onMeasurePoint: (lon, lat) => setMeasurePoints((ps) => ps.length < 100 ? [...ps, [wrapLon(lon), lat]] : ps) }}
              streams={streams}
              focus={selected ? { lat: selected.latitude, lon: selected.longitude } : other?.kind === 'dossier' ? other : (other?.kind === 'pulse' || other?.kind === 'earth') ? other.at ?? null : null}
              flights={(layers.flights || tracked) ? flights : null}
              flightId={tracked?.hex ?? null}
              ships={(layers.ships || selectedShip) ? ships : null}
              shipId={selectedShip?.mmsi ?? null}
              shipTrail={shipTrailLines}
              airports={layers.airports}
              dossier={layers.dossier}
              initialCamera={boot.camera}
              reducedMotion={boot.reducedMotion}
              rotate={boot.rotate}
              intro={boot.intro}
              bottomInset={bottomInset}
              sky={sky}
              time={null}
              planet={layers.events ? planet : null}
              sats={layers.satellites || satId !== null ? sats : null}
              satId={satId}
              follow={follow}
              onSatellite={openSatellite}
              onUnfollow={() => setFollow(false)}
              stations={layers.radio ? stations : null}
              radioId={station?.id ?? null}
              onRadio={(id) => setStation(stations?.find((s) => s.id === id) ?? null)}
              onSelect={(id) => {
                const s = catalog?.streams.find((x) => x.id === id);
                if (s) select(s, 'near');
              }}
              onFlight={openFlight}
              onShip={openShip}
              onDossier={openDossier}
              onCamera={onCamera}
            />
          )}
          {station && (
            <div className="pointer-events-none absolute top-3 left-3 z-20">
              <RadioBar station={station} onNext={() => tune(station.lat, station.lon, station.id)} onStop={() => setStation(null)} />
            </div>
          )}
          {layers.flights && <FlightNotice error={flightError} partial={flightPartial} count={flights?.length ?? null} />}
          {error && <CatalogError message={error} onRetry={() => setAttempt((a) => a + 1)} />}
          {intelOpen && <IntelPanel settings={intel} events={visibleIntel} feeds={intelFeeds} countries={intelCountries} earthReady={!!planet.quakes && !!planet.events}
            onChange={setIntel} onPick={pickIntel} onClose={() => setIntelOpen(false)} onDossier={(lat, lon, code) => { setIntelOpen(false); openDossier(lat, lon, code); globe.current?.flyTo(lon, lat, 'travel'); }} />}
        </section>

        {panelOpen && (
          <aside
            aria-label={other ? { flight: 'Flight', ship: 'Ship', 'ship-link': 'Shared ship', dossier: 'Dossier', pulse: 'Pulse', earth: 'Earth events', satellite: 'Satellite', tools: 'Explore', 'flight-link': 'Shared aircraft' }[other.kind] : 'Stream'}
            style={isMobile ? { height: `${sheet * 100}dvh` } : undefined}
            className={`z-20 flex flex-col border-subtle bg-panel transition-[translate,opacity] duration-400 ease-atlas starting:opacity-0
              max-lg:absolute max-lg:inset-x-0 max-lg:bottom-0 max-lg:rounded-t-[4px] max-lg:border-t max-lg:shadow-[0_-16px_40px_rgba(0,0,0,0.55)] max-lg:starting:translate-y-8
              lg:w-[440px] lg:shrink-0 lg:border-l lg:starting:translate-x-6 ${dragging ? '' : 'max-lg:transition-[height,translate,opacity]'}`}
          >
            <div
              {...sheetHandlers}
              className="flex h-5 shrink-0 cursor-grab touch-none items-center justify-center lg:hidden"
              aria-label="Drag to resize"
            >
              <span className="h-1 w-9 rounded-full bg-strong" />
            </div>
            <div className="min-h-0 flex-1">
              {other?.kind === 'tools' ? <ExplorePanel key={`${other.point.lat},${other.point.lon},${other.tab}`} point={other.point} initialTab={other.tab}
                places={places} onPlaces={setPlaces} storageError={storageError} filter={filter} onFilter={setFilter} events={allEvents} notify={notify} onNotify={setNotify}
                weather={weather} onWeather={setWeather} warnings={warnings} radar={radar} imports={imports} onImports={setImports}
                measureMode={measureMode} points={measurePoints} onMeasure={setMeasureMode} onPoints={setMeasurePoints}
                onGo={(lat, lon) => globe.current?.flyTo(lon, lat, 'travel')} onClose={close}
                onShare={async () => { camera.current = globe.current?.getCamera() ?? camera.current; writeUrl(); try { await navigator.clipboard.writeText(window.location.href); return true; } catch { return false; } }} />
              : other?.kind === 'flight-link' ? <div className="p-4 text-sm text-secondary"><p>{sharedAircraft ? 'This aircraft is not currently reporting a position. Retrying…' : 'Looking up the shared aircraft… If its feed is unavailable, the shared map position remains visible.'}</p><button type="button" className="mt-4 min-h-11 text-accent" onClick={close}>Close</button></div>
              : other?.kind === 'ship-link' ? <div className="p-4 text-sm text-secondary"><p>{ships ? 'This ship has no recent AIS position.' : 'Loading recent AIS positions…'}</p><button type="button" className="mt-4 min-h-11 text-accent" onClick={close}>Close</button></div>
              : other?.kind === 'flight' ? (
                <FlightPanel
                  flight={other.flight}
                  live={!!liveTracked}
                  onClose={close}
                  trailCount={trail.fixes.length}
                  onLocate={() => { const p = project(other.flight, Date.now()); globe.current?.flyTo(p.lon, p.lat, 'near'); }}
                />
              ) : other?.kind === 'ship' ? (
                <ShipPanel ship={other.ship} trailCount={shipTrailLines.length} onClose={close}
                  onLocate={() => globe.current?.flyTo(other.ship.lon, other.ship.lat, 'near')} />
              ) : other?.kind === 'satellite' ? (
                openSat ? (
                  <SatellitePanel
                    sat={openSat}
                    time={null}
                    follow={follow}
                    muted={muted}
                    onFollow={setFollow}
                    onLocate={() => { const p = subpoint(openSat, new Date()); if (p) globe.current?.flyTo(p.lon, p.lat, 'near'); }}
                    onToggleMute={() => setMuted((m) => !m)}
                    onClose={close}
                  />
                ) : <div className="p-4 text-sm text-secondary"><p>{sats ? 'This satellite is not in the current catalog. The shared map position remains visible.' : 'Loading orbits… If the feed is unavailable, the shared map position remains visible.'}</p><button type="button" className="mt-4 min-h-11 text-accent" onClick={close}>Close</button></div>
              ) : (other?.kind === 'pulse' || other?.kind === 'earth') ? (
                <PulsePanel
                  mode={other.kind}
                  selectedId={other.eventId}
                  items={other.kind === 'earth' ? earth : pulse}
                  loading={!planet.quakes || !planet.events}
                  notify={notify}
                  onNotify={setNotify}
                  onSettings={() => openTools('alerts')}
                  onPick={pickPulse}
                  onOpen={openPulse}
                  onClose={close}
                />
              ) : other?.kind === 'dossier' ? (
                <DossierPanel
                  countryCode={other.countryCode}
                  key={`${other.lat},${other.lon}`}
                  lat={other.lat}
                  lon={other.lon}
                  streams={streams ?? []}
                  sats={sats}
                  stations={stations}
                  onPickStream={(s) => select(s, 'near')}
                  onPickFlight={openFlight}
                  onPickSat={openSatellite}
                  onPlay={setStation}
                  onClose={close}
                  onExplore={(tab) => openTools(tab, { lat: other.lat, lon: other.lon, name: 'Selected location' })}
                />
              ) : selected && catalog && (
              <StreamPanel
                stream={selected}
                builtAt={catalog.builtAt}
                muted={muted}
                userPos={userPos}
                playerRef={player}
                onClose={close}
                onPrev={() => step(-1)}
                onNext={() => step(1)}
                onRandom={random}
                onToggleMute={() => setMuted((m) => !m)}
                onFullscreen={() => player.current?.fullscreen()}
                onLocate={locate}
                onRadio={() => tune(selected.latitude, selected.longitude)}
              />
              )}
            </div>
          </aside>
        )}
      </main>

      <StatusBar
        total={catalog?.count ?? null}
        builtAt={catalog?.builtAt ?? null}
        loading={!catalog && !error}
        credits={[
          (layers.flights || tracked || other?.kind === 'dossier') && 'Flights: PocketWorld · OpenSky · adsb.lol (ODbL)',
          (layers.ships || selectedShip) && 'Ships: OpenSeaFeed AIS',
          (sky.live || sky.clouds || sky.night || sky.sense) && 'Sky: NASA GIBS',
          (sky.live || sky.lightning) && '© EUMETSAT',
          sky.aurora && 'Aurora: NOAA SWPC',
          (layers.events || pulseOpen || earthOpen) && 'Events: USGS · NASA EONET · NASA FIRMS · The Space Devs',
          intelEnabled && intel.categories.includes('disasters') && 'Disaster alerts: GDACS · EC-JRC / UN',
          (layers.satellites || satId !== null) && 'Orbits: CelesTrak',
          (layers.radio || station) && 'Radio: Radio Browser',
          other?.kind === 'dossier' && 'Open-Meteo (CC BY 4.0) · Wikipedia · Panoramax',
          sky.terrain && 'Terrain: Mapzen',
          sky.terrain && sky.quality === 'photorealistic' && 'Tokyo 3D buildings: Project PLATEAU / MLIT (P.D.L. 1.0)',
          sky.terrain && sky.quality === 'photorealistic' && 'Helsinki 3D mesh: City of Helsinki (CC BY 4.0)',
          weather.alerts && 'Warnings: NOAA NWS (U.S.)',
          weather.cyclones && 'Forecast tracks: NHC / CPHC',
          weather.radar && 'Radar: RainViewer',
        ].filter((c): c is string => !!c)}
      />
    </div>
  );
}

function focusTarget(focus: Focus | null): Target | null {
  if (!focus) return null;
  if (focus.kind === 'tools') return focus.target;
  if (focus.kind === 'flight') return { kind: 'flight', hex: focus.flight.hex };
  if (focus.kind === 'flight-link') return { kind: 'flight', hex: focus.hex };
  if (focus.kind === 'ship') return { kind: 'ship', mmsi: focus.ship.mmsi };
  if (focus.kind === 'ship-link') return { kind: 'ship', mmsi: focus.mmsi };
  if (focus.kind === 'pulse' || focus.kind === 'earth') return { kind: focus.kind, ...focus.at, eventId: focus.eventId };
  return focus;
}

/** What the flights layer is showing, and when it's failing. */
function FlightNotice({ error, partial, count }: { error: boolean; partial: boolean; count: number | null }) {
  const text = error ? 'FLIGHT FEED BUSY — RETRYING'
    : count === 0 ? 'NO AIRCRAFT REPORTED'
    : partial ? 'PARTIAL FLIGHT COVERAGE — RETRYING'
    : null;
  if (!text) return null;
  return (
    <div className="pointer-events-none absolute inset-x-0 top-3 z-10 text-center font-mono text-[10px] tracking-[0.08em] text-flight">
      {text}
    </div>
  );
}

function CatalogError({ message, onRetry }: { message: string; onRetry(): void }) {
  return (
    <div className="absolute inset-0 z-20 grid place-items-center p-4">
      <div role="alert" className="w-full max-w-sm rounded-[4px] border border-strong bg-panel p-4 font-mono">
        <div className="flex items-center gap-2 text-[11px] tracking-[0.08em] text-dead">
          <span className="h-1.5 w-1.5 rounded-full bg-dead" /> CATALOG FAILED TO LOAD
        </div>
        <p className="mt-3 text-[11px] leading-5 text-secondary">
          The globe is running, but the stream list could not be fetched.
        </p>
        <pre className="mt-2 overflow-x-auto rounded-[2px] border border-subtle bg-void px-2 py-1.5 text-[10px] text-tertiary">{message}</pre>
        <button
          type="button"
          onClick={onRetry}
          className="mt-3 h-8 rounded-[2px] border border-accent-muted bg-accent-glow px-3 text-[11px] tracking-[0.08em] text-accent transition-colors duration-200 ease-atlas hover:bg-accent/20"
        >
          RETRY
        </button>
      </div>
    </div>
  );
}
