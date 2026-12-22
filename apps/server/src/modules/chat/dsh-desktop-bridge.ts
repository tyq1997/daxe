import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { NativeChatSummary, NativeChatTurn } from '@daex/adapters';

const Descriptor = z.object({
  version: z.literal(1),
  imagePrompts: z.boolean().optional(),
  steerPrompts: z.boolean().optional(),
  port: z.number().int().min(1024).max(65535),
  token: z.string().regex(/^[0-9a-f]{64}$/),
});
const State = z.object({ sessionId: z.string(), running: z.boolean(), queued: z.boolean() });
const Accepted = z.object({ sessionId: z.string(), accepted: z.literal(true) });

export class DshDesktopBridge {
  private readonly home: string;

  constructor(home: string) {
    this.home = home;
  }

  private async request(descriptor: z.infer<typeof Descriptor>, endpoint: 'state' | 'prompt' | 'steer',
    session: NativeChatSummary, body: object, signal: AbortSignal) {
    return fetch('http://127.0.0.1:' + descriptor.port + '/' + endpoint, {
      method: 'POST', redirect: 'error', signal, headers: {
        'content-type': 'application/json', authorization: 'Bearer ' + descriptor.token,
      },
      body: JSON.stringify({ ...body, sessionId: session.id, cwd: session.cwd }),
    });
  }

  async find(session: NativeChatSummary) {
    try {
      const descriptor = Descriptor.parse(JSON.parse(await readFile(join(this.home, 'daxe-desktop-bridge.json'), 'utf8')));
      const response = await this.request(descriptor, 'state', session, {}, AbortSignal.timeout(1000));
      if (!response.ok) return null;
      const state = State.parse(await response.json());
      if (state.sessionId !== session.id) return null;
      return { descriptor, state };
    } catch {
      return null;
    }
  }

  async steer(session: NativeChatSummary, text: string, media?: Pick<NativeChatTurn, 'images'>): Promise<boolean> {
    const bridge = await this.find(session);
    if (!bridge?.state.running || !bridge.descriptor.steerPrompts) return false;
    const images = media?.images?.map(({ name, mimeType, data }) => ({ name, mediaType: mimeType, data }));
    const response = await this.request(bridge.descriptor, 'steer', session,
      { text, images, requestId: randomUUID() }, AbortSignal.timeout(30_000));
    if (response.status === 404 || response.status === 409 || response.status === 400) return false;
    const receipt = Accepted.parse(await response.json());
    if (!response.ok || receipt.sessionId !== session.id) throw new Error('Missing DSH steer receipt');
    return true;
  }

  async send(descriptor: z.infer<typeof Descriptor>, session: NativeChatSummary, turn: NativeChatTurn) {
    if (turn.images?.length && !descriptor.imagePrompts) {
      throw new Error('请重启 DSH 桌面端以加载新版附件桥接，再发送图片。');
    }
    const images = turn.images?.map(({ name, mimeType, data }) => ({ name, mediaType: mimeType, data }));
    try {
      const response = await this.request(descriptor, 'prompt', session, { text: turn.prompt, images, requestId: randomUUID() },
        AbortSignal.any([turn.signal, AbortSignal.timeout(15_000)]));
      if (response.status === 404) throw new Error('session-not-open');
      if (images?.length && response.status === 409) throw new Error('image-rejected');
      const receipt = Accepted.parse(await response.json());
      if (!response.ok || receipt.sessionId !== session.id) throw new Error('invalid-receipt');
    } catch (error) {
      if (error instanceof Error && error.message === 'session-not-open') {
        throw new Error('DSH 桌面端已释放这一会话。请刷新后重试。');
      }
      if (error instanceof Error && error.message === 'image-rejected') {
        throw new Error('DSH 未接收图片。请在原会话确认当前模型支持图片输入后重试。');
      }
      throw new Error('未收到 DSH 的消息回执。请先查看原会话，再决定是否重发。');
    }
  }
}
