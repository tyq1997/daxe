const OUTBOX_KEY = 'daex.sync.outbox.v1';
const CURSOR_KEY = 'daex.sync.cursor.v1';
export class SyncEngine {
    api;
    storage;
    clientId;
    deviceId;
    now;
    maxAttempts;
    baseBackoffMs;
    onStatus;
    outbox;
    cursor;
    status = 'idle';
    constructor(options) {
        this.api = options.api;
        this.storage = options.storage ?? null;
        this.clientId = options.clientId;
        this.deviceId = options.deviceId;
        this.now = options.now ?? (() => Date.now());
        this.maxAttempts = options.maxAttempts ?? 5;
        this.baseBackoffMs = options.baseBackoffMs ?? 500;
        this.onStatus = options.onStatus;
        this.outbox = this.load();
        this.cursor = this.loadCursor();
    }
    load() {
        try {
            const raw = this.storage?.getItem(OUTBOX_KEY);
            if (!raw)
                return [];
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) ? parsed.filter((item) => item?.mutation?.id) : [];
        }
        catch {
            return [];
        }
    }
    loadCursor() {
        try {
            const raw = this.storage?.getItem(CURSOR_KEY);
            const value = raw ? Number.parseInt(raw, 10) : 0;
            return Number.isFinite(value) && value > 0 ? value : 0;
        }
        catch {
            return 0;
        }
    }
    persist() {
        try {
            this.storage?.setItem(OUTBOX_KEY, JSON.stringify(this.outbox));
            this.storage?.setItem(CURSOR_KEY, String(this.cursor));
        }
        catch {
            /* 配额满：内存队列仍可用，下次再试 */
        }
    }
    setStatus(status) {
        this.status = status;
        this.onStatus?.(status, this.outbox.length);
    }
    pending() {
        return this.outbox.length;
    }
    currentStatus() {
        return this.status;
    }
    getCursor() {
        return this.cursor;
    }
    /** 离线/在线写操作统一入口：先入队（持久化），再尝试 flush。 */
    enqueue(mutation) {
        if (!this.outbox.some((item) => item.mutation.id === mutation.id)) {
            this.outbox.push({ mutation, attempts: 0, nextAt: 0 });
            this.persist();
            this.setStatus('idle');
        }
    }
    /** 拉取服务端增量；返回变更并推进 cursor。 */
    async pull() {
        const collected = [];
        try {
            let hasMore = true;
            while (hasMore) {
                const page = await this.api.pull(this.cursor);
                collected.push(...page.changes);
                this.cursor = page.nextCursor;
                hasMore = page.hasMore;
                this.persist();
            }
            return collected;
        }
        catch {
            this.setStatus('offline');
            return collected;
        }
    }
    /** 推送 outbox；失败的项保留并退避，返回成功应用的数量。 */
    async flush() {
        if (this.outbox.length === 0) {
            this.setStatus('idle');
            return { pushed: 0, failed: 0 };
        }
        this.setStatus('syncing');
        const ready = this.outbox.filter((item) => item.nextAt <= this.now());
        if (ready.length === 0) {
            this.setStatus('idle');
            return { pushed: 0, failed: 0 };
        }
        let pushed = 0;
        try {
            const result = await this.api.push({
                clientId: this.clientId,
                deviceId: this.deviceId,
                mutations: ready.map((item) => item.mutation),
            });
            // 逐条判定：HTTP 200 也可能有 ok:false（issue 不存在/字段非法），必须保留重试。
            const resultById = new Map((result.results ?? []).map((item) => [item.mutationId, item]));
            const okIds = new Set();
            const failedItems = [];
            for (const item of ready) {
                const itemResult = resultById.get(item.mutation.id);
                // 旧服务端无 results：按整体成功处理，保持兼容。
                if (!itemResult || itemResult.ok)
                    okIds.add(item.mutation.id);
                else
                    failedItems.push(item);
            }
            pushed = okIds.size;
            this.outbox = this.outbox.filter((item) => !okIds.has(item.mutation.id));
            for (const item of failedItems) {
                item.attempts += 1;
                item.nextAt = this.now() + this.baseBackoffMs * 2 ** Math.min(item.attempts - 1, 5);
            }
            this.persist();
            if (failedItems.length > 0) {
                this.setStatus('error');
                return { pushed, failed: failedItems.length };
            }
            this.setStatus(this.outbox.length === 0 ? 'idle' : 'offline');
            return { pushed, failed: 0 };
        }
        catch {
            const failed = ready.length;
            for (const item of ready) {
                item.attempts += 1;
                item.nextAt = this.now() + this.baseBackoffMs * 2 ** Math.min(item.attempts - 1, 5);
            }
            // 超过 maxAttempts 的项保留（不静默丢弃），状态置 error 供 UI 提示。
            this.persist();
            this.setStatus('error');
            return { pushed, failed };
        }
    }
    /** 一次性同步：flush 后 pull。 */
    async syncNow() {
        const { pushed } = await this.flush();
        const changes = await this.pull();
        return { pushed, changes: changes.length };
    }
}
//# sourceMappingURL=engine.js.map