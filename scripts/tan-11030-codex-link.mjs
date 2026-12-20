import { randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { createServer } from 'node:http';

const digest = value => createHash('sha256').update(value).digest('hex');

// The workstation initiates both SSH forwards. This listener exists only during the Codex lane.
export async function linkedCodexRun({ port, secret, grant, timeoutMs = 240_000, onListening }) {
  if (!Number.isInteger(port) || port < 0 || port > 65535 || !/^[0-9a-f]{64}$/.test(secret)) {
    throw new Error('Invalid loopback Codex acceptance settings');
  }
  const request = { ...grant, schema: 'tan11030-codex-request/v1', challenge: randomBytes(32).toString('hex') };
  const expectedAuth = Buffer.from('Bearer ' + secret);
  let issuedAt, accepted = false, resolveReceipt, rejectReceipt;
  const pending = new Promise((resolve, reject) => { resolveReceipt = resolve; rejectReceipt = reject; });
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const auth = Buffer.from(req.headers.authorization ?? '');
    const finish = status => { res.writeHead(status); res.end(); };
    if (auth.length !== expectedAuth.length || !timingSafeEqual(auth, expectedAuth)) return finish(401);
    if (req.method === 'GET' && req.url === '/grant') {
      if (issuedAt) return finish(409);
      issuedAt = new Date().toISOString();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(request));
      return;
    }
    if (req.method !== 'POST' || req.url !== '/receipt') return finish(404);
    if (!issuedAt || accepted) return finish(409);
    try {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 16384) return finish(413);
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const data = body;
      if (Buffer.byteLength(JSON.stringify(data) ?? '') > 16384) return finish(413);
      if (data?.schema !== 'tan11030-codex-receipt/v1' || !['challenge', 'parentRunId', 'candidate', 'origin']
        .every(key => data[key] === request[key]) || data.configSha256 !== digest(request.configToml)) return finish(422);
      const { login, version, run } = data;
      // Accept only the bounded diagnostics produced by the paired client. Raw prompts, grants
      // and credential-bearing keys may never enter the persisted evidence.
      const keys = (object, allowed) => object && typeof object === 'object'
        && Object.keys(object).every(key => allowed.includes(key));
      if (!keys(data, ['schema','parentRunId','challenge','candidate','origin','configSha256','login','version','run'])
        || !keys(login, ['probe','startedAt','capturedAt'])
        || !keys(login.probe, ['label','status','loggedIn','cli','cliCommand','cliArgs','command','subcommand','timedOut',
          'spawnError','exitCode','stdout','stderr','capturedAt','codexHomeDigest'])
        || !keys(version, ['version','exitCode','stdout','stderr'])
        || (run !== null && !keys(run, ['exitCode','timedOut','sessionId','startedAt','capturedAt']))
        || [secret, request.token].some(value => JSON.stringify(data).includes(value))) return finish(422);
      if (accepted) return finish(409);
      accepted = true;
      const binding = { parentRunId: grant.parentRunId, candidate: grant.candidate, origin: grant.origin,
        challengeSha256: digest(request.challenge), configSha256: digest(grant.configToml),
        issuedAt, receivedAt: new Date().toISOString() };
      res.once('finish', () => resolveReceipt({ binding, receipt: data }));
      finish(204);
    } catch { if (!res.headersSent) finish(400); }
  });
  const timer = setTimeout(() => rejectReceipt(new Error('Timed out waiting for the local Codex receipt')), timeoutMs);
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
    onListening?.(server.address().port);
    return await pending;
  } finally {
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
  }
}
