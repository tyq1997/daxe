import assert from 'node:assert/strict';
import test from 'node:test';
import { appendErrorLog, ERROR_LOG_KEY, ERROR_LOG_LIMIT, installErrorLogging, readErrorLog, } from "./error-log.js";
function memoryStorage() {
    const map = new Map();
    return {
        getItem: (key) => map.get(key) ?? null,
        setItem: (key, value) => void map.set(key, value),
    };
}
test('appendErrorLog：写入并限制条数，坏数据回退空数组', () => {
    const storage = memoryStorage();
    storage.setItem(ERROR_LOG_KEY, '{bad');
    assert.deepEqual(readErrorLog(storage), []);
    for (let index = 0; index < ERROR_LOG_LIMIT + 5; index += 1) {
        appendErrorLog(storage, {
            kind: 'error',
            message: `boom-${index}`,
            at: new Date().toISOString(),
        });
    }
    const entries = readErrorLog(storage);
    assert.equal(entries.length, ERROR_LOG_LIMIT);
    assert.equal(entries.at(-1)?.message, `boom-${ERROR_LOG_LIMIT + 4}`);
});
test('installErrorLogging：window.onerror 与 unhandledrejection 都落本地日志', () => {
    const storage = memoryStorage();
    const handlers = new Map();
    const target = {
        addEventListener: (type, handler) => void handlers.set(type, handler),
        removeEventListener: (type) => void handlers.delete(type),
    };
    const uninstall = installErrorLogging(target, storage);
    handlers.get('error')?.({
        message: 'ReferenceError: x is not defined',
        error: new Error('x is not defined'),
        filename: 'app.js',
    });
    handlers.get('unhandledrejection')?.({
        reason: new Error('network down'),
    });
    const entries = readErrorLog(storage);
    assert.equal(entries.length, 2);
    assert.equal(entries[0]?.kind, 'error');
    assert.equal(entries[0]?.url, 'app.js');
    assert.equal(entries[1]?.kind, 'unhandledrejection');
    assert.match(entries[1]?.message ?? '', /network down/);
    uninstall();
    assert.equal(handlers.size, 0);
});
//# sourceMappingURL=error-log.test.js.map