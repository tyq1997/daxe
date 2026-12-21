/** 用量仪表盘 API 客户端（同源，带 x-daex-token）。 */
function money(microUsd, currency) {
    const usd = microUsd / 1_000_000;
    const value = currency === 'CNY' ? usd * 7.2 : usd;
    return `${currency === 'CNY' ? '¥' : '$'}${value.toFixed(value < 0.01 ? 4 : 2)}`;
}
export function createUsageApi(options = {}) {
    const base = (options.baseUrl ?? '').replace(/\/$/, '');
    const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    async function request(path, init = {}) {
        const headers = {
            accept: 'application/json',
            ...init.headers,
        };
        const token = options.token?.();
        if (token)
            headers['x-daex-token'] = token;
        if (init.body)
            headers['content-type'] = 'application/json';
        const res = await fetchImpl(`${base}${path}`, { ...init, headers });
        const text = await res.text();
        const payload = text ? JSON.parse(text) : undefined;
        if (!res.ok) {
            const err = payload?.error;
            throw new Error(err?.message ?? `HTTP ${res.status}`);
        }
        return payload;
    }
    return {
        summary: (groupBy = 'day') => request(`/api/usage/summary?groupBy=${groupBy}`),
        top: (by = 'agent', limit = 5) => request(`/api/usage/top?by=${by}&limit=${limit}`),
        budget: () => request('/api/usage/budget'),
        checkBudget: () => request('/api/usage/budget/check'),
        setBudget: (limitMicroUsd, currency = 'USD') => request('/api/usage/budget', {
            method: 'PUT',
            body: JSON.stringify({ limitMicroUsd, currency }),
        }),
        prices: () => request('/api/usage/prices'),
        setPrice: (price) => request('/api/usage/prices', {
            method: 'PUT',
            body: JSON.stringify(price),
        }),
    };
}
/** 仪表盘渲染所需的纯函数：趋势条、Top 消耗、金额格式化。 */
export function trendBars(buckets, maxBars = 14) {
    const items = [...buckets].sort((a, b) => a.key.localeCompare(b.key)).slice(-maxBars);
    const max = Math.max(1, ...items.map((bucket) => bucket.costMicroUsd));
    return items.map((bucket) => ({
        key: bucket.key,
        ratio: bucket.costMicroUsd / max,
        label: `${bucket.key}: ${bucket.runs} runs`,
    }));
}
export function topConsumers(buckets, limit = 5) {
    return [...buckets].sort((a, b) => b.costMicroUsd - a.costMicroUsd).slice(0, limit);
}
export { money };
//# sourceMappingURL=api.js.map