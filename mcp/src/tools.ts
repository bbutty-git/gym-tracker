/**
 * The tools a Claude chat sees. Everything runs as the signed-in user via their
 * own Supabase token, so nothing here can reach another account's log.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Session } from './oauth.js';
import { readState, mutateState, userClient } from './store.js';
import {
  BODY_PARTS,
  EXTRAS,
  TEMPLATE_CAP,
  TEMPO_KEYS,
  bodyweightEntries,
  WORKOUT_TYPES,
  describeSet,
  findWorkout,
  isISODate,
  normalizeSet,
  supersetNumbers,
  setVolume,
  sortHistory,
  sortTemplates,
  todayISO,
  workingSets,
  workoutKey,
  workoutSetCount,
  workoutVolume,
  type Exercise,
  type GymSet,
  type Template,
  type TemplateExercise,
  type Workout
} from './gym.js';

const text = (s: string) => ({ content: [{ type: 'text' as const, text: s }] });

const setInput = z.object({
  reps: z.union([z.number(), z.string()]).describe('Reps performed, e.g. 8'),
  weight: z.union([z.number(), z.string()]).describe('Weight used, in the profile unit. Use 0 for bodyweight.'),
  extra: z
    .enum(EXTRAS)
    .nullish()
    .describe(
      'Optional finisher on this set. ' +
        'rack = strip the rack: near-failure, down 5 lb, repeat 3-4 times; dumbbell curls, hammer curls, laterals; not presses or dumbbell triceps extensions. ' +
        'stack = strip the stack: pin down 10 lb, 2-3 drops; pushdowns, machine curls, machine laterals, leg curls. ' +
        'restpause = rest-pause or myo-reps: about 15 reps, then 3-4 mini-sets of 4-5 with 10-15 s rest; best on machines and cables. ' +
        'lengthened = lengthened partials: 5-8 half reps in the stretched half after the last full rep; Bayesian and incline curls, overhead extensions, leg curls, leg extensions, calf raises, pulldowns; never presses or flies. ' +
        'mechdrop = mechanical drop: same weight, easier version; incline into standing curl, lean-away into upright lateral, overhead extension into pushdown. ' +
        'twentyones = 21s: 7 bottom-half, 7 top-half, 7 full reps; biceps curls only. ' +
        'giant = giant set: 3 exercises back to back on arm days; also give them the same superset label. ' +
        'drop = other drop set, half = half reps, assisted = assisted reps.'
    ),
  grip: z.string().nullish().describe('Grip type for cable machines, e.g. "wide grip", "neutral grip", "rope".'),
  brand: z.string().nullish().describe('Machine brand, e.g. "Hammer Strength", "Life Fitness".'),
  tempo: z.enum(TEMPO_KEYS).nullish().describe('Rep tempo: paused or long pause. Leave unset for normal.'),
  rir: z
    .number()
    .min(0)
    .max(10)
    .nullish()
    .describe('Reps in reserve the user reported, 0 = failure. Leave unset if unknown.'),
  rest: z.number().min(0).nullish().describe('Seconds rested before this set, if known. For a finished set only.'),
  restTarget: z
    .union([z.number(), z.string()])
    .nullish()
    .describe('Planned rest before this set: seconds (90) or "m:ss" ("1:30"). In a saved workout the app shows it as the placeholder in the Rest box.'),
  rirTarget: z
    .union([z.number(), z.string()])
    .nullish()
    .describe('Planned reps in reserve: 2, or a range like "1-2". Shown greyed in the app RIR field.')
});

const exerciseInput = z.object({
  name: z.string().min(1).describe('Exercise name, e.g. "Lat Pulldown".'),
  notes: z
    .string()
    .optional()
    .describe('Workout notes: the plan and form cues for this exercise. Shown in the app as "Workout notes".'),
  lifterNotes: z
    .string()
    .optional()
    .describe('Lifter\'s notes: the user\'s own notes from lifting (how it felt, seat setting, next time). Not used in saved workouts.'),
  sets: z.array(setInput).min(1),
  superset: z
    .string()
    .optional()
    .describe('Give exercises done as a superset the same label (e.g. "1") and list them next to each other. Leave unset otherwise.')
});

/** Saved workouts only: several exercises to choose from in one spot. */
const templateExerciseInput = exerciseInput.extend({
  options: z
    .array(
      z.object({
        name: z.string().trim().min(1).describe('Exercise name.'),
        notes: z.string().optional().describe('Workout notes for this option.'),
        sets: z
          .array(setInput)
          .min(1)
          .optional()
          .describe('Its own sets. Left out: same number of sets, reps and targets as the main exercise, weight blank.')
      })
    )
    .max(7)
    .optional()
    .describe(
      'Other exercises the user can pick instead in this spot, e.g. Dumbbell Press or Machine Press for Bench Press. ' +
        'The main exercise is the first choice, so do not repeat it here. The app lists them and the user picks one.'
    )
});

function toExercise(ex: z.infer<typeof exerciseInput>): Exercise {
  return {
    name: ex.name.trim(),
    notes: ex.notes || '',
    ...(ex.lifterNotes?.trim() ? { lifterNotes: ex.lifterNotes.trim() } : {}),
    sets: ex.sets.map(normalizeSet),
    ...(ex.superset ? { superset: ex.superset } : {})
  };
}

/**
 * A saved workout is a plan, not a record: the app loads its sets as the ones you'll do,
 * so a logged RIR or rest there would read as already done. Use restTarget/rirTarget.
 */
function toTemplateExercise(ex: z.infer<typeof templateExerciseInput>): TemplateExercise {
  const e = toPlannedExercise(ex);
  const seen = new Set([e.name.toLowerCase()]);
  const options: NonNullable<TemplateExercise['options']> = [];
  for (const o of ex.options || []) {
    const key = o.name.trim().toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const sets = o.sets || ex.sets.map((s) => ({ reps: s.reps, weight: '', restTarget: s.restTarget, rirTarget: s.rirTarget }));
    const { name, notes, sets: planned } = toPlannedExercise({ name: o.name, notes: o.notes, sets });
    options.push({ name, notes, sets: planned });
  }
  return options.length ? { ...e, options } : e;
}

function toPlannedExercise(ex: z.infer<typeof exerciseInput>): Exercise {
  const e = toExercise(ex);
  delete e.lifterNotes;   // the lifter writes these during the workout
  e.sets = e.sets.map(({ rir: _rir, rest: _rest, at: _at, ...plan }) => plan as GymSet);   // targets stay
  return e;
}

/**
 * update_workout replaces the exercise list. Keep what only the app can know about a
 * set (when it was logged, its rest and RIR) when the same exercise and set position is
 * still there and the edit didn't set a new value.
 */
function keepSetTiming(next: Exercise[], prev: Exercise[], given: Array<{ lifterNotes?: string }> = []): Exercise[] {
  const used = new Set<number>();
  return next.map((ex, n) => {
    const i = prev.findIndex((p, k) => !used.has(k) && p.name.toLowerCase() === ex.name.toLowerCase());
    if (i === -1) return ex;
    used.add(i);
    // an edit that leaves lifterNotes out keeps what the lifter wrote
    if (given[n]?.lifterNotes === undefined && prev[i]!.lifterNotes) ex.lifterNotes = prev[i]!.lifterNotes;
    const old = prev[i]!.sets;
    ex.sets = ex.sets.map((s, j) => {
      const o = old[j];
      if (!o) return s;
      const out: GymSet = { ...s };
      if (o.at != null) out.at = o.at;
      if (out.rest == null && o.rest != null) out.rest = o.rest;
      if (out.rir == null && o.rir != null) out.rir = o.rir;
      return out;
    });
    return ex;
  });
}

function templateText(t: Template, unit: string): string {
  const meta = [t.type, (t.bodyParts || []).join(', ')].filter(Boolean).join(' · ');
  const lines = [`${t.name}${meta ? ` — ${meta}` : ''}   id: ${t.id}`, ''];
  const ssNo = supersetNumbers(t.exercises);
  t.exercises.forEach((ex, e) => {
    lines.push(ssNo[e] ? `${ex.name}  [superset ${ssNo[e]}]` : ex.name);
    ex.sets.forEach((s, i) => lines.push(`  ${i + 1}. ${describeSet(s, unit)}`));
    if (ex.notes) lines.push(`  workout notes: ${ex.notes}`);
    if (ex.lifterNotes) lines.push(`  lifter's notes: ${ex.lifterNotes}`);
    (ex.options || []).forEach((o) => {
      lines.push(`  or ${o.name}`);
      o.sets.forEach((s, i) => lines.push(`    ${i + 1}. ${describeSet(s, unit)}`));
      if (o.notes) lines.push(`    workout notes: ${o.notes}`);
    });
    lines.push('');
  });
  if (t.comment) lines.push(`Comment: ${t.comment}`);
  return lines.join('\n').trimEnd();
}

function unitOf(profileUnit: string | undefined): string {
  return profileUnit || 'lbs';
}

function summarise(w: Workout, unit: string): string {
  const meta = [w.type, (w.bodyParts || []).join(', ')].filter(Boolean).join(' · ');
  return [
    `${w.dateISO}${meta ? ` — ${meta}` : ''}${w.duration ? ` (${w.duration})` : ''}`,
    `  ${w.exercises.length} exercises, ${workoutSetCount(w)} sets, ${Math.round(workoutVolume(w)).toLocaleString()} ${unit} volume`,
    `  id: ${w.startedAt}`
  ].join('\n');
}

function detail(w: Workout, unit: string): string {
  const meta = [w.type, (w.bodyParts || []).join(', ')].filter(Boolean).join(' · ');
  const lines = [
    `${w.dateISO}${meta ? ` — ${meta}` : ''}${w.duration ? ` (${w.duration})` : ''}   id: ${w.startedAt}`,
    ''
  ];
  const ssNo = supersetNumbers(w.exercises);
  w.exercises.forEach((ex, e) => {
    lines.push(ssNo[e] ? `${ex.name}  [superset ${ssNo[e]}]` : ex.name);
    ex.sets.forEach((s, i) => lines.push(`  ${i + 1}. ${describeSet(s, unit)}`));
    if (ex.notes) lines.push(`  workout notes: ${ex.notes}`);
    if (ex.lifterNotes) lines.push(`  lifter's notes: ${ex.lifterNotes}`);
    lines.push('');
  });
  if (w.comment) lines.push(`Comment: ${w.comment}`);
  lines.push(`Totals: ${workoutSetCount(w)} sets (${workingSets(w)} working), ${Math.round(workoutVolume(w)).toLocaleString()} ${unit} volume`);
  return lines.join('\n');
}

export function buildServer(session: Session): McpServer {
  const server = new McpServer(
    { name: 'gym-tracker', version: '1.0.0' },
    {
      instructions:
        'Read and update the user\'s Gym Tracker workout log. Weights and reps are stored as ' +
        'strings in the unit given by the profile (usually lbs). A workout is identified by its ' +
        'numeric "id" (its startedAt timestamp). Use log_workout only for a session that already ' +
        'happened. When the user wants a workout to do later, use save_template: it appears in the ' +
        'app under Load a workout, prefilled, and the user deletes it there or via delete_template. ' +
        'An exercise in a saved workout can carry options: other exercises the user can pick instead on the day. ' +
        'Put rest and RIR targets on each set (restTarget, rirTarget) and form cues in the exercise notes (shown as Workout notes); lifterNotes are the user\'s own notes from lifting. ' +
        'On finished sets, rir and rest are what the user actually did. The app owns in-progress ' +
        'workouts, which do not sync.'
    }
  );

  const sb = () => userClient(session.supabaseAccessToken);

  /* ------------------------------- read ------------------------------- */

  server.registerTool(
    'list_workouts',
    {
      title: 'List workouts',
      description:
        'Recent workouts, newest first, as a compact summary. Filter by body part, workout type or date range.',
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional().describe('Default 10.'),
        bodyPart: z.enum(BODY_PARTS).optional(),
        type: z.enum(WORKOUT_TYPES).optional(),
        since: z.string().optional().describe('Inclusive YYYY-MM-DD.'),
        until: z.string().optional().describe('Inclusive YYYY-MM-DD.')
      },
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ limit, bodyPart, type, since, until }) => {
      const state = await readState(sb(), session.userId);
      const unit = unitOf(state.profile.unit);
      let hist = sortHistory(state.history);
      if (bodyPart) hist = hist.filter((w) => (w.bodyParts || []).includes(bodyPart));
      if (type) hist = hist.filter((w) => w.type === type);
      if (since) hist = hist.filter((w) => w.dateISO >= since);
      if (until) hist = hist.filter((w) => w.dateISO <= until);
      const page = hist.slice(0, limit ?? 10);
      if (!page.length) return text('No workouts match that.');
      return text(
        `${page.length} of ${hist.length} matching workouts:\n\n${page.map((w) => summarise(w, unit)).join('\n\n')}`
      );
    }
  );

  server.registerTool(
    'get_workout',
    {
      title: 'Get one workout',
      description: 'Every exercise and set of a single workout, by its id or by date.',
      inputSchema: {
        id: z.number().optional().describe('The workout id from list_workouts.'),
        date: z.string().optional().describe('YYYY-MM-DD. Used when id is not given; picks the latest that day.')
      },
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ id, date }) => {
      const state = await readState(sb(), session.userId);
      const unit = unitOf(state.profile.unit);
      const hist = sortHistory(state.history);
      const w = id != null ? findWorkout(hist, id) : date ? hist.find((x) => x.dateISO === date) : hist[0];
      if (!w) return text('No workout found for that id or date.');
      return text(detail(w, unit));
    }
  );

  server.registerTool(
    'exercise_history',
    {
      title: 'History for one exercise',
      description:
        'Every logged set of a named exercise over time, newest first, with the heaviest set and best estimated 1RM. Use this for progress questions.',
      inputSchema: {
        exercise: z.string().min(1).describe('Matched case-insensitively as a substring, so "row" finds Barbell Row.'),
        limit: z.number().int().min(1).max(50).optional().describe('How many sessions to return. Default 10.')
      },
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ exercise, limit }) => {
      const state = await readState(sb(), session.userId);
      const unit = unitOf(state.profile.unit);
      const q = exercise.trim().toLowerCase();
      const rows: { dateISO: string; name: string; sets: typeof state.history[number]['exercises'][number]['sets'] }[] = [];
      sortHistory(state.history).forEach((w) => {
        w.exercises.forEach((ex) => {
          if (ex.name.toLowerCase().includes(q)) rows.push({ dateISO: w.dateISO, name: ex.name, sets: ex.sets });
        });
      });
      if (!rows.length) return text(`Nothing logged matching "${exercise}".`);

      let best = { weight: 0, reps: 0, dateISO: '', e1rm: 0 };
      rows.forEach((r) =>
        r.sets.forEach((s) => {
          const wt = parseFloat(s.weight) || 0;
          const rp = parseInt(s.reps, 10) || 0;
          const e1rm = wt * (1 + rp / 30); // Epley
          if (e1rm > best.e1rm) best = { weight: wt, reps: rp, dateISO: r.dateISO, e1rm };
        })
      );

      const page = rows.slice(0, limit ?? 10);
      const body = page
        .map((r) => `${r.dateISO} — ${r.name}\n${r.sets.map((s, i) => `  ${i + 1}. ${describeSet(s, unit)}`).join('\n')}`)
        .join('\n\n');
      return text(
        `${rows.length} sessions matching "${exercise}" (showing ${page.length}).\n` +
          `Best set: ${best.weight}${unit} x ${best.reps} on ${best.dateISO} (est. 1RM ${Math.round(best.e1rm)}${unit})\n\n${body}`
      );
    }
  );

  server.registerTool(
    'workout_stats',
    {
      title: 'Training summary',
      description:
        'Totals and frequency over a window, plus how many days since each body part was last trained (based on the body parts tagged on each workout).',
      inputSchema: { since: z.string().optional().describe('Inclusive YYYY-MM-DD. Defaults to the last 30 days.') },
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ since }) => {
      const state = await readState(sb(), session.userId);
      const unit = unitOf(state.profile.unit);
      const from = since || new Date(Date.now() - 30 * 86400_000).toISOString().slice(0, 10);
      const hist = sortHistory(state.history);
      const win = hist.filter((w) => w.dateISO >= from);

      const last: Record<string, string> = {};
      hist.forEach((w) => (w.bodyParts || []).forEach((bp) => {
        if (!last[bp] || w.dateISO > last[bp]!) last[bp] = w.dateISO;
      }));
      const today = todayISO();
      const days = (iso: string) => Math.round((Date.parse(today) - Date.parse(iso)) / 86400_000);

      const recency = BODY_PARTS.map((bp) =>
        last[bp] ? `  ${bp}: ${days(last[bp]!)}d ago (${last[bp]})` : `  ${bp}: never tagged`
      ).join('\n');

      const untagged = hist.filter((w) => !(w.bodyParts || []).length).length;
      return text(
        [
          `Since ${from}: ${win.length} workouts, ${win.reduce((n, w) => n + workoutSetCount(w), 0)} sets ` +
            `(${win.reduce((n, w) => n + workingSets(w), 0)} working), ` +
            `${Math.round(win.reduce((v, w) => v + workoutVolume(w), 0)).toLocaleString()} ${unit} volume.`,
          `All time: ${hist.length} workouts.`,
          '',
          'Days since each body part:',
          recency,
          untagged ? `\n(${untagged} workouts have no body parts tagged and are not counted above.)` : ''
        ].join('\n')
      );
    }
  );

  /* ------------------------------ write ------------------------------- */

  server.registerTool(
    'log_workout',
    {
      title: 'Log a completed workout',
      description:
        'Add a finished workout to the log. It appears in the app\'s History after its next sync. For a session that already happened — the app owns in-progress workouts.',
      inputSchema: {
        dateISO: z.string().optional().describe('YYYY-MM-DD. Defaults to today.'),
        type: z.enum(WORKOUT_TYPES).optional(),
        bodyParts: z.array(z.enum(BODY_PARTS)).optional(),
        exercises: z.array(exerciseInput).min(1),
        comment: z.string().optional(),
        duration: z.string().optional().describe('Free text, e.g. "48 min".')
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
    },
    async ({ dateISO, type, bodyParts, exercises, comment, duration }) => {
      const date = dateISO || todayISO();
      if (!isISODate(date)) return text(`"${date}" is not a valid YYYY-MM-DD date.`);
      const now = Date.now();
      const workout: Workout = {
        dateISO: date,
        startedAt: now,
        endedAt: now,
        exercises: exercises.map(toExercise),
        synced: false,
        editedAt: now // must beat any copy the phone holds, or the merge drops this
      };
      if (type) workout.type = type;
      if (bodyParts?.length) workout.bodyParts = bodyParts;
      if (comment) workout.comment = comment;
      if (duration) workout.duration = duration;

      const state = await mutateState(sb(), session.userId, (s) => {
        s.history = sortHistory([workout, ...s.history]);
      });
      const unit = unitOf(state.profile.unit);
      return text(`Logged.\n\n${detail(workout, unit)}`);
    }
  );

  server.registerTool(
    'update_workout',
    {
      title: 'Edit a logged workout',
      description:
        'Change a workout already in the log. Only the fields you pass are touched; passing exercises replaces the whole exercise list.',
      inputSchema: {
        id: z.number().describe('The workout id from list_workouts.'),
        dateISO: z.string().optional(),
        type: z.enum(WORKOUT_TYPES).optional(),
        bodyParts: z.array(z.enum(BODY_PARTS)).optional(),
        exercises: z.array(exerciseInput).optional().describe('Replaces every exercise on the workout.'),
        comment: z.string().optional()
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }
    },
    async ({ id, dateISO, type, bodyParts, exercises, comment }) => {
      if (dateISO && !isISODate(dateISO)) return text(`"${dateISO}" is not a valid YYYY-MM-DD date.`);
      let found: Workout | undefined;
      const state = await mutateState(sb(), session.userId, (s) => {
        const w = findWorkout(s.history, id);
        if (!w) return;
        if (dateISO) w.dateISO = dateISO;
        if (type) w.type = type;
        if (bodyParts) w.bodyParts = bodyParts;
        if (comment !== undefined) w.comment = comment;
        if (exercises) {
          w.exercises = keepSetTiming(exercises.map(toExercise), w.exercises || [], exercises);
        }
        w.editedAt = Date.now();
        w.synced = false;
        found = w;
      });
      if (!found) return text(`No workout with id ${id}.`);
      return text(`Updated.\n\n${detail(found, unitOf(state.profile.unit))}`);
    }
  );

  server.registerTool(
    'delete_workout',
    {
      title: 'Delete a workout',
      description:
        'Remove a workout from the log for good. It is tombstoned the same way the app does it, so it will not reappear from another device.',
      inputSchema: { id: z.number().describe('The workout id from list_workouts.') },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }
    },
    async ({ id }) => {
      let removed: Workout | undefined;
      await mutateState(sb(), session.userId, (s) => {
        const w = findWorkout(s.history, id);
        if (!w) return;
        removed = w;
        s.history = s.history.filter((x) => x !== w);
        const key = workoutKey(w);
        if (!s.deleted.includes(key)) s.deleted = [...s.deleted, key].slice(-500);
      });
      if (!removed) return text(`No workout with id ${id}.`);
      return text(`Deleted the ${removed.dateISO} workout (${removed.exercises.length} exercises).`);
    }
  );

  server.registerTool(
    'log_bodyweight',
    {
      title: 'Log bodyweight',
      description: 'Add a bodyweight entry to the profile trend.',
      inputSchema: {
        weight: z.union([z.number(), z.string()]).describe('In the profile unit.'),
        dateISO: z.string().optional().describe('YYYY-MM-DD. Defaults to today.')
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
    },
    async ({ weight, dateISO }) => {
      const date = dateISO || todayISO();
      if (!isISODate(date)) return text(`"${date}" is not a valid YYYY-MM-DD date.`);
      const value = String(weight).trim();
      const state = await mutateState(sb(), session.userId, (s) => {
        // the app's {date, value} shape; also repairs entries older builds wrote as {dateISO, weight}
        const log = bodyweightEntries(s.profile.bodyweightLog).filter((e) => e.date !== date);
        s.profile.bodyweightLog = [...log, { date, value }].sort((a, b) => a.date.localeCompare(b.date));
        s.profile.bodyweight = value;
        s.profile.profileUpdatedAt = Date.now(); // profile is last-write-wins on merge
      });
      return text(`Bodyweight ${value} ${unitOf(state.profile.unit)} recorded for ${date}.`);
    }
  );

  /* ----------------------------- templates ---------------------------- */

  server.registerTool(
    'save_template',
    {
      title: 'Save a workout to do later',
      description:
        'Save a prefilled workout the user will do later. It shows up in the app under Load a workout ' +
        '(the app syncs when that sheet opens); loading it prefills every exercise, set and note, and ' +
        'the user can still change anything. Give each set a restTarget (rest before it) and rirTarget; ' +
        'the app shows them greyed with restTarget as the rest placeholder. Form cues go in notes (the app\'s Workout notes); leave lifterNotes for the user. ' +
        'To let the user choose between exercises on the day, put the alternatives in that exercise\'s options. ' +
        'Reuse the user\'s existing exercise names (check exercise_history or list_workouts) so stats line up.',
      inputSchema: {
        name: z.string().trim().min(1).max(60).describe('Short name shown in the app, e.g. "Push day, Thu".'),
        type: z.enum(WORKOUT_TYPES).optional(),
        bodyParts: z.array(z.enum(BODY_PARTS)).optional(),
        exercises: z.array(templateExerciseInput).min(1).max(30),
        comment: z.string().max(500).optional().describe('Prefills the workout comment in the app.'),
        replace: z
          .boolean()
          .optional()
          .describe('Overwrite an existing saved workout with the same name instead of adding a second one.')
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
    },
    async ({ name, type, bodyParts, exercises, comment, replace }) => {
      const choices = exercises.flatMap((ex) => [ex, ...(ex.options || [])]);
      const tooMany = choices.find((ex) => (ex.sets || []).length > 20);
      if (tooMany) return text(`"${tooMany.name}" has ${tooMany.sets!.length} sets; keep it to 20 or fewer.`);
      const longNote = choices.find((ex) => (ex.notes || '').length > 500);
      if (longNote) return text(`The notes for "${longNote.name}" are over 500 characters; shorten them.`);

      const now = Date.now();
      let tpl: Template = {
        id: `tpl_${now}`,
        name: name.trim(),
        createdAt: now,
        editedAt: now,
        source: 'claude',
        exercises: exercises.map(toTemplateExercise)
      };
      if (type) tpl.type = type;
      if (bodyParts?.length) tpl.bodyParts = bodyParts;
      if (comment?.trim()) tpl.comment = comment.trim();

      let replaced = false;
      let dropped: Template[] = [];
      const state = await mutateState(sb(), session.userId, (s) => {
        const del = new Set(s.deletedTemplates || []);
        let list = (Array.isArray(s.templates) ? s.templates : []).filter((t) => t && !del.has(t.id));
        const same = list.find((t) => t.name.trim().toLowerCase() === tpl.name.toLowerCase());
        if (same && replace) {
          tpl = { ...tpl, id: same.id, createdAt: same.createdAt }; // same id, newer editedAt wins the merge
          list = list.filter((t) => t !== same);
          replaced = true;
        }
        while (list.some((t) => t.id === tpl.id)) tpl.id = `tpl_${Number(tpl.id.slice(4)) + 1}`;
        const sorted = sortTemplates([tpl, ...list]);
        dropped = sorted.slice(TEMPLATE_CAP);
        s.templates = sorted.slice(0, TEMPLATE_CAP);
      });
      const unit = unitOf(state.profile.unit);
      const clash = !replaced && (state.templates || []).filter((t) => t.name.toLowerCase() === tpl.name.toLowerCase()).length > 1;
      return text(
        [
          `${replaced ? 'Replaced' : 'Saved'}. In the app: Load a workout → "${tpl.name}".`,
          clash ? `(There was already a saved workout called "${tpl.name}"; pass replace: true to overwrite instead.)` : '',
          dropped.length ? `(The app keeps ${TEMPLATE_CAP} saved workouts, so the oldest was removed: ${dropped.map((t) => `"${t.name}"`).join(', ')}.)` : '',
          '',
          templateText(tpl, unit)
        ].filter((l, i) => l || i === 3).join('\n')
      );
    }
  );

  server.registerTool(
    'list_templates',
    {
      title: 'List saved workouts',
      description: 'The saved workouts waiting in the app under Load a workout, newest first.',
      inputSchema: {
        id: z.string().optional().describe('Pass an id to see that saved workout in full.')
      },
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ id }) => {
      const state = await readState(sb(), session.userId);
      const del = new Set(state.deletedTemplates || []);
      const list = sortTemplates((Array.isArray(state.templates) ? state.templates : []).filter((t) => t && !del.has(t.id)));
      const unit = unitOf(state.profile.unit);
      if (id) {
        const t = list.find((x) => x.id === id);
        return text(t ? templateText(t, unit) : `No saved workout with id ${id}.`);
      }
      if (!list.length) return text('No saved workouts. Use save_template to add one.');
      return text(
        list
          .map((t) => {
            const meta = [`${t.exercises.length} exercises`, (t.bodyParts || []).join(', '), t.createdAt ? `saved ${new Date(t.createdAt).toISOString().slice(0, 10)}` : '']
              .filter(Boolean)
              .join(' · ');
            return `${t.name}\n  ${meta}\n  id: ${t.id}`;
          })
          .join('\n\n')
      );
    }
  );

  server.registerTool(
    'delete_template',
    {
      title: 'Delete a saved workout',
      description:
        'Remove a saved workout from the app\'s Load a workout list on every device. Workouts already done from it stay in History.',
      inputSchema: {
        id: z.string().optional().describe('The id from list_templates.'),
        name: z.string().optional().describe('Or the exact name, if no id.')
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }
    },
    async ({ id, name }) => {
      if (!id && !name) return text('Pass the id (from list_templates) or the exact name.');
      let removed: Template | undefined;
      let ambiguous = 0;
      await mutateState(sb(), session.userId, (s) => {
        const list = Array.isArray(s.templates) ? s.templates : [];
        const del = new Set(s.deletedTemplates || []);
        const live = list.filter((t) => t && !del.has(t.id));
        const hits = id ? live.filter((t) => t.id === id) : live.filter((t) => t.name.trim().toLowerCase() === name!.trim().toLowerCase());
        if (hits.length !== 1) { ambiguous = hits.length; return; }
        removed = hits[0];
        s.templates = list.filter((t) => t !== removed);
        s.deletedTemplates = [...(s.deletedTemplates || []).filter((x) => x !== removed!.id), removed!.id].slice(-200);
      });
      if (!removed) {
        return text(ambiguous > 1
          ? `${ambiguous} saved workouts are called "${name}"; pass the id from list_templates.`
          : `No saved workout ${id ? `with id ${id}` : `called "${name}"`}.`);
      }
      return text(`Deleted "${removed.name}". It disappears from the app on its next sync.`);
    }
  );

  return server;
}

export { setVolume };
