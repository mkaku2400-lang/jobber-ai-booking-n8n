// Builds and deploys two n8n workflows that connect the AI receptionist to Jobber (GraphQL API):
//   1. "Jobber: free visit slots"   POST /webhook/jobber-free-slots  { "date": "2026-12-22" }
//        -> open 2-hour windows that day (8-10, 10-12, 12-2, 2-4, Eastern), minus anything already scheduled
//   2. "Jobber: book visit"          POST /webhook/jobber-book  { name, phone, street, city, state, zip,
//                                                                 problem, urgency, summary, start }
//        -> checks the input (10-digit US phone, a known window), finds the client by phone (exact digits)
//           or creates it, checks the slot is still free, then creates a request with an assessment
//           in that slot and answers with the Jobber link.
// Jobber calls go through an n8n "OAuth2 API" credential named CRED_NAME (made in the n8n UI; the secret
// is typed there by the user, never stored here).
// Usage (n8n running): N8N_LOGIN_FILE=... node scripts/setup_n8n_jobber.mjs   (--file-only: just write JSON)
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const N8N = (process.env.N8N_URL || 'http://localhost:5678').replace(/\/$/, '');
const CRED_NAME = 'Jobber (test account)';
const API = 'https://api.getjobber.com/api/graphql';
const VERSION = '2026-05-12';
const TZ = 'America/New_York';

// ---------- helpers ----------
let x = 0;
const node = (name, type, typeVersion, parameters, extra = {}) => {
  const { y = 300, ...rest } = extra;
  x += 240;
  return { id: randomUUID(), name, type, typeVersion, position: [x, y], parameters, ...rest };
};
const code = (name, jsCode, extra) => node(name, 'n8n-nodes-base.code', 2, { jsCode: jsCode.trim() }, extra);
// GraphQL call: the previous Code node puts { gql: { query, variables } } in $json.
const jobber = (name, extra) => node(name, 'n8n-nodes-base.httpRequest', 4.2, {
  method: 'POST', url: API,
  authentication: 'genericCredentialType', genericAuthType: 'oAuth2Api',
  sendHeaders: true, headerParameters: { parameters: [{ name: 'X-JOBBER-GRAPHQL-VERSION', value: VERSION }] },
  sendBody: true, specifyBody: 'json', jsonBody: '={{ JSON.stringify($json.gql) }}',
  options: {},
}, extra);
const ifTrue = (name, expr, extra) => node(name, 'n8n-nodes-base.if', 2.2, {
  conditions: {
    options: { caseSensitive: true, typeValidation: 'loose', version: 2 },
    conditions: [{ id: randomUUID(), leftValue: `={{ ${expr} }}`, rightValue: '', operator: { type: 'boolean', operation: 'true', singleValue: true } }],
    combinator: 'and',
  },
  options: {},
}, extra);
const respond = (name, codeExpr, extra) => node(name, 'n8n-nodes-base.respondToWebhook', 1.1, {
  respondWith: 'json', responseBody: `={{ JSON.stringify(${codeExpr}) }}`,
  options: { responseCode: `={{ ${codeExpr}.ok === false ? 400 : 200 }}` },
}, extra);
const webhook = (name, p) => ({ ...node(name, 'n8n-nodes-base.webhook', 2, { httpMethod: 'POST', path: p, responseMode: 'responseNode', options: {} }), webhookId: randomUUID() });
const to = (n, i = 0) => [{ node: n.name, type: 'main', index: i }];

// Shared JS: the visit windows and the Eastern offset for a date (handles daylight saving).
const SHARED = `
const TZ = '${TZ}';
const WINDOWS = [['08:00','10:00'],['10:00','12:00'],['12:00','14:00'],['14:00','16:00']];
function offsetFor(date) {           // "-05:00" or "-04:00" for that date in New York
  const d = new Date(date + 'T12:00:00Z');
  const name = new Intl.DateTimeFormat('en-US', { timeZone: TZ, timeZoneName: 'shortOffset' })
    .formatToParts(d).find(p => p.type === 'timeZoneName').value;   // e.g. GMT-5
  const h = Number(name.replace('GMT', '')) || 0;
  return (h < 0 ? '-' : '+') + String(Math.abs(h)).padStart(2, '0') + ':00';
}
const iso = (date, time) => date + 'T' + time + ':00' + offsetFor(date);
const overlaps = (a1, a2, b1, b2) => new Date(a1) < new Date(b2) && new Date(b1) < new Date(a2);
const busyQuery = (date) => ({
  query: 'query Busy($r: DateRange!) { scheduledItems(filter: { includeUnassigned: true, occursWithin: $r }, first: 100) { nodes { __typename ... on Assessment { startAt endAt } ... on Visit { startAt endAt } ... on Task { startAt endAt } ... on Event { startAt endAt } } } }',
  variables: { r: { startAt: iso(date, '00:00'), endAt: iso(date, '23:59') } },
});
`;

// ---------- workflow 1: free slots ----------
x = 0;
const fsHook = webhook('Free slots request (POST /webhook/jobber-free-slots)', 'jobber-free-slots');
const fsBuild = code('Day to check', `${SHARED}
const b = $json.body || $json;
const date = String(b.date || '').trim();
if (!/^\\d{4}-\\d{2}-\\d{2}$/.test(date)) return [{ json: { ok: false, error: 'date must be YYYY-MM-DD' } }];
const day = new Date(date + 'T12:00:00Z').getUTCDay();
if (day === 0 || day === 6) return [{ json: { ok: true, date, free: [], note: 'No visits on weekends' } }];
return [{ json: { ok: true, date, gql: busyQuery(date) } }];`);
const fsNeedApi = ifTrue('Weekday with a valid date?', '$json.ok && !!$json.gql');
const fsCall = jobber('Jobber: what is already scheduled', { y: 220 });
const fsCalc = code('Open windows', `${SHARED}
const date = $('Day to check').first().json.date;
const busy = ($json.data?.scheduledItems?.nodes || []).filter(n => n.startAt && n.endAt);
const now = new Date();
const free = WINDOWS
  .map(([s, e]) => ({ start: iso(date, s), end: iso(date, e), label: s + '-' + e + ' Eastern' }))
  .filter(w => new Date(w.start) > now && !busy.some(b => overlaps(w.start, w.end, b.startAt, b.endAt)));
return [{ json: { ok: true, date, free, busy_count: busy.length, errors: $json.errors || undefined } }];`, { y: 220 });
const fsOk = respond('Answer: open windows', '$json', { y: 220 });
const fsSkip = respond('Answer: no lookup needed', '$json', { y: 400 });
const freeSlots = {
  name: 'Jobber: free visit slots',
  nodes: [fsHook, fsBuild, fsNeedApi, fsCall, fsCalc, fsOk, fsSkip],
  connections: {
    [fsHook.name]: { main: [to(fsBuild)] },
    [fsBuild.name]: { main: [to(fsNeedApi)] },
    [fsNeedApi.name]: { main: [to(fsCall), to(fsSkip)] },
    [fsCall.name]: { main: [to(fsCalc)] },
    [fsCalc.name]: { main: [to(fsOk)] },
  },
  settings: { executionOrder: 'v1', timezone: TZ },
};

// ---------- workflow 2: book ----------
x = 0;
const L = "$('Check the booking').first().json";
const bkHook = webhook('Booking from the receptionist (POST /webhook/jobber-book)', 'jobber-book');
const bkCheck = code('Check the booking', `${SHARED}
const b = $json.body || $json;
const digits = String(b.phone || '').replace(/\\D/g, '').replace(/^1(?=\\d{10}$)/, '');
const name = String(b.name || '').trim().replace(/\\s+/g, ' ');
const start = String(b.start || '').trim();            // e.g. 2026-12-22T10:00
const m = start.match(/^(\\d{4}-\\d{2}-\\d{2})T(\\d{2}:\\d{2})/);
const win = m && WINDOWS.find(([s]) => s === m[2]);
const problems = [];
if (digits.length !== 10) problems.push('phone must have 10 digits (got ' + digits.length + ')');
if (name.split(' ').length < 2) problems.push('need first and last name');
if (!win) problems.push('start must be one of the windows: ' + WINDOWS.map(w => w[0]).join(', '));
if (!b.street || !b.city) problems.push('need street and city');
if (problems.length) return [{ json: { ok: false, error: problems.join('; ') } }];
const [first, ...rest] = name.split(' ');
const date = m[1];
const phone = digits.slice(0, 3) + '-' + digits.slice(3, 6) + '-' + digits.slice(6);
return [{ json: {
  ok: true, first, last: rest.join(' '), phone, digits,
  street: String(b.street).trim(), city: String(b.city).trim(), state: String(b.state || '').trim(), zip: String(b.zip || '').trim(),
  problem: String(b.problem || 'Service visit').trim().slice(0, 120),
  urgency: String(b.urgency || 'normal').trim(),
  summary: String(b.summary || '').trim().slice(0, 2000),
  date, startTime: win[0], endTime: win[1], startIso: iso(date, win[0]), endIso: iso(date, win[1]),
  // Jobber's search index lags a few seconds behind new clients, so a caller who books twice in a row would
  // get a duplicate. Also read the clients created in the last 24 hours (a plain filter, no search index).
  gql: { query: 'query Find($q: String!, $since: ISO8601DateTime!) { found: clients(searchTerm: $q, first: 5) { nodes { id name phones { number } clientProperties(first: 1) { nodes { id } } } } recent: clients(first: 20, filter: { isArchived: false, createdAt: { after: $since } }) { nodes { id name phones { number } clientProperties(first: 1) { nodes { id } } } } }',
    variables: { q: digits, since: new Date(Date.now() - 864e5).toISOString() } },
} }];`);
const bkValid = ifTrue('Booking details OK?', '$json.ok');
const bkFind = jobber('Jobber: find client by phone', { y: 220 });
const bkMatch = code('Same phone number?', `
const want = ${L}.digits;
if ($json.errors) throw new Error('Jobber find failed: ' + JSON.stringify($json.errors).slice(0, 300));
const nodes = [...($json.data?.found?.nodes || []), ...($json.data?.recent?.nodes || [])];
const hit = nodes.find(c => (c.phones || []).some(p => String(p.number).replace(/\\D/g, '').slice(-10) === want));
const c = ${L};
if (hit) return [{ json: { found: true, clientId: hit.id, clientName: hit.name, propertyId: hit.clientProperties?.nodes?.[0]?.id || null } }];
return [{ json: { found: false, gql: {
  query: 'mutation New($i: ClientCreateInput!) { clientCreate(input: $i) { client { id name clientProperties(first: 1) { nodes { id } } } userErrors { message path } } }',
  variables: { i: {
    firstName: c.first, lastName: c.last,
    phones: [{ number: c.phone, description: 'MOBILE', primary: true, smsAllowed: true }],
    properties: [{ address: { street1: c.street, city: c.city, province: c.state, postalCode: c.zip, country: 'United States' } }],
  } },
} } }];`, { y: 220 });
const bkFound = ifTrue('Client already in Jobber?', '$json.found', { y: 220 });
const bkCreate = jobber('Jobber: create client', { y: 380 });
const bkNewIds = code('New client ids', `
const r = $json.data?.clientCreate;
if (!r?.client) throw new Error('clientCreate failed: ' + JSON.stringify(r?.userErrors || $json.errors));
return [{ json: { found: false, clientId: r.client.id, clientName: r.client.name, propertyId: r.client.clientProperties?.nodes?.[0]?.id || null } }];`, { y: 380 });
const bkSlotQ = code('Check the slot again', `${SHARED}
return [{ json: { ...$json, gql: busyQuery(${L}.date) } }];`, { y: 220 });
const bkSlot = jobber('Jobber: what is scheduled that day', { y: 220 });
const bkSlotFree = code('Slot still free?', `${SHARED}
const c = ${L};
const ids = $('Check the slot again').first().json;
const busy = ($json.data?.scheduledItems?.nodes || []).filter(n => n.startAt && n.endAt);
const taken = busy.some(b => overlaps(c.startIso, c.endIso, b.startAt, b.endAt));
const instructions = ['Booked by the AI receptionist after the caller said yes.',
  'Problem: ' + c.problem, 'Urgency: ' + c.urgency, c.summary ? 'Call summary: ' + c.summary : ''].filter(Boolean).join('\\n');
const input = { clientId: ids.clientId, title: c.problem + ' (AI receptionist call)', leadSource: 'AI receptionist',
  assessment: { instructions, schedule: {
    startAt: { date: c.date, time: c.startTime + ':00', timezone: '${TZ}' },
    endAt: { date: c.date, time: c.endTime + ':00', timezone: '${TZ}' } } } };
if (ids.propertyId) input.propertyId = ids.propertyId;
return [{ json: { free: !taken, ...ids, gql: {
  query: 'mutation Book($i: RequestCreateInput!) { requestCreate(input: $i) { request { id jobberWebUri assessment { startAt endAt } } userErrors { message path } } }',
  variables: { i: input } } } }];`, { y: 220 });
const bkIsFree = ifTrue('Free?', '$json.free', { y: 220 });
const bkBook = jobber('Jobber: create request + visit', { y: 140 });
const bkDone = code('Booking result', `
const r = $json.data?.requestCreate;
const ids = $('Slot still free?').first().json;
const c = ${L};
if (!r?.request) return [{ json: { ok: false, error: 'requestCreate failed', details: r?.userErrors || $json.errors } }];
return [{ json: { ok: true, booked: true, client: ids.clientName, new_client: !$('Same phone number?').first().json.found,
  when: c.date + ' ' + c.startTime + '-' + c.endTime + ' Eastern', jobber_link: r.request.jobberWebUri } }];`, { y: 140 });
const bkOk = respond('Answer: booked', '$json', { y: 140 });
const bkTaken = respond('Answer: slot taken', "{ ok: false, booked: false, error: 'That window was just taken. Offer another one.' }", { y: 320 });
const bkBad = respond('Answer: bad details', '$json', { y: 480 });
const book = {
  name: 'Jobber: book visit',
  nodes: [bkHook, bkCheck, bkValid, bkFind, bkMatch, bkFound, bkCreate, bkNewIds, bkSlotQ, bkSlot, bkSlotFree, bkIsFree, bkBook, bkDone, bkOk, bkTaken, bkBad],
  connections: {
    [bkHook.name]: { main: [to(bkCheck)] },
    [bkCheck.name]: { main: [to(bkValid)] },
    [bkValid.name]: { main: [to(bkFind), to(bkBad)] },
    [bkFind.name]: { main: [to(bkMatch)] },
    [bkMatch.name]: { main: [to(bkFound)] },
    [bkFound.name]: { main: [to(bkSlotQ), to(bkCreate)] },
    [bkCreate.name]: { main: [to(bkNewIds)] },
    [bkNewIds.name]: { main: [to(bkSlotQ)] },
    [bkSlotQ.name]: { main: [to(bkSlot)] },
    [bkSlot.name]: { main: [to(bkSlotFree)] },
    [bkSlotFree.name]: { main: [to(bkIsFree)] },
    [bkIsFree.name]: { main: [to(bkBook), to(bkTaken)] },
    [bkBook.name]: { main: [to(bkDone)] },
    [bkDone.name]: { main: [to(bkOk)] },
  },
  settings: { executionOrder: 'v1', timezone: TZ },
};

await mkdir(path.join(ROOT, 'n8n'), { recursive: true });
await writeFile(path.join(ROOT, 'n8n', 'jobber_free_slots.json'), JSON.stringify(freeSlots, null, 2));
await writeFile(path.join(ROOT, 'n8n', 'jobber_book_visit.json'), JSON.stringify(book, null, 2));
console.log('Wrote n8n/jobber_free_slots.json and n8n/jobber_book_visit.json');
if (process.argv.includes('--file-only')) process.exit(0);

// ---------- deploy ----------
let { N8N_EMAIL: email, N8N_PASSWORD: password } = process.env;
if ((!email || !password) && process.env.N8N_LOGIN_FILE) {
  const t = await readFile(process.env.N8N_LOGIN_FILE, 'utf8');
  email ||= (t.match(/^\s*(?:email[=:])\s*(.*)$/im) || [])[1]?.trim();
  password ||= (t.match(/^\s*(?:password[=:])\s*(.*)$/im) || [])[1]?.trim();
}
if (!email || !password) throw new Error('Set N8N_EMAIL and N8N_PASSWORD (or N8N_LOGIN_FILE)');
let cookie = '';
async function rest(method, url, body, apiKey) {
  const headers = { 'Content-Type': 'application/json', ...(apiKey ? { 'X-N8N-API-KEY': apiKey } : cookie ? { Cookie: cookie } : {}) };
  const res = await fetch(N8N + url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const sc = res.headers.get('set-cookie'); if (sc && !apiKey) cookie = sc.split(';')[0];
  const text = await res.text();
  if (!res.ok && res.status !== 404) throw new Error(`${method} ${url} -> ${res.status}: ${text.slice(0, 300)}`);
  const d = text ? JSON.parse(text) : {};
  return d.data !== undefined && Object.keys(d).length === 1 ? d.data : d;
}
await rest('POST', '/rest/login', { emailOrLdapLoginId: email, password });
const creds = await rest('GET', '/rest/credentials');
const cred = (Array.isArray(creds) ? creds : creds.data || []).find((c) => c.name === CRED_NAME);
if (!cred) throw new Error(`No n8n credential named "${CRED_NAME}" yet. Make it in the n8n UI first.`);
for (const wf of [freeSlots, book]) for (const n of wf.nodes) {
  if (n.type === 'n8n-nodes-base.httpRequest') n.credentials = { oAuth2Api: { id: cred.id, name: cred.name } };
}
const key = await rest('POST', '/rest/api-keys', { label: `jobber setup ${Date.now()}`, scopes: await rest('GET', '/rest/api-keys/scopes'), expiresAt: Date.now() + 600e3 });
const apiKey = key.rawApiKey || key.apiKey;
const api = (m, u, b) => rest(m, '/api/v1' + u, b, apiKey);
const existing = (await api('GET', '/workflows?limit=200')).data || [];
for (const wf of [freeSlots, book]) {
  for (const old of existing.filter((w) => w.name === wf.name)) {
    if (old.active) await api('POST', `/workflows/${old.id}/deactivate`);
    for (let i = 0; ; i++) {          // n8n answers 409 while it is still unpublishing the old one
      try { await api('DELETE', `/workflows/${old.id}`); break; } catch (e) {
        if (!String(e.message).includes('409') || i >= 10) throw e;
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  }
  const made = await api('POST', '/workflows', wf);
  await api('POST', `/workflows/${made.id}/activate`);
  console.log(`Deployed and activated: ${wf.name} (${made.id})`);
}
try { await rest('DELETE', `/rest/api-keys/${key.id}`); } catch {}
