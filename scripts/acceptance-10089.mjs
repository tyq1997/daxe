/** TAN-10089 可自动化的部分：API/持久化全流程（GUI 需在真实桌面执行）。 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../apps/server/src/app.ts';
import { closeDatabase, openDatabase } from '../apps/server/src/db/client.ts';
import { migrateDatabase } from '../apps/server/src/db/migrate.ts';

const dir = mkdtempSync(join(tmpdir(), 'daex-acc-'));
const dbPath = join(dir, 'daex.db');
const secret = 'acc-secret-0123456789-abcdefghij';
const env = { AUTH_TOKEN: 'acc-token', LOG_LEVEL: 'silent', DAEX_DB_PATH: dbPath, DAEX_AUTH_SECRET: secret };

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
};
const j = (res) => {
  const text = res.body ?? '';
  try { return JSON.parse(text); } catch { return { raw: String(text).slice(0, 200) }; }
};

let app = buildApp({ env });
// 1) 注册
const reg = await app.inject({
  method: 'POST', url: '/api/auth/register',
  headers: { 'content-type': 'application/json' },
  payload: { email: 'acc@example.com', name: '验收用户', password: 'Passw0rd!' },
});
const regBody = await j(reg);
check('注册 201', reg.statusCode === 201, regBody.user?.email);
const access = regBody.tokens?.accessToken;
const auth = { authorization: `Bearer ${access}`, 'x-daex-token': 'acc-token', 'content-type': 'application/json' };

// 2) 登录（新会话）
const login = await app.inject({
  method: 'POST', url: '/api/auth/login',
  headers: { 'content-type': 'application/json' },
  payload: { email: 'acc@example.com', password: 'Passw0rd!' },
});
check('登录 200', login.statusCode === 200);

// 3) 引导 seed（API 等价）
const seed = await app.inject({ method: 'POST', url: '/api/demo/seed', headers: { 'x-daex-token': 'acc-token' }, payload: {} });
check('引导 demo seed 200', seed.statusCode === 200, `status=${seed.statusCode}`);

// 4) 建团队 → 事项 CRUD → 评论
const team = await app.inject({
  method: 'POST', url: '/api/teams', headers: auth,
  payload: { name: '验收团队', key: 'ACC' },
});
const teamBody = await j(team);
check('建团队 201/200', [200, 201].includes(team.statusCode), teamBody.id ?? JSON.stringify(teamBody).slice(0, 200));
let teamId = teamBody.id;
if (!teamId) {
  const list = await app.inject({ method: 'GET', url: '/api/teams', headers: auth });
  const listBody = await j(list);
  teamId = listBody.items?.[0]?.id;
}
const teamHeaders = { ...auth, 'x-daex-team': teamId };
const issue = await app.inject({
  method: 'POST', url: '/api/issues', headers: teamHeaders,
  payload: { teamId, title: '验收事项：新建', priority: 'high' },
});
const issueBody = await j(issue);
check('新建事项 201', issue.statusCode === 201, issueBody.identifier ?? issueBody.error?.message);
const issueId = issueBody.id;
const updated = await app.inject({
  method: 'PATCH', url: `/api/issues/${issueId}`, headers: teamHeaders,
  payload: { version: issueBody.version, title: '验收事项：已编辑' },
});
check('编辑事项 200', updated.statusCode === 200);
const comment = await app.inject({
  method: 'POST', url: `/api/issues/${issueId}/comments`, headers: teamHeaders,
  payload: { body: '验收评论' },
});
check('评论 201', [200, 201].includes(comment.statusCode), `status=${comment.statusCode}`);
const board = await app.inject({ method: 'GET', url: `/api/issues?teamId=${teamId}&limit=20`, headers: teamHeaders });
const boardBody = await j(board);
check('看板列表 200 且含事项', board.statusCode === 200 && (boardBody.items ?? []).some((i) => i.id === issueId));

// 5) Agent 消息（chat orchestrate）
const orch = await app.inject({
  method: 'POST', url: '/api/chat/orchestrate', headers: teamHeaders,
  payload: { utterance: '列出我的待办', teamId },
});
check('Agent 编排接口 200', orch.statusCode === 200, `status=${orch.statusCode} ${JSON.stringify(await j(orch)).slice(0, 120)}`);

await app.close();

// 6) 重启：新进程/新连接打开同一 DB，登录态与事项仍在
const handle = openDatabase(dbPath);
migrateDatabase(handle);
const row = handle.sqlite.prepare('SELECT title FROM issues WHERE id = ?').get(issueId);
check('重启后事项仍在', row?.title === '验收事项：已编辑', String(row?.title ?? ''));
closeDatabase(handle);
app = buildApp({ env });
const relogin = await app.inject({
  method: 'POST', url: '/api/auth/login',
  headers: { 'content-type': 'application/json' },
  payload: { email: 'acc@example.com', password: 'Passw0rd!' },
});
check('重启后登录 200', relogin.statusCode === 200);
await app.close();

try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {
  /* Windows 句柄未释放时忽略 */
}
const failed = results.filter((r) => !r.ok);
console.log(`\nSUMMARY ${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length === 0 ? 0 : 1);