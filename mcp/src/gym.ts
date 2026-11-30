/**
 * The workout shapes the app writes to Supabase.
 *
 * These mirror index.html exactly. The app merges cloud state by workoutKey() and
 * keeps whichever copy has the newer editedAt, so anything written here has to use
 * the same key and bump editedAt or the app will quietly discard it on next sync.
 */

/**
 * Old sets may say 'warmup'; the app dropped the warm-up/working picker on
 * 2026-11-26 and writes 'working' on every new set, so this server does too.
 */
export type SetType = 'working' | 'warmup';

/** Set tags the app knows. Anything else is normalised to null ("No Tag"). */
export const EXTRAS = ['assisted', 'drop', 'restpause', 'half'] as const;
export type Extra = (typeof EXTRAS)[number];

export const WORKOUT_TYPES = ['Deload', 'Hypertrophy', 'Strength'] as const;
/** Rep tempo keys and the labels the app shows for them (index.html TEMPOS). */
export const TEMPOS = { paused: 'Paused', longpause: 'Long Pause' } as const;
export type Tempo = keyof typeof TEMPOS;
export const TEMPO_KEYS = Object.keys(TEMPOS) as [Tempo, ...Tempo[]];

export const BODY_PARTS = ['Chest', 'Back', 'Shoulders', 'Biceps', 'Triceps', 'Legs', 'Glutes', 'Core'] as const;

/** reps and weight are strings in the app — they come straight off text inputs. */
export interface GymSet {
  reps: string;
  weight: string;
  /** Kept only so old data round-trips; new sets are always 'working'. */
  type: SetType;
  /** Retired Max Set flag (removed 2026-11-26). Old sets may be true; new ones are false. */
  max: boolean;
  extra: Extra | null;
  grip: string | null;
  brand: string | null;
  tempo: Tempo | null;
}

export interface Exercise {
  name: string;
  notes?: string;
  sets: GymSet[];
  /** Exercises sharing this id were done as a superset; they sit next to each other. */
  superset?: string;
}

export interface Workout {
  dateISO: string;
  startedAt: number;
  endedAt?: number;
  duration?: string;
  type?: string;
  bodyParts?: string[];
  exercises: Exercise[];
  comment?: string;
  synced?: boolean;
  editedAt?: number;
}

export interface Profile {
  name?: string;
  height?: string;
  bodyweight?: string;
  unit?: string;
  maxLifts?: unknown[];
  bodyweightLog?: { dateISO: string; weight: string }[];
  deloadResetISO?: string | null;
  brands?: string[];
  profileUpdatedAt?: number;
}

/**
 * A saved workout to do later. Mirrors the app: merged by id, newest editedAt wins,
 * a deleted id stays deleted via deletedTemplates. The app keeps the newest 50.
 */
export interface Template {
  id: string;
  name: string;
  createdAt: number;
  editedAt: number;
  source: 'claude' | 'app';
  type?: string;
  bodyParts?: string[];
  comment?: string;
  exercises: Exercise[];
}

export const TEMPLATE_CAP = 50;

/** Newest first, the order the app lists them in. */
export function sortTemplates(list: Template[]): Template[] {
  return [...list].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

/** The exact payload shape pushState() writes to gym_state.data. */
export interface GymState {
  history: Workout[];
  deleted: string[];
  profile: Profile;
  /** Saved workouts the app lists under Load a workout, and ids deleted on any device. */
  templates?: Template[];
  deletedTemplates?: string[];
  /** Any other key the app stores; carried through so a write never erases it. */
  [key: string]: unknown;
}

export const EMPTY_STATE: GymState = { history: [], deleted: [], profile: {} };

/**
 * Identity of a workout across devices — must stay byte-identical to the app's
 * workoutKey(), or a workout written here would merge as a second, separate one.
 */
export function workoutKey(w: Workout): string {
  return String(w?.startedAt || `${w?.dateISO}|${(w?.exercises || []).map((e) => e.name).join(',')}`);
}

export function isISODate(s: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
}

export function todayISO(): string {
  return new Date().toISOString().slice(0, 10);
}

const clean = (v: string | null | undefined): string | null => (v && v.trim()) || null;

/**
 * Coerce loose tool input into the set shape the app's logSet() writes.
 * Unknown tags and tempos become null; type/max get the app's fixed defaults.
 */
export function normalizeSet(raw: {
  reps: number | string;
  weight: number | string;
  extra?: string | null;
  grip?: string | null;
  brand?: string | null;
  tempo?: string | null;
}): GymSet {
  const extra = raw.extra && (EXTRAS as readonly string[]).includes(raw.extra) ? (raw.extra as Extra) : null;
  const tempo = raw.tempo && raw.tempo in TEMPOS ? (raw.tempo as Tempo) : null;
  return {
    reps: String(raw.reps ?? '').trim(),
    weight: String(raw.weight ?? '').trim(),
    type: 'working',
    max: false,
    extra,
    grip: clean(raw.grip),
    brand: clean(raw.brand),
    tempo
  };
}

/** Superset number per exercise for display (0 = not in one); a lone member doesn't count. */
export function supersetNumbers(exercises: Exercise[]): number[] {
  const no = exercises.map(() => 0);
  let n = 0;
  for (let i = 0; i < exercises.length; ) {
    const id = exercises[i]?.superset;
    let j = i + 1;
    while (id && j < exercises.length && exercises[j]?.superset === id) j++;
    if (j - i > 1) { n++; for (let k = i; k < j; k++) no[k] = n; }
    i = j;
  }
  return no;
}

export function setVolume(s: GymSet): number {
  return (parseFloat(s.weight) || 0) * (parseInt(s.reps, 10) || 0);
}

export function workoutVolume(w: Workout): number {
  return w.exercises.reduce((v, ex) => v + ex.sets.reduce((sv, s) => sv + setVolume(s), 0), 0);
}

export function workoutSetCount(w: Workout): number {
  return w.exercises.reduce((n, ex) => n + ex.sets.length, 0);
}

export function workingSets(w: Workout): number {
  return w.exercises.reduce((n, ex) => n + ex.sets.filter((s) => s.type !== 'warmup').length, 0);
}

/** Newest first — the order the app keeps history in. */
export function sortHistory(hist: Workout[]): Workout[] {
  return [...hist].sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
}

export function findWorkout(hist: Workout[], startedAt: number): Workout | undefined {
  return hist.find((w) => w.startedAt === startedAt);
}

/** Same tags as the app's history view; old warm-up and Max Set flags still show. */
export function describeSet(s: GymSet, unit: string): string {
  const tags = [
    s.type === 'warmup' ? 'warm up' : null,
    s.max ? 'max set' : null,
    s.extra ? s.extra : null,
    s.brand ? s.brand : null,
    s.grip ? s.grip : null,
    s.tempo ? TEMPOS[s.tempo as Tempo] || s.tempo : null
  ].filter(Boolean);
  return `${s.weight}${unit} x ${s.reps}${tags.length ? ` [${tags.join(', ')}]` : ''}`;
}
