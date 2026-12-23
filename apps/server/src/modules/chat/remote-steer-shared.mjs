import { randomUUID } from 'node:crypto';
/** Shared by the standalone remote bridge bundles. See scripts/sync-bridge-steering.mjs. */
export function createRemoteSteerInbox() {
  const turns = new Map();
  const deliveries = new Map();
  return {
    ready() { return [...turns].map(([id, turn]) => ({ id, token: turn.token })); },
    register(id, steer) {
      const turn = { token: randomUUID(), steer, files: [], active: true };
      turns.set(id, turn);
    },
    async close(id) {
      const turn = turns.get(id);
      if (!turn) return;
      turn.active = false;
      turns.delete(id);
      const fs = await import('node:fs/promises');
      await Promise.allSettled(turn.files.map(dir => fs.rm(dir, { recursive: true, force: true })));
    },
    receive(commands, send, warn = () => {}) {
      const now = Date.now();
      for (const [id, entry] of deliveries) if (entry.outcome && now - entry.at > 10 * 60_000) deliveries.delete(id);
      for (const command of Array.isArray(commands) ? commands : []) {
        if (!command?.id || !command.parentId || !command.token || typeof command.text !== 'string') continue;
        if (deliveries.has(command.id)) continue;
        const entry = { at: now, id: command.id, token: command.token, outcome: null, sending: false, sent: false };
        deliveries.set(command.id, entry);
        void (async () => {
          const turn = turns.get(command.parentId);
          if (!turn || turn.token !== command.token) { entry.outcome = 'rejected'; return; }
          let prepared;
          try {
            prepared = await stageRemoteSteer(command, send, turn);
          } catch (error) {
            warn(error);
            entry.outcome = 'rejected';
            return;
          }
          if (!turn.active) { entry.outcome = 'rejected'; return; }
          try {
            entry.outcome = await turn.steer(prepared) ? 'accepted' : 'rejected';
          } catch (error) {
            warn(error);
            entry.outcome = 'unknown';
          }
        })().finally(() => flush(entry)).catch(warn);
      }
      for (const entry of deliveries.values()) void flush(entry);
      async function flush(entry) {
        if (!entry.outcome || entry.sending || entry.sent) return;
        entry.sending = true;
        try {
          const result = await send('chat/steer-reply', { id: entry.id, token: entry.token, outcome: entry.outcome });
          entry.sent = result?.ok === true;
        } catch (error) { warn(error); }
        finally { entry.sending = false; }
      }
    },
  };
}

async function stageRemoteSteer(command, send, turn) {
  const fs = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join, basename } = await import('node:path');
  const files = Array.isArray(command.files) ? command.files : [];
  const prepared = { id: command.id, text: command.text, images: [], imagePaths: [] };
  if (!files.length) return prepared;
  const dir = await fs.mkdtemp(join(tmpdir(), 'daxe-remote-steer-'));
  turn.files.push(dir);
  try {
    for (const [index, file] of files.entries()) {
      if (!turn.active) throw Error('Original turn ended during attachment transfer');
      if (typeof file.name !== 'string' || !file.name || basename(file.name) !== file.name ||
          /[\\/:*?"<>|]/.test(file.name)) throw Error('Invalid remote attachment name');
      const path = join(dir, index + '-' + file.name);
      const handle = await fs.open(path, 'wx', 0o600);
      try {
        let offset = 0, size;
        while (true) {
          if (!turn.active) throw Error('Original turn ended during attachment transfer');
          const part = await send('chat/steer-file', { id: command.id, token: command.token, fileId: file.id, offset });
          if (!part || part.offset !== offset || typeof part.data !== 'string' ||
              !Number.isSafeInteger(part.size) || part.size <= 0 || part.size > 50 * 1024 * 1024 ||
              (size !== undefined && size !== part.size)) throw Error('Invalid remote attachment chunk');
          size = part.size;
          const bytes = Buffer.from(part.data, 'base64');
          if (!bytes.length || bytes.toString('base64') !== part.data || offset + bytes.length > size) throw Error('Invalid remote attachment bytes');
          await handle.writeFile(bytes);
          offset += bytes.length;
          if (part.eof) {
            if (offset !== size) throw Error('Incomplete remote attachment');
            break;
          }
          if (offset >= size) throw Error('Invalid remote attachment end');
        }
      } finally { await handle.close(); }
      if (file.type.startsWith('image/')) {
        prepared.imagePaths.push(path);
        prepared.images.push({ type: 'image', name: file.name, mediaType: file.type, mimeType: file.type,
          data: (await fs.readFile(path)).toString('base64') });
      }
      const closing = '[/Daxe 附件 ' + file.id + ']';
      const pathNote = '\n远端原文件路径（JSON）：' + JSON.stringify(path) + '\n';
      prepared.text = prepared.text.includes(closing)
        ? prepared.text.replace(closing, pathNote + closing) : prepared.text + pathNote;
    }
    if (!turn.active) throw Error('Original turn ended during attachment transfer');
    return prepared;
  } catch (error) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

// Line-delimited JSON-RPC channel for native CLI conversations. Keeping the
// actual channel open is essential: sending another CLI invocation would
// create a different writer or wait for the current request to finish.
export function createLiveRpc(child, { jsonrpc = false, signal, onNotification, onRequest } = {}) {
  let nextId = 0, buffer = '', closed = false;
  const pending = new Map();
  let end;
  const ended = new Promise(resolve => { end = resolve; });
  const send = message => {
    if (closed) throw Error('Native session channel closed');
    child.stdin.write(JSON.stringify({ ...(jsonrpc ? { jsonrpc: '2.0' } : {}), ...message }) + '\n');
  };
  const close = (error = Error('Native session channel closed')) => {
    if (closed) return;
    closed = true;
    for (const row of pending.values()) { clearTimeout(row.timer); row.reject(error); }
    pending.clear();
    end(error);
    signal?.removeEventListener('abort', abort);
  };
  const abort = () => close(signal.reason instanceof Error ? signal.reason : Error('Native session cancelled'));
  child.stdout.setEncoding('utf8').on('data', chunk => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (message.method && message.id !== undefined) {
        Promise.resolve().then(() => onRequest?.(message) ?? {}).then(result => send({ id: message.id, result }),
          () => send({ id: message.id, error: { code: -32603, message: 'Unsupported request' } })).catch(() => {});
      } else if (message.method) {
        try { onNotification?.(message); } catch (error) { close(error); }
      } else if (pending.has(message.id)) {
        const row = pending.get(message.id);
        pending.delete(message.id);
        clearTimeout(row.timer);
        if (message.error) row.reject(Error(message.error.message || 'Native request failed'));
        else row.resolve(message.result);
      }
    }
  });
  child.stderr?.resume();
  child.stdin.on('error', close);
  child.once('error', close);
  child.once('close', () => close());
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  return {
    request(method, params, timeoutMs = 30_000, onId) {
      return new Promise((resolve, reject) => {
        if (closed) { reject(Error('Native session channel closed')); return; }
        const id = ++nextId;
        onId?.(id);
        const timer = timeoutMs === null ? undefined : setTimeout(() => {
          pending.delete(id);
          reject(Error('Native request timed out: ' + method));
        }, timeoutMs);
        timer?.unref?.();
        pending.set(id, { timer, resolve, reject });
        try { send({ id, method, params }); } catch (error) { close(error); }
      });
    },
    notify(method, params = {}) { send({ method, params }); },
    ended,
    close,
  };
}
