// Prints the error of the latest failed n8n executions (local debugging).
import { readFile } from 'node:fs/promises';
const N8N = (process.env.N8N_URL || 'http://localhost:5678').replace(/\/$/, '');
const t = await readFile(process.env.N8N_LOGIN_FILE, 'utf8');
const email = (t.match(/^\s*email[=:]\s*(.*)$/im) || [])[1]?.trim();
const password = (t.match(/^\s*password[=:]\s*(.*)$/im) || [])[1]?.trim();
let cookie = '';
const res = await fetch(N8N + '/rest/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ emailOrLdapLoginId: email, password }) });
cookie = res.headers.get('set-cookie').split(';')[0];
const get = async (u) => (await (await fetch(N8N + u, { headers: { Cookie: cookie } })).json()).data;
const list = await get('/rest/executions?limit=' + (process.argv[2] || 3));
for (const e of (list.results || list)) {
  const full = await get('/rest/executions/' + e.id);
  let data = full.data;
  try {
    const arr = JSON.parse(data);
    const resolve = (v, seen = new Set()) => {
      if (typeof v === 'string' && /^\d+$/.test(v) && arr[+v] !== undefined && !seen.has(v)) { seen.add(v); return resolve(arr[+v], seen); }
      if (Array.isArray(v)) return v.map((x) => resolve(x, seen));
      if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resolve(x, new Set(seen))]));
      return v;
    };
    data = resolve(arr[0]);
  } catch {}
  const err = data?.resultData?.error;
  console.log(e.id, e.workflowName || e.workflowId, e.status, err ? `${data.resultData.lastNodeExecuted}: ${err.message} ${err.description || ''}`.slice(0, 600) : '');
}
