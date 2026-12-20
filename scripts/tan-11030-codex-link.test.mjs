import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { linkedCodexRun } from './tan-11030-codex-link.mjs';
import { linkedCodexVerdict } from './tan-11030-eval.mjs';

const sha = text => createHash('sha256').update(text).digest('hex');
const grant = { candidate: 'b'.repeat(40), parentRunId: 'tan11030-p-0123456789', origin: 'http://127.0.0.1:5123',
  token: 'test-only-mcp', configToml: '[mcp_servers.daxe]\n' };
const time = index => new Date(1_800_000_000_000 + index * 1000).toISOString();
function localReceipt(request) {
  const { parentRunId, candidate, challenge, origin, configToml } = request;
  return { schema: 'tan11030-codex-receipt/v1', parentRunId, candidate, challenge, origin, configSha256: sha(configToml),
    version: {version:'0.174.0', stdout: 'codex-cli 0.174.0', stderr: '', exitCode: 0},
    login: { startedAt: time(2), capturedAt: time(3), probe: { label: 'authorized-local-chatgpt', status: 'pass',
      command: ['codex.exe','login','status'], cliCommand: 'codex.exe', loggedIn: true, timedOut: false, exitCode: 0,
      stdout: '', stderr: 'Logged in using ChatGPT', capturedAt: time(3), codexHomeDigest: sha('test-home') } },
    run: { startedAt: time(4), capturedAt: time(5), exitCode: 0, timedOut: false, sessionId:'df47e799-b7ac-4f2f-8643-dd78bfe7f31f' } };
}
test('one authenticated workstation may consume and answer a loopback grant exactly once', async () => {
  let ready;
  const listening = new Promise(resolve => { ready = resolve; });
  const secret = 'f'.repeat(64);
  const pending = linkedCodexRun({ port: 0, secret, grant, onListening: ready });
  const base = 'http://127.0.0.1:' + await listening;
  const headers = { authorization: 'Bearer ' + secret };
  assert.equal((await fetch(base + '/grant')).status, 401);
  const request = await (await fetch(base + '/grant', {headers})).json();
  assert.equal(request.token, grant.token);
  assert.equal((await fetch(base + '/grant', {headers})).status, 409);
  const receipt = localReceipt(request);
  const submit = body => fetch(base + '/receipt', { method:'POST', headers, body:JSON.stringify(body) });
  assert.equal((await submit({...receipt, challenge:'1'.repeat(64)})).status, 422);
  assert.equal((await submit({...receipt, token:grant.token})).status, 422);
  assert.equal((await submit(receipt)).status, 204);
  const proof = await pending;
  assert.equal(proof.binding.challengeSha256, sha(request.challenge));
  assert.ok(!JSON.stringify(proof).includes(grant.token));
});

test('linked acceptance requires current challenge, commit, generated config, scoped audits and unique comment', () => {
  const challenge = 'a'.repeat(64);
  const receipt = localReceipt({...grant,challenge});
  const marker = 'T11030CX-0123456789';
  const audit = (tool, teamId, id, outcome) => ({ id:'row', credentialId:'cx', tool, teamId, detail:{id},
    outcome, errorCode:outcome === 'denied' ? 'FORBIDDEN' : '', createdAt:time(5) });
  const source = { runStartedAt:time(0), completedAt:time(7), runId:grant.parentRunId, reviewedHead:grant.candidate,
    environment:{origin:grant.origin}, configGenerator:{codex:{format:'codex-toml',endpoint:grant.origin+'/api/mcp',
      tokenInGeneratedConfig:false,configSha256:sha(grant.configToml),credentialId:'cx'}},
    codexLink:{parentRunId:grant.parentRunId,candidate:grant.candidate,origin:grant.origin,configSha256:sha(grant.configToml),
      issuedAt:time(1),receivedAt:time(6),challengeSha256:sha(challenge)},
    raw:{ ids:{ teamA:'A',teamB:'B',codexIssue:'own',otherIssue:'foreign',codexCredentialId:'cx',codexMarker:marker },
      codex:{receipt, comments:[{issueId:'own',body:marker,createdAt:time(5)}],
        audits:[audit('get_issue','A','own','allowed'),audit('add_comment','A','own','allowed'),audit('get_issue','B','foreign','denied')]} } };
  assert.ok(Object.values(linkedCodexVerdict(source)).every(check => check.status === 'pass'));
  for (const [key,change] of [
    ['processCompleted', e => { e.raw.codex.receipt.challenge='c'.repeat(64); }],
    ['configGenerated', e => { e.reviewedHead='a'.repeat(40); }],
    ['configGenerated', e => { e.configGenerator.codex.configSha256=sha('foreign'); }],
    ['loginStatus', e => { e.raw.codex.receipt.login.probe.stderr='Logged in using an API key'; }],
    ['processCompleted', e => { e.raw.codex.receipt.run.sessionId=null; }],
    ['ownTeamRead', e => { e.raw.codex.audits[0].createdAt=time(0); }],
    ['ownTeamWrite', e => { e.raw.codex.audits[1].credentialId='other'; }],
    ['ownTeamWrite', e => { e.raw.codex.comments.push({...e.raw.codex.comments[0]}); }],
    ['otherTeamDenied', e => { e.raw.codex.audits[2].outcome='allowed'; }],
  ]) {
    const copy=structuredClone(source);
    change(copy);
    assert.notEqual(linkedCodexVerdict(copy)[key].status, 'pass', key);
  }
});
