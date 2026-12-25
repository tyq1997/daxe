import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openDatabase } from '../../db/client.ts';
import { TeamError } from '../teams/service.ts';
import { executionError } from '../automation-patrol/mobile-execution.ts';
import { CloudChatUploads } from './cloud-uploads.ts';
import type { CloudChatIdentity } from './cloud-service.ts';

test('CloudChatUploads: init -> chunks -> complete -> resolveForTurn -> readForBridge', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-cloud-uploads-test-'));
  try {
    const dbPath = join(dir, 'test.db');
    const handle = openDatabase(dbPath);
    handle.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS chat_cloud_threads (
        id TEXT PRIMARY KEY,
        target_device_id TEXT NOT NULL
      );
      INSERT INTO chat_cloud_threads (id, target_device_id) VALUES ('thr_1', 'dev_pc_1');
    `);
    const uploads = new CloudChatUploads(handle, { root: join(dir, 'uploads') });
    const identity: CloudChatIdentity = {
      userId: 'user_1',
      sessionId: 'sess_1',
      teamIds: ['team_1'],
      originDeviceId: 'phone_1',
    };

    const payload = Buffer.from('hello-daxe-attachment-payload-bytes', 'utf8');
    const sha256 = createHash('sha256').update(payload).digest('hex');

    const init = await uploads.init(identity, 'thr_1', {
      name: 'screenshot.jpg',
      type: 'image/jpeg',
      size: payload.length,
      sha256,
    });
    assert.ok(init.upload.id.startsWith('upl_'));
    assert.equal(init.upload.received, 0);
    assert.equal(init.upload.complete, false);

    const mid = Math.floor(payload.length / 2);
    const c1 = await uploads.appendChunk(identity, init.upload.id, {
      offset: 0,
      data: payload.subarray(0, mid).toString('base64'),
    });
    assert.equal(c1.upload.received, mid);
    assert.equal(c1.upload.complete, false);

    const c2 = await uploads.appendChunk(identity, init.upload.id, {
      offset: mid,
      data: payload.subarray(mid).toString('base64'),
    });
    assert.equal(c2.upload.received, payload.length);
    assert.equal(c2.upload.complete, true);

    const done = await uploads.complete(identity, init.upload.id);
    assert.equal(done.file.id, init.upload.id);
    assert.equal(done.file.name, 'screenshot.jpg');
    assert.equal(done.file.sha256, sha256);

    const resolved = uploads.resolveForTurn(identity, 'thr_1', [init.upload.id]);
    assert.equal(resolved.length, 1);
    assert.equal(resolved[0]?.name, 'screenshot.jpg');

    const bridged = await uploads.readForBridge('dev_pc_1', 'thr_1', init.upload.id);
    assert.equal(Buffer.from(bridged.file.dataBase64, 'base64').toString('utf8'), payload.toString('utf8'));

    const forUser = await uploads.readForUser(identity, init.upload.id);
    assert.equal(forUser.threadId, 'thr_1');
    assert.equal(forUser.bytes.toString('utf8'), payload.toString('utf8'));

    // Another device cannot read the upload
    await assert.rejects(() => uploads.readForBridge('dev_other', 'thr_1', init.upload.id));

    handle.sqlite.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('executionError preserves TeamError message instead of generic fallback', () => {
  const err = new TeamError('NOT_FOUND', '团队不存在或你不是成员', 404);
  assert.equal(executionError(err), '团队不存在或你不是成员');
});
