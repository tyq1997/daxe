import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import type { NativeChatTurn } from '@daex/adapters';
import { withDshSteering } from './dsh-steer.ts';

test('DSH 插话插件仅向原会话投递图片和文字，拒绝空闲或不支持图像的回合', { timeout: 10000 }, async t => {
  let ready!: (steer: Parameters<NonNullable<NativeChatTurn['onSteerReady']>>[1]) => void;
  const whenReady = new Promise<Parameters<NonNullable<NativeChatTurn['onSteerReady']>>[1]>(resolve => { ready = resolve; });
  const messages: unknown[] = [];
  const agent = { status: 'running', session: { id: 'original', requestHeader: () => ({ config: { provider: 'test', model: 'vision' } }) },
    steer: (message: unknown) => messages.push(message) };
  let vision = true;
  let nativeAdmission = true;
  const services = {
    agents: { get: (id: string) => id === 'original' ? agent : undefined },
    llm: { resolveModelInfo: async () => ({ inputModalities: vision ? ['image'] : [] }) },
    attachments: { get admitPromptContent() {
      return nativeAdmission ? async (images: Array<{ data: string; mediaType: string }>) => {
        assert.equal(Buffer.from(images[0]!.data, 'base64').toString(), 'fixture');
        assert.equal(images[0]?.mediaType, 'image/png');
        return [{ type: 'image', attachment: { id: 'stored' } }];
      } : undefined;
    }, saveImages: async (images: Array<{ data: Buffer; mediaType: string }>) => {
      assert.equal(images[0]?.data.toString(), 'fixture');
      assert.equal(images[0]?.mediaType, 'image/png');
      return [{ id: 'stored' }];
    } },
  };
  await withDshSteering({ sessionId: 'original', prompt: 'test', signal: new AbortController().signal,
    onSession() {}, onDelta() {}, onSteerReady: (_, fn) => ready(fn) }, async patch => {
    assert.ok(patch);
    const plugin = JSON.parse(await readFile(patch, 'utf8'))[0].insert[0].name;
    assert.equal(plugin, pathToFileURL(join(dirname(patch), 'steer.mjs')).href);
    const extension = await import(plugin);
    extension.apply({
      get: (key: keyof typeof services) => services[key],
      on: (event: string, callback: (event: { agent: unknown }) => void) => {
        assert.equal(event, 'agent/created');
        callback({ agent: { ...agent, session: { id: 'other' }, steer: () => assert.fail('wrong session') } });
        // On recent DSH, scoped creation may not reach the patch. The registry must still bind it.
      },
      effect: (apply: () => () => void) => t.after(apply()),
    });
    const steer = await whenReady;
    const media = { images: [{ name: 'sample.png', id: '1', mimeType: 'image/png', data: Buffer.from('fixture').toString('base64') }] };
    assert.equal(await steer('文档正文', media), true);
    assert.deepEqual((messages[0] as { content: unknown }).content,
      [{ type: 'text', text: '文档正文' }, { type: 'image', attachment: { id: 'stored' } }]);
    nativeAdmission = false;
    assert.equal(await steer('legacy', media), true);
    vision = false;
    assert.equal(await steer('图片', media), false);
    assert.equal(await steer('纯文字'), true);
    agent.status = 'idle';
    assert.equal(await steer('过期消息'), false);
    assert.equal(messages.length, 3);
  });
});
