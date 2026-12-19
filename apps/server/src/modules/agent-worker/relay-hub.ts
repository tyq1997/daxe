import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

export const base = '/api/agent-worker/relay';
export const channelOf = (host: string) => createHash('sha256').update(host).digest('hex');
export const exchange = z.object({
  channel: z.string().regex(/^[a-f0-9]{64}$/),
  packet: z.string().min(1).max(2 * 1024 * 1024),
}).strict();
const listen = z.object({ host: z.string().regex(/^[\w-]{43}$/) }).strict();
const answer = listen.extend({ ticket: z.string().uuid(), packet: z.string().max(30 * 1024 * 1024) });
type Job = { ticket: string; packet: string };
type Room = {
  owner: string;
  until: number;
  wake?: (job: Job | null) => void;
  waiting: Map<string, { job: Job; sent: boolean; finish: (packet: string) => void }>;
};

// Single API process, no persistent mailbox. The host alone knows the preimage
// of the channel ID. Only authenticated desktop sessions may open a mailbox.
export function registerRelayHub(app: FastifyInstance, identify: (jwt: string) => string) {
  const rooms = new Map<string, Room>();
  let bytes = 0;
  const expire = () => {
    for (const [key, room] of rooms) {
      if (!room.wake && !room.waiting.size && room.until < Date.now()) rooms.delete(key);
    }
  };
  const sweep = setInterval(expire, 30000).unref();
  app.addHook('preClose', async () => {
    clearInterval(sweep);
    for (const room of rooms.values()) {
      room.wake?.(null);
      for (const job of room.waiting.values()) job.finish('');
    }
    rooms.clear();
  });
  const owner = (auth?: string) => {
    const token = /^Bearer (\S+)$/i.exec(auth ?? '')?.[1];
    return token ? identify(token) : null;
  };
  app.post(base + '/listen', { bodyLimit: 512 }, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const user = owner(req.headers.authorization);
    if (!user) return reply.code(401).send();
    const parsed = listen.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send();
    const channel = channelOf(parsed.data.host);
    let room = rooms.get(channel);
    if (!room) {
      if (rooms.size >= 4096 || [...rooms.values()].filter(r => r.owner === user).length >= 64)
        return reply.code(429).send();
      room = { owner: user, until: 0, waiting: new Map() };
      rooms.set(channel, room);
    }
    if (room.owner !== user) return reply.code(403).send();
    room.until = Date.now() + 22000;
    room.wake?.(null);
    for (const item of room.waiting.values()) {
      if (!item.sent) { item.sent = true; return item.job; }
    }
    const target = room;
    const job = await new Promise<Job | null>(resolve => {
      const closing = () => done(null);
      const timer = setTimeout(closing, 15000);
      const done = (job: Job | null) => {
        clearTimeout(timer);
        reply.raw.off('close', closing);
        if (target.wake === done) delete target.wake;
        resolve(job);
      };
      target.wake = done;
      reply.raw.once('close', closing);
    });
    return job ?? reply.code(204).send();
  });
  app.post(base + '/answer', { bodyLimit: 31 * 1024 * 1024 }, async (req, reply) => {
    const user = owner(req.headers.authorization);
    if (!user) return reply.code(401).send();
    const parsed = answer.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send();
    const room = rooms.get(channelOf(parsed.data.host));
    const entry = room?.waiting.get(parsed.data.ticket);
    if (!room || room.owner !== user || !entry?.sent) return reply.code(404).send();
    entry.finish(parsed.data.packet);
    return reply.code(204).send();
  });
  app.post(base + '/exchange', { bodyLimit: 3 * 1024 * 1024 }, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const parsed = exchange.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send();
    const { channel, packet } = parsed.data;
    const room = rooms.get(channel);
    if (!room || room.until < Date.now()) return reply.code(503).send({ error: 'desktop_offline' });
    if (room.waiting.size >= 12 || bytes + packet.length > 32 * 1024 * 1024) return reply.code(429).send();
    const job = { ticket: randomUUID(), packet };
    const result = await new Promise<string>(resolve => {
      const closing = () => finish('');
      const timer = setTimeout(closing, 28000);
      const finish = (response: string) => {
        clearTimeout(timer);
        reply.raw.off('close', closing);
        if (room.waiting.delete(job.ticket)) bytes -= packet.length;
        resolve(response);
      };
      bytes += packet.length;
      room.waiting.set(job.ticket, { job, sent: Boolean(room.wake), finish });
      reply.raw.once('close', closing);
      room.wake?.(job);
    });
    if (!result) return reply.code(504).send();
    return reply.type('text/plain').send(result);
  });
}
