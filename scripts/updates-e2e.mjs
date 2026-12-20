const base = 'http://127.0.0.1:5299';
const json = { 'content-type': 'application/json' };

async function req(path, options = {}) {
  const response = await fetch(base + path, options);
  const text = await response.text();
  if (!response.ok) throw new Error(`${options.method ?? 'GET'} ${path} -> ${response.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

const email = `updates-e2e-${Date.now()}@daxe.local`;
const password = 'UpdatesE2E!2026';
const registered = await req('/api/auth/register', {
  method: 'POST',
  headers: json,
  body: JSON.stringify({ email, name: 'Updates E2E', password }),
});
const token = registered.tokens.accessToken;
const auth = { ...json, authorization: `Bearer ${token}`, 'x-daex-token': 'test' };

const team = await req('/api/teams', {
  method: 'POST',
  headers: auth,
  body: JSON.stringify({ name: 'Updates E2E Team', key: `UE${Date.now().toString().slice(-5)}` }),
});
const project = await req('/api/projects', {
  method: 'POST',
  headers: { ...auth, 'x-daex-team': team.id },
  body: JSON.stringify({ name: 'Updates E2E Project', slug: `updates-e2e-${Date.now()}` }),
});
const created = await req(`/api/projects/${project.id}/updates`, {
  method: 'POST',
  headers: { ...auth, 'x-daex-team': team.id },
  body: JSON.stringify({ body: '端到端动态写入成功', health: 'on_track' }),
});
const listed = await req(`/api/projects/${project.id}/updates`, { headers: { ...auth, 'x-daex-team': team.id } });

console.log(JSON.stringify({
  project: project.id,
  created: { id: created.id, body: created.body, health: created.health },
  listed: listed.items.map((item) => ({ id: item.id, body: item.body, health: item.health })),
}, null, 2));
