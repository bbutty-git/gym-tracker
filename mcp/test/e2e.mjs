// End-to-end: OAuth discovery -> DCR -> login -> PKCE token exchange -> MCP calls.
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { startFakeSupabase, USER_ID } from './fake-supabase.mjs';

let pass = 0, fail = 0;
const ok = (label, cond, extra) => {
  if (cond) { pass++; console.log('PASS  ' + label); }
  else { fail++; console.log('**FAIL**  ' + label + (extra ? `\n      ${extra}` : '')); }
};

const b64url = (b) => Buffer.from(b).toString('base64').replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');

const SEED = {
  history: [
    { dateISO: '2026-08-18', startedAt: 1000, type: 'Hypertrophy', bodyParts: ['Back'], editedAt: 1000,
      exercises: [
        { name: 'Lat Pulldown', notes: '', sets: [
          { reps: '12', weight: '100', type: 'working', max: false, extra: null },
          { reps: '10', weight: '110', type: 'working', max: true,  extra: null }] },
        { name: 'Seated Row', notes: '', sets: [
          { reps: '10', weight: '140', type: 'working', max: false, extra: null, rir: 2, at: 1500, rest: 95 }] }
      ] },
    { dateISO: '2026-08-15', startedAt: 900, type: 'Strength', bodyParts: ['Chest'], editedAt: 900,
      exercises: [{ name: 'Bench Press', notes: '', sets: [
        { reps: '5', weight: '185', type: 'working', max: false, extra: null }] }] }
  ],
  deleted: [],
  // app entries are {date, value}; one left over from an older connector build is {dateISO, weight}
  profile: { unit: 'lbs', profileUpdatedAt: 1,
    bodyweightLog: [{ date: '2026-08-01', value: '183' }, { dateISO: '2026-08-10', weight: '182' }] },
  // written by the app; the connector must carry these through every write untouched
  templates: [{ id: 'tpl_1', name: 'Push day', createdAt: 5, editedAt: 5, source: 'claude',
    exercises: [{ name: 'Bench Press', notes: 'Pause on chest', sets: [{ weight: '185', reps: '8' }] }] }],
  deletedTemplates: ['tpl_0'],
  futureKey: { kept: true }
};

const fake = await startFakeSupabase(SEED);
process.env.SUPABASE_URL = fake.url;
process.env.SUPABASE_ANON_KEY = 'anon-test-key';
process.env.OAUTH_SIGNING_SECRET = 'test-secret-that-is-definitely-long-enough';

const { default: handler } = await import('../dist/api/index.js');

// Vercel-style body parsing in front of the handler
const app = createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  // Vercel always terminates TLS and sets this; locally we are plain http, so say so
  // rather than special-casing originOf() for tests.
  req.headers['x-forwarded-proto'] = 'http';
  const ct = req.headers['content-type'] || '';
  if (raw && ct.includes('application/json')) { try { req.body = JSON.parse(raw); } catch { req.body = raw; } }
  else if (raw) req.body = raw;
  await handler(req, res);
});
await new Promise((r) => app.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${app.address().port}`;

/* ---------- health ---------- */
const health = await (await fetch(`${base}/health`)).json();
ok('health reports the signing secret is set', health.status === 'ok' && health.signing_secret === 'set', JSON.stringify(health));
ok('health lists our variables by name so a typo is visible',
  Array.isArray(health.deployment?.our_variables_present) &&
  health.deployment.our_variables_present.includes('OAUTH_SIGNING_SECRET') &&
  health.deployment.our_variables_present.includes('SUPABASE_URL'),
  JSON.stringify(health.deployment));
ok('health never exposes a variable value',
  !JSON.stringify(health).includes(process.env.OAUTH_SIGNING_SECRET), 'value leaked into /health');

// signingSecret() reads process.env at call time, so this exercises the real path.
const savedSecret = process.env.OAUTH_SIGNING_SECRET;
delete process.env.OAUTH_SIGNING_SECRET;
const sick = await fetch(`${base}/health`);
const sickJson = await sick.json();
ok('health reports a missing signing secret instead of looking fine',
  sick.status === 500 && sickJson.status === 'misconfigured' && /is not set/.test(sickJson.signing_secret),
  `${sick.status} ${JSON.stringify(sickJson)}`);

process.env.OAUTH_SIGNING_SECRET = 'too-short';
const shortSecret = await (await fetch(`${base}/health`)).json();
ok('health distinguishes a too-short secret from a missing one',
  /only 9 characters/.test(shortSecret.signing_secret), JSON.stringify(shortSecret));
process.env.OAUTH_SIGNING_SECRET = savedSecret;

/* ---------- discovery ---------- */
const unauth = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
ok('unauthenticated /mcp returns 401', unauth.status === 401, `got ${unauth.status}`);
ok('401 points at the protected-resource metadata',
  (unauth.headers.get('www-authenticate') || '').includes('/.well-known/oauth-protected-resource'),
  unauth.headers.get('www-authenticate'));

const prm = await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json();
ok('protected-resource metadata advertises this server', prm.authorization_servers?.[0] === base, JSON.stringify(prm));

const asm = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
ok('AS metadata requires PKCE S256', asm.code_challenge_methods_supported?.includes('S256'));
ok('AS metadata lists both grants',
  asm.grant_types_supported?.includes('authorization_code') && asm.grant_types_supported?.includes('refresh_token'));

/* ---------- dynamic client registration ---------- */
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const reg = await (await fetch(`${base}/register`, { method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: 'Claude' }) })).json();
ok('DCR issues a client_id', typeof reg.client_id === 'string' && reg.client_id.length > 20);

const badReg = await fetch(`${base}/register`, { method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ redirect_uris: ['http://evil.test/cb'] }) });
ok('DCR rejects non-loopback http redirect_uris', badReg.status === 400, `got ${badReg.status}`);

const loopback = await fetch(`${base}/register`, { method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ redirect_uris: ['http://127.0.0.1:41999/cb'], client_name: 'Claude Code' }) });
ok('DCR accepts a loopback http redirect_uri (OAuth 2.1 native clients)', loopback.status === 201, `got ${loopback.status}`);

const mixed = await fetch(`${base}/register`, { method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ redirect_uris: [REDIRECT, 'http://localhost:8080/cb'] }) });
ok('DCR accepts https and loopback together', mixed.status === 201, `got ${mixed.status}`);

const emptyBody = await fetch(`${base}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
const emptyBodyJson = await emptyBody.json();
ok('DCR names the empty-body case rather than blaming the redirect_uri',
  emptyBody.status === 400 && emptyBodyJson.error === 'invalid_client_metadata', JSON.stringify(emptyBodyJson));

/* ---------- authorize ---------- */
const verifier = b64url(randomBytes(32));
const challenge = b64url(createHash('sha256').update(verifier, 'ascii').digest());
const authQs = new URLSearchParams({ client_id: reg.client_id, redirect_uri: REDIRECT, state: 'xyz',
  code_challenge: challenge, code_challenge_method: 'S256' });

const loginPage = await fetch(`${base}/authorize?${authQs}`);
ok('authorize renders a login page', loginPage.status === 200 && (await loginPage.text()).includes('Connect Gym Tracker'));

const forged = new URLSearchParams(authQs); forged.set('redirect_uri', 'https://evil.test/cb');
ok('authorize rejects an unregistered redirect_uri', (await fetch(`${base}/authorize?${forged}`)).status === 400);

const tamper = new URLSearchParams(authQs); tamper.set('client_id', reg.client_id.slice(0, -3) + 'aaa');
ok('authorize rejects a tampered client_id', (await fetch(`${base}/authorize?${tamper}`)).status === 400);

const wrongPw = await fetch(`${base}/authorize`, { method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ ...Object.fromEntries(authQs), username: 'ben', password: 'nope' }).toString() });
ok('wrong password does not issue a code', wrongPw.status === 401);

const login = await fetch(`${base}/authorize`, { method: 'POST', redirect: 'manual',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ ...Object.fromEntries(authQs), username: 'ben', password: fake.credentials.password }).toString() });
ok('correct password redirects back to the client', login.status === 302);
const cb = new URL(login.headers.get('location'));
ok('redirect carries state', cb.searchParams.get('state') === 'xyz');
const code = cb.searchParams.get('code');
ok('redirect carries a code', !!code);

/* ---------- token ---------- */
const badPkce = await fetch(`${base}/token`, { method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT,
    code_verifier: b64url(randomBytes(32)) }).toString() });
ok('token rejects a wrong PKCE verifier', badPkce.status === 400);

const tok = await (await fetch(`${base}/token`, { method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT,
    code_verifier: verifier }).toString() })).json();
ok('token exchange returns a bearer access token', tok.token_type === 'Bearer' && !!tok.access_token, JSON.stringify(tok));
ok('token exchange returns a refresh token', !!tok.refresh_token);

const refreshed = await (await fetch(`${base}/token`, { method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tok.refresh_token }).toString() })).json();
ok('refresh_token grant returns a fresh pair', !!refreshed.access_token && !!refreshed.refresh_token);

/* ---------- MCP ---------- */
let rpcId = 0;
async function rpc(method, params, token = tok.access_token) {
  const r = await fetch(`${base}/mcp`, { method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }) });
  const t = await r.text();
  try { return JSON.parse(t); } catch { return { raw: t, status: r.status }; }
}

const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {},
  clientInfo: { name: 'test', version: '1' } });
ok('initialize succeeds', init.result?.serverInfo?.name === 'gym-tracker', JSON.stringify(init).slice(0, 300));

const list = await rpc('tools/list', {});
const names = (list.result?.tools || []).map((t) => t.name).sort();
ok('all eleven tools are exposed',
  JSON.stringify(names) === JSON.stringify(['delete_template','delete_workout','exercise_history','get_workout','list_templates','list_workouts','log_bodyweight','log_workout','save_template','update_workout','workout_stats']),
  JSON.stringify(names));

const call = async (name, args) => {
  const r = await rpc('tools/call', { name, arguments: args });
  return r.result?.content?.[0]?.text ?? JSON.stringify(r);
};

const listed = await call('list_workouts', { limit: 5 });
ok('list_workouts returns both seeded workouts', listed.includes('2026-08-18') && listed.includes('2026-08-15'), listed);

const backOnly = await call('list_workouts', { bodyPart: 'Back' });
ok('list_workouts filters by body part', backOnly.includes('2026-08-18') && !backOnly.includes('2026-08-15'), backOnly);

const one = await call('get_workout', { id: 1000 });
ok('get_workout shows every set', one.includes('Lat Pulldown') && one.includes('110lbs x 10') && one.includes('max set'), one);
ok('get_workout shows RIR and rest the app logged', one.includes('140lbs x 10 [RIR 2, rest 1:35]'), one);

const hist = await call('exercise_history', { exercise: 'pulldown' });
ok('exercise_history finds by substring and reports a best set',
  hist.includes('Lat Pulldown') && hist.includes('est. 1RM'), hist);

const stats = await call('workout_stats', { since: '2026-01-01' });
ok('workout_stats counts all workouts', stats.includes('2 workouts'), stats);

/* ---------- writes ---------- */
const logged = await call('log_workout', {
  dateISO: '2026-08-22', type: 'Hypertrophy', bodyParts: ['Back'],
  exercises: [{ name: 'Barbell Row', sets: [
    { reps: 8, weight: 185 }, { reps: 8, weight: 185, max: true }, { reps: 12, weight: 95, type: 'warmup' }] },
    { name: 'Lat Pulldown', sets: [
      { reps: 10, weight: 120, grip: 'neutral grip', brand: 'Hammer Strength', tempo: 'longpause' }] }]
});
ok('log_workout writes the workout', logged.includes('Barbell Row') && logged.includes('185lbs x 8'), logged);

const afterLog = fake.current();
ok('log_workout keeps saved templates and their tombstones',
  afterLog.templates?.[0]?.id === 'tpl_1' && afterLog.templates[0].exercises[0].notes === 'Pause on chest' &&
  afterLog.deletedTemplates?.[0] === 'tpl_0', JSON.stringify({ t: afterLog.templates, d: afterLog.deletedTemplates }));
ok('log_workout keeps keys it does not know', afterLog.futureKey?.kept === true, JSON.stringify(afterLog.futureKey));
const added = afterLog.history.find((w) => w.dateISO === '2026-08-22');
ok('logged workout reaches the database', !!added);
ok('logged workout has editedAt set so the app merge keeps it', !!added && added.editedAt > 0);
ok('logged sets use the app string shape', !!added && added.exercises[0].sets[0].reps === '8' && added.exercises[0].sets[0].weight === '185');
ok('retired Max Set and warm-up inputs are ignored',
  !!added && added.exercises[0].sets.every((s) => s.type === 'working' && s.max === false), JSON.stringify(added?.exercises[0].sets));
const pd = added?.exercises[1]?.sets[0];
ok('grip, brand and tempo are saved on the set',
  !!pd && pd.grip === 'neutral grip' && pd.brand === 'Hammer Strength' && pd.tempo === 'longpause', JSON.stringify(pd));
ok('sets without grip, brand or tempo store null like the app',
  !!added && added.exercises[0].sets[0].grip === null && added.exercises[0].sets[0].brand === null && added.exercises[0].sets[0].tempo === null);
ok('log_workout shows grip, brand and tempo', logged.includes('Hammer Strength') && logged.includes('neutral grip') && logged.includes('Long Pause'), logged);

const upEx = await call('update_workout', { id: added.startedAt, exercises: [
  { name: 'Cable Row', sets: [{ reps: 12, weight: 90, grip: 'wide grip', tempo: 'paused' }] }] });
const upSet = fake.current().history.find((w) => w.startedAt === added.startedAt)?.exercises[0]?.sets[0];
ok('update_workout keeps grip and tempo', !!upSet && upSet.grip === 'wide grip' && upSet.tempo === 'paused', upEx);

const rirLog = await call('log_workout', { dateISO: '2026-08-23', exercises: [
  { name: 'Leg Press', sets: [{ reps: 10, weight: 300, rir: 3, rest: 120 }, { reps: 8, weight: 300, rir: 7 }] }] });
const rirW = fake.current().history.find((w) => w.dateISO === '2026-08-23');
ok('log_workout saves RIR and rest',
  rirW?.exercises[0].sets[0].rir === 3 && rirW.exercises[0].sets[0].rest === 120 && rirW.exercises[0].sets[1].rir === 7 &&
  rirLog.includes('RIR 7') && rirLog.includes('rest 2:00'), rirLog);
await call('update_workout', { id: 1000, exercises: [
  { name: 'Lat Pulldown', sets: [{ reps: 12, weight: 100 }, { reps: 10, weight: 110 }] },
  { name: 'Seated Row', sets: [{ reps: 11, weight: 140 }] }] });
const keptSet = fake.current().history.find((w) => w.startedAt === 1000)?.exercises[1]?.sets[0];
ok('update_workout keeps when a set was logged, its rest and RIR',
  keptSet?.reps === '11' && keptSet.at === 1500 && keptSet.rest === 95 && keptSet.rir === 2, JSON.stringify(keptSet));

const upd = await call('update_workout', { id: added.startedAt, comment: 'felt strong', bodyParts: ['Back', 'Biceps'] });
ok('update_workout edits in place', upd.includes('felt strong'), upd);
ok('update kept the same workout id', fake.current().history.filter((w) => w.startedAt === added.startedAt).length === 1);

const bw = await call('log_bodyweight', { weight: 181.5, dateISO: '2026-08-22' });
ok('log_bodyweight records an entry', bw.includes('181.5'), bw);
const bwLog = fake.current().profile.bodyweightLog;
ok('bodyweight is saved in the app shape {date, value}', bwLog?.some((e) => e.date === '2026-08-22' && e.value === '181.5'), JSON.stringify(bwLog));
ok('older {dateISO, weight} entries are repaired and app entries kept, oldest first',
  JSON.stringify(bwLog) === JSON.stringify([{ date: '2026-08-01', value: '183' }, { date: '2026-08-10', value: '182' }, { date: '2026-08-22', value: '181.5' }]),
  JSON.stringify(bwLog));

const del = await call('delete_workout', { id: added.startedAt });
ok('delete_workout removes it', del.includes('Deleted'), del);
ok('deleted workout is gone from history', !fake.current().history.some((w) => w.startedAt === added.startedAt));
ok('delete leaves a tombstone so it will not resync',
  fake.current().deleted.includes(String(added.startedAt)), JSON.stringify(fake.current().deleted));

/* ---------- saved workouts (templates) ---------- */
const saved = await call('save_template', {
  name: 'Push day, Thu', type: 'Hypertrophy', bodyParts: ['Chest', 'Triceps'], comment: 'Rest 90s',
  exercises: [
    { name: 'Incline DB Press', notes: 'Elbows 45, 3s down', sets: [{ weight: 60, reps: 10 }, { weight: 65, reps: 8, extra: 'drop' }] },
    { name: 'Cable Fly', notes: 'Squeeze 1s', superset: 'A', sets: [{ weight: 30, reps: 12, grip: 'D handle' }] },
    { name: 'Tricep Pushdown', superset: 'A', sets: [{ weight: 50, reps: 12, tempo: 'paused' }] }
  ]
});
ok('save_template confirms and points at Load a workout', saved.startsWith('Saved.') && saved.includes('Load a workout'), saved);
ok('save_template echoes notes and the superset', saved.includes('workout notes: Elbows 45, 3s down') && saved.includes('[superset 1]'), saved);
let tpls = fake.current().templates;
const pushT = tpls.find((t) => t.name === 'Push day, Thu');
ok('template is stored next to the app\'s existing ones', tpls.length === 2 && tpls.some((t) => t.id === 'tpl_1'), JSON.stringify(tpls.map((t) => t.id)));
ok('template has id, timestamps and source the app merges on',
  /^tpl_\d+$/.test(pushT?.id) && pushT.editedAt === pushT.createdAt && pushT.source === 'claude', JSON.stringify(pushT));
ok('template sets use the app\'s set shape',
  JSON.stringify(pushT?.exercises[0].sets[1]) === JSON.stringify({ reps: '8', weight: '65', type: 'working', max: false, extra: 'drop', grip: null, brand: null, tempo: null }),
  JSON.stringify(pushT?.exercises[0].sets[1]));
ok('template keeps notes, superset labels, grip, tempo and comment',
  pushT.exercises[0].notes === 'Elbows 45, 3s down' && pushT.exercises[1].superset === 'A' && pushT.exercises[2].superset === 'A' &&
  pushT.exercises[1].sets[0].grip === 'D handle' && pushT.exercises[2].sets[0].tempo === 'paused' && pushT.comment === 'Rest 90s',
  JSON.stringify(pushT));

const FINISHERS = ['rack', 'stack', 'restpause', 'lengthened', 'mechdrop', 'twentyones', 'giant'];
const finSaved = await call('save_template', { name: 'Finishers', exercises: [
  { name: 'Dumbbell Curl', sets: FINISHERS.map((extra) => ({ weight: 30, reps: 12, extra })) }] });
const finT = fake.current().templates.find((t) => t.name === 'Finishers');
ok('every finisher is stored under the key the app uses',
  JSON.stringify(finT?.exercises[0].sets.map((s) => s.extra)) === JSON.stringify(FINISHERS), JSON.stringify(finT));
ok('finishers read back by name', finSaved.includes('strip the rack') && finSaved.includes('21s') && finSaved.includes('mechanical drop'), finSaved);
await call('delete_template', { id: finT.id });

const listedT = await call('list_templates', {});
ok('list_templates shows both, newest first', listedT.indexOf('Push day, Thu') < listedT.indexOf('Push day\n') && listedT.includes(pushT.id), listedT);
const oneT = await call('list_templates', { id: pushT.id });
ok('list_templates with an id shows it in full', oneT.includes('workout notes: Squeeze 1s') && oneT.includes('Comment: Rest 90s'), oneT);

const again = await call('save_template', { name: 'push day, thu', exercises: [{ name: 'Dips', sets: [{ weight: 0, reps: 10 }] }], replace: true });
tpls = fake.current().templates;
ok('replace: true overwrites the same name in place, keeping its id',
  again.startsWith('Replaced.') && tpls.length === 2 && tpls.find((t) => t.id === pushT.id)?.exercises[0].name === 'Dips' &&
  tpls.find((t) => t.id === pushT.id).editedAt > pushT.editedAt, JSON.stringify(tpls));
const dup = await call('save_template', { name: 'Push day', exercises: [{ name: 'Dips', sets: [{ weight: 0, reps: 8 }] }] });
ok('saving a taken name without replace adds a second one and says so', dup.includes('replace: true') && fake.current().templates.length === 3, dup);
const byName = await call('delete_template', { name: 'Push day' });
ok('delete by an ambiguous name asks for the id', byName.includes('pass the id'), byName);

const delT = await call('delete_template', { id: 'tpl_1' });
const afterDel = fake.current();
ok('delete_template removes it and tombstones the id',
  delT.startsWith('Deleted') && !afterDel.templates.some((t) => t.id === 'tpl_1') && afterDel.deletedTemplates.includes('tpl_1') && afterDel.deletedTemplates.includes('tpl_0'),
  JSON.stringify({ t: afterDel.templates.map((t) => t.id), d: afterDel.deletedTemplates }));
ok('deleting again reports nothing to delete', (await call('delete_template', { id: 'tpl_1' })).startsWith('No saved workout'));
ok('template writes keep keys they do not manage', afterDel.futureKey?.kept === true && afterDel.history.length > 0);
const big = await call('save_template', { name: 'Too long', exercises: [{ name: 'Curl', sets: Array.from({ length: 21 }, () => ({ weight: 20, reps: 10 })) }] });
ok('more than 20 sets on an exercise is refused', big.includes('20 or fewer') && !fake.current().templates.some((t) => t.name === 'Too long'), big);

const missing = await call('get_workout', { id: 424242 });
ok('unknown id fails cleanly', missing.includes('No workout found'), missing);

/* ---------- unparsed body fallback ---------- */
// Some runtimes hand the handler no req.body at all; it must read the stream itself.
const rawApp = createServer(async (req, res) => { await handler(req, res); });   // deliberately no body parsing
await new Promise((r) => rawApp.listen(0, '127.0.0.1', r));
const rawBase = `http://127.0.0.1:${rawApp.address().port}`;
const rawReg = await fetch(`${rawBase}/register`, { method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: 'Claude' }) });
const rawRegJson = await rawReg.json();
ok('DCR works when the runtime does not pre-parse the body',
  rawReg.status === 201 && typeof rawRegJson.client_id === 'string', `${rawReg.status} ${JSON.stringify(rawRegJson).slice(0,160)}`);
await new Promise((r) => rawApp.close(r));

/* ---------- vercel rewrite shape ---------- */
// Vercel forwards the real path as __path; make sure that routing works too.
const viaRewrite = await fetch(`${base}/api/index?__path=/.well-known/oauth-protected-resource`);
const viaRewriteBody = await viaRewrite.json();
ok('routes on the __path Vercel rewrites in', viaRewriteBody.resource?.endsWith('/mcp'), JSON.stringify(viaRewriteBody));

const authViaRewrite = await fetch(`${base}/api/index?__path=/authorize&${authQs}`);
ok('authorize still sees its query params through the rewrite',
  authViaRewrite.status === 200 && (await authViaRewrite.text()).includes('Connect Gym Tracker'), `status ${authViaRewrite.status}`);

/* ---------- rest and RIR targets on saved workouts ---------- */
const tgt = await call('save_template', { name: 'Targets test', exercises: [
  { name: 'Squat', sets: [{ reps: 5, weight: 225, restTarget: '2:30', rirTarget: '1-2', rir: 1, rest: 99 },
    { reps: 5, weight: 225, restTarget: 180, rirTarget: 2 }] }] });
const tSets = fake.current().templates.find((t) => t.name === 'Targets test')?.exercises[0]?.sets;
ok('save_template keeps rest and RIR targets, drops actual rir/rest',
  tSets?.[0]?.restTarget === 150 && tSets[0].rirTarget === '1–2' && tSets[1].restTarget === 180 && tSets[1].rirTarget === '2' &&
  tSets[0].rir === undefined && tSets[0].rest === undefined, JSON.stringify(tSets));
ok('save_template shows the targets', tgt.includes('target RIR 1–2') && tgt.includes('target rest 2:30'), tgt);

/* ---------- workout notes vs lifter's notes ---------- */
const ln = await call('log_workout', { dateISO: '2026-08-25', exercises: [
  { name: 'Hack Squat', notes: 'Feet low, 3s down', lifterNotes: 'Knee felt fine, seat 4', sets: [{ reps: 8, weight: 180 }] }] });
const lnW = fake.current().history.find((w) => w.dateISO === '2026-08-25');
ok('log_workout stores workout notes and lifter\'s notes apart',
  lnW?.exercises[0].notes === 'Feet low, 3s down' && lnW.exercises[0].lifterNotes === 'Knee felt fine, seat 4', JSON.stringify(lnW?.exercises[0]));
ok('log_workout shows both notes, labelled',
  ln.includes('workout notes: Feet low, 3s down') && ln.includes("lifter's notes: Knee felt fine, seat 4"), ln);
await call('update_workout', { id: lnW.startedAt, exercises: [{ name: 'Hack Squat', notes: 'Feet low', sets: [{ reps: 9, weight: 180 }] }] });
const lnU = fake.current().history.find((w) => w.startedAt === lnW.startedAt)?.exercises[0];
ok('update_workout that leaves lifterNotes out keeps them', lnU?.lifterNotes === 'Knee felt fine, seat 4' && lnU.notes === 'Feet low', JSON.stringify(lnU));
await call('update_workout', { id: lnW.startedAt, exercises: [{ name: 'Hack Squat', lifterNotes: '', sets: [{ reps: 9, weight: 180 }] }] });
ok('update_workout can clear lifter\'s notes', !fake.current().history.find((w) => w.startedAt === lnW.startedAt)?.exercises[0].lifterNotes);
await call('save_template', { name: 'Lifter notes test', exercises: [{ name: 'Curl', notes: 'Slow', lifterNotes: 'nope', sets: [{ weight: 30, reps: 10 }] }] });
const lnT = fake.current().templates.find((t) => t.name === 'Lifter notes test')?.exercises[0];
ok('saved workouts keep workout notes but leave lifter\'s notes blank', lnT?.notes === 'Slow' && lnT.lifterNotes === undefined, JSON.stringify(lnT));

/* ---------- exercise options ---------- */
const optText = await call('save_template', { name: 'Options test', exercises: [{ name: 'Bench Press', sets: [{ weight: 185, reps: 8, restTarget: 120, rirTarget: '1-2' }, { weight: 185, reps: 6 }],
  options: [{ name: 'Machine Press', notes: 'Seat 4', sets: [{ weight: 140, reps: 10, rir: 1 }] }, { name: 'Dumbbell Press' }, { name: 'bench press' }] }] });
const optE = fake.current().templates.find((t) => t.name === 'Options test')?.exercises[0];
ok('save_template stores options, without repeating the main exercise', optE?.name === 'Bench Press' && optE.options?.map((o) => o.name).join() === 'Machine Press,Dumbbell Press', JSON.stringify(optE));
ok('an option keeps its own sets and notes as a plan', optE?.options[0].notes === 'Seat 4' && optE.options[0].sets[0].weight === '140' && !('rir' in optE.options[0].sets[0]), JSON.stringify(optE?.options[0]));
ok('an option without sets takes the main reps and targets, weight blank',
  optE?.options[1].sets.length === 2 && optE.options[1].sets[0].reps === '8' && optE.options[1].sets[0].weight === '' && optE.options[1].sets[0].restTarget === 120 && optE.options[1].sets[0].rirTarget === '1–2',
  JSON.stringify(optE?.options[1]));
ok('save_template shows the options', optText.includes('or Machine Press') && optText.includes('workout notes: Seat 4'), optText);

/* ---------- long histories ---------- */
const before = fake.current().history;
const oldOnes = Array.from({ length: 250 }, (_, i) => ({ dateISO: '2024-01-01', startedAt: 1704100000000 - i * 86400000, type: 'Strength',
  bodyParts: ['Chest'], exercises: [{ name: 'Bench Press', notes: '', sets: [{ reps: '5', weight: '100', type: 'working', max: false, extra: null }] }] }));
fake.current().history = [...before, ...oldOnes];
await call('log_workout', { type: 'Strength', bodyParts: ['Chest'], exercises: [{ name: 'Bench Press', sets: [{ reps: 5, weight: 100 }] }] });
ok('logging a workout never drops old ones', fake.current().history.length === before.length + 251, String(fake.current().history.length));
fake.current().history = before;

/* ---------- token isolation ---------- */
const bogus = await rpc('tools/list', {}, 'not-a-real-token');
ok('a forged bearer token is rejected', !bogus.result, JSON.stringify(bogus).slice(0, 200));

await new Promise((r) => app.close(r));
await fake.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
