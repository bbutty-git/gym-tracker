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
export const EXTRAS = [
  'assisted', 'drop', 'restpause', 'half', 'rack', 'stack', 'lengthened', 'mechdrop', 'twentyones', 'giant'
] as const;
export type Extra = (typeof EXTRAS)[number];

/** Readable names for the tags whose key doesn't speak for itself (index.html EXTRAS). */
const EXTRA_LABELS: Partial<Record<Extra, string>> = {
  restpause: 'rest-pause / myo-reps',
  rack: 'strip the rack',
  stack: 'strip the stack',
  lengthened: 'lengthened partials',
  mechdrop: 'mechanical drop',
  twentyones: '21s',
  giant: 'giant set'
};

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
  /** Reps in reserve the user typed for this set (0 = failure). Optional; missing on older sets. */
  rir?: number | null;
  /** When the set was logged in the app (ms since epoch). Missing on older or typed-in sets. */
  at?: number;
  /** Seconds of rest before this set (since the previous set logged in the workout). */
  rest?: number | null;
  /** Planned rest before this set, in seconds (from a saved workout). Shown as the placeholder in the Rest box. */
  restTarget?: number;
  /** Planned RIR, e.g. "2" or "1–2" (from a saved workout). Shown greyed in the app's RIR field. */
  rirTarget?: string;
}

export interface Exercise {
  name: string;
  /** Workout notes: the plan and form cues for this exercise (what a saved workout prefills). */
  notes?: string;
  /** Lifter's notes: what the user wrote about it while lifting (how it felt, settings, next time). */
  lifterNotes?: string;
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

export interface BodyweightEntry {
  date: string;
  value: string;
}

/** Bodyweight log in the app's {date, value} shape, one entry per day, oldest first. */
export function bodyweightEntries(log: unknown): BodyweightEntry[] {
  const byDay = new Map<string, BodyweightEntry>();
  (Array.isArray(log) ? log : []).forEach((e: any) => {
    if (!e || typeof e !== 'object') return;
    const date = e.date ?? e.dateISO;
    const value = e.value ?? e.weight;
    if (typeof date === 'string' && date && value != null && String(value).trim() !== '') {
      byDay.set(date, { date, value: String(value) });
    }
  });
  return [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date));
}

export interface Profile {
  name?: string;
  height?: string;
  bodyweight?: string;
  unit?: string;
  maxLifts?: unknown[];
  /** The app's shape. Older connector builds wrote {dateISO, weight}; read both via bodyweightEntries(). */
  bodyweightLog?: BodyweightEntry[];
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
  exercises: TemplateExercise[];
}

/** Another exercise the user can pick instead in the same spot of a saved workout. */
export type ExerciseOption = Pick<Exercise, 'name' | 'notes' | 'sets'>;

/** The exercise itself is the default choice; options lists the others. Older apps ignore the key. */
export interface TemplateExercise extends Exercise {
  options?: ExerciseOption[];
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
  rir?: number | null;
  rest?: number | null;
  restTarget?: number | string | null;
  rirTarget?: number | string | null;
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
    tempo,
    rir: normalizeRir(raw.rir),
    ...(raw.rest != null && raw.rest > 0 ? { rest: Math.round(raw.rest) } : {}),
    ...planTargets(raw)
  };
}

/** "1:30" or 90 → 90 seconds; same reading as the app's rest field. */
export function parseRestSeconds(v: unknown): number | null {
  const t = String(v ?? '').trim();
  if (!t) return null;
  const m = /^(\d+):(\d{1,2})$/.exec(t);
  if (m) return +m[1]! * 60 + +m[2]!;
  const n = parseFloat(t);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n < 10 ? n * 60 : n);
}

/** "1-2", "1 to 2", 2 → "1–2" / "2"; anything else is dropped. Mirrors the app. */
export function normRirTarget(v: unknown): string | null {
  const t = String(v ?? '').trim().replace(/\s*(?:-|–|to)\s*/, '–');
  return /^\d{1,2}(–\d{1,2})?$/.test(t) ? t : null;
}

function planTargets(raw: { restTarget?: unknown; rirTarget?: unknown }): Pick<GymSet, 'restTarget' | 'rirTarget'> {
  const out: Pick<GymSet, 'restTarget' | 'rirTarget'> = {};
  const rt = parseRestSeconds(raw.restTarget);
  if (rt) out.restTarget = rt;
  const rir = normRirTarget(raw.rirTarget);
  if (rir) out.rirTarget = rir;
  return out;
}

/** Whole reps in reserve, 0–10, like the app's RIR field. Anything else is unset. */
export function normalizeRir(v: unknown): number | null {
  const n = typeof v === 'string' ? parseFloat(v) : typeof v === 'number' ? v : NaN;
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.min(10, Math.round(n));
}

export function rirLabel(v: number | null | undefined): string | null {
  return v == null || !Number.isFinite(v) ? null : String(v);
}

export function fmtRest(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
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
    s.extra ? EXTRA_LABELS[s.extra] || s.extra : null,
    s.brand ? s.brand : null,
    s.grip ? s.grip : null,
    s.tempo ? TEMPOS[s.tempo as Tempo] || s.tempo : null,
    rirLabel(s.rir) ? `RIR ${rirLabel(s.rir)}` : null,
    s.rest ? `rest ${fmtRest(s.rest)}` : null,
    s.rirTarget ? `target RIR ${s.rirTarget}` : null,
    s.restTarget ? `target rest ${fmtRest(s.restTarget)}` : null
  ].filter(Boolean);
  return `${s.weight === '' ? 'weight blank' : s.weight + unit} x ${s.reps}${tags.length ? ` [${tags.join(', ')}]` : ''}`;
}
