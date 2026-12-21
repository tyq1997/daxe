import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { useMemo, useRef, useState } from 'react';
import { citationLocation, citationSnippet, indexProgress, isRetryable, sourceName, STATUS_LABEL, validateUpload, } from "./logic.js";
import { SCOPES, permissionHint } from "./scope.js";
/** 集合列表 + 新建 + 删除 + 范围筛选（个人/团队/项目）。 */
export function CollectionList(props) {
    const { collections, activeId, permissions = {}, scopeOf, onSelect, onCreate, onDelete } = props;
    const [name, setName] = useState('');
    const [error, setError] = useState('');
    const hint = permissionHint('team', permissions);
    return (_jsxs("section", { className: "kb-collections", "data-testid": "kb-collections", children: [_jsxs("header", { className: "kb-collections-head", children: [_jsx("h2", { children: "\u77E5\u8BC6\u5E93" }), _jsxs("span", { className: "muted", children: [collections.length, " \u4E2A\u96C6\u5408"] })] }), _jsxs("form", { className: "kb-create", onSubmit: (event) => {
                    event.preventDefault();
                    const value = name.trim();
                    if (!value)
                        return;
                    setError('');
                    void Promise.resolve(onCreate(value)).then(() => setName(''), (e) => setError(e instanceof Error ? e.message : '创建失败'));
                }, children: [_jsx("input", { "aria-label": "\u65B0\u96C6\u5408\u540D\u79F0", value: name, onChange: (event) => setName(event.target.value), placeholder: "\u65B0\u5EFA\u96C6\u5408\u2026" }), _jsx("button", { type: "submit", disabled: !name.trim(), children: "\u65B0\u5EFA" })] }), error && (_jsx("p", { className: "kb-error", role: "alert", children: error })), hint && _jsx("p", { className: "kb-hint", children: hint }), _jsxs("ul", { className: "kb-collection-list", children: [collections.map((collection) => {
                        const { scope } = scopeOf(collection);
                        return (_jsxs("li", { className: collection.id === activeId ? 'active' : '', children: [_jsxs("button", { type: "button", className: "kb-collection-name", onClick: () => onSelect(collection.id), children: [_jsx("span", { className: "kb-scope", "data-scope": scope, children: SCOPES.find((item) => item.value === scope)?.label ?? scope }), collection.name, _jsxs("span", { className: "kb-count", children: [collection.stats.indexed, "/", collection.stats.sources] })] }), _jsx("button", { type: "button", className: "kb-collection-delete", "aria-label": `删除集合 ${collection.name}`, onClick: () => {
                                        if (typeof confirm === 'function' && !confirm(`删除集合「${collection.name}」及其索引？`))
                                            return;
                                        onDelete(collection.id);
                                    }, children: "\u00D7" })] }, collection.id));
                    }), collections.length === 0 && _jsx("li", { className: "muted", children: "\u8FD8\u6CA1\u6709\u96C6\u5408\uFF0C\u5148\u65B0\u5EFA\u4E00\u4E2A\u3002" })] })] }));
}
/** 拖拽/选择上传，逐文件校验与结果提示。 */
export function UploadDropzone(props) {
    const { disabled, collectionName, onUpload, onUploaded } = props;
    const inputRef = useRef(null);
    const [dragging, setDragging] = useState(false);
    const [results, setResults] = useState([]);
    const handleFiles = async (files) => {
        if (!collectionName) {
            setResults([{ name: '', ok: false, message: '请先选择集合' }]);
            return;
        }
        const next = [];
        for (const file of Array.from(files)) {
            const invalid = validateUpload(file);
            if (invalid) {
                next.push({ name: file.name, ok: false, message: invalid });
                continue;
            }
            try {
                const result = await onUpload(file);
                next.push({ name: file.name, ok: true, message: `已入队（${result.enqueued} 个）` });
            }
            catch (error) {
                next.push({ name: file.name, ok: false, message: error instanceof Error ? error.message : '上传失败' });
            }
        }
        setResults(next);
        onUploaded?.();
    };
    return (_jsxs("section", { className: `kb-dropzone${dragging ? ' dragging' : ''}`, "data-testid": "kb-dropzone", onDragOver: (event) => {
            event.preventDefault();
            setDragging(true);
        }, onDragLeave: () => setDragging(false), onDrop: (event) => {
            event.preventDefault();
            setDragging(false);
            if (!disabled)
                void handleFiles(event.dataTransfer.files);
        }, children: [_jsx("p", { children: "\u62D6\u62FD\u6587\u4EF6\u5230\u8FD9\u91CC\uFF0C\u6216" }), _jsx("button", { type: "button", disabled: disabled || !collectionName, onClick: () => inputRef.current?.click(), children: "\u9009\u62E9\u6587\u4EF6" }), _jsx("input", { ref: inputRef, type: "file", multiple: true, hidden: true, "aria-label": "\u4E0A\u4F20\u6587\u4EF6", onChange: (event) => {
                    if (event.target.files)
                        void handleFiles(event.target.files);
                    event.target.value = '';
                } }), _jsx("p", { className: "muted", children: "\u652F\u6301 md / txt / pdf / docx / html / csv / json\uFF0C\u5355\u6587\u4EF6 \u2264 20 MB" }), results.length > 0 && (_jsx("ul", { className: "kb-upload-results", "data-testid": "kb-upload-results", children: results.map((item, index) => (_jsxs("li", { className: item.ok ? 'ok' : 'failed', children: [item.name || '—', "\uFF1A", item.message] }, `${item.name}-${index}`))) }))] }));
}
/** 源文件状态 + 进度 + 失败重试。 */
export function SourceStatusList(props) {
    const { sources, onRetry } = props;
    const progress = useMemo(() => indexProgress(sources), [sources]);
    return (_jsxs("section", { className: "kb-sources", "data-testid": "kb-sources", children: [_jsxs("header", { children: [_jsx("h3", { children: "\u6587\u4EF6" }), _jsxs("span", { className: "muted", children: [progress.done, "/", progress.total, " \u5DF2\u5904\u7406 \u00B7 ", progress.percent, "%"] })] }), _jsx("div", { className: "kb-progress", "aria-label": `索引进度 ${progress.percent}%`, children: _jsx("span", { style: { width: `${progress.percent}%` } }) }), _jsxs("ul", { children: [sources.map((source) => (_jsxs("li", { className: `kb-source status-${source.status}`, children: [_jsx("span", { className: "kb-source-name", title: source.path, children: sourceName(source.path) }), _jsx("span", { className: `status-pill status-${source.status}`, children: STATUS_LABEL[source.status] }), source.error && (_jsx("span", { className: "kb-source-error", role: "alert", children: source.error })), isRetryable(source) && (_jsx("button", { type: "button", onClick: () => onRetry(source.id), "aria-label": `重试 ${sourceName(source.path)}`, children: "\u91CD\u8BD5" }))] }, source.id))), sources.length === 0 && _jsx("li", { className: "muted", children: "\u8FD9\u4E2A\u96C6\u5408\u8FD8\u6CA1\u6709\u6587\u4EF6\u3002" })] })] }));
}
/** 搜索 + 命中列表 + 引用侧栏。 */
export function SearchPanel(props) {
    const { disabled, onSearch } = props;
    const [query, setQuery] = useState('');
    const [hits, setHits] = useState([]);
    const [active, setActive] = useState(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');
    const submit = async () => {
        if (!query.trim())
            return;
        setLoading(true);
        setError('');
        try {
            setHits(await onSearch(query.trim()));
        }
        catch (e) {
            setHits([]);
            setError(e instanceof Error ? e.message : '搜索失败');
        }
        finally {
            setLoading(false);
        }
    };
    return (_jsxs("section", { className: "kb-search", "data-testid": "kb-search", children: [_jsxs("form", { className: "kb-search-form", onSubmit: (event) => {
                    event.preventDefault();
                    void submit();
                }, children: [_jsx("input", { "aria-label": "\u641C\u7D22\u77E5\u8BC6\u5E93", placeholder: "\u641C\u7D22\u77E5\u8BC6\u5E93\u2026", value: query, disabled: disabled, onChange: (event) => setQuery(event.target.value) }), _jsx("button", { type: "submit", disabled: disabled || loading || !query.trim(), children: loading ? '搜索中…' : '搜索' })] }), error && (_jsx("p", { className: "kb-error", role: "alert", children: error })), _jsxs("div", { className: "kb-search-body", children: [_jsxs("ul", { className: "kb-hits", children: [hits.map((hit) => (_jsx("li", { className: active?.chunkId === hit.chunkId ? 'active' : '', children: _jsxs("button", { type: "button", onClick: () => setActive(hit), children: [_jsx("strong", { children: hit.title }), _jsx("span", { className: "kb-hit-snippet", children: citationSnippet(hit.body, query) })] }) }, hit.chunkId))), hits.length === 0 && !loading && _jsx("li", { className: "muted", children: "\u6CA1\u6709\u547D\u4E2D\u3002" })] }), active && (_jsxs("aside", { className: "kb-citation", "data-testid": "kb-citation", children: [_jsx("h3", { children: "\u5F15\u7528" }), _jsxs("dl", { children: [_jsx("dt", { children: "\u5B9A\u4F4D" }), _jsx("dd", { title: active.sourcePath ?? active.title, children: citationLocation(active) }), _jsx("dt", { children: "\u6587\u4EF6" }), _jsx("dd", { title: active.sourcePath ?? active.title, children: sourceName(active.sourcePath ?? active.title) }), _jsx("dt", { children: "\u7247\u6BB5" }), _jsx("dd", { children: citationSnippet(active.body, query, 400) }), _jsx("dt", { children: "\u76F8\u5173\u5EA6" }), _jsx("dd", { className: "mono", children: active.rank.toFixed(4) })] }), _jsx("button", { type: "button", onClick: () => setActive(null), children: "\u5173\u95ED" })] }))] })] }));
}
//# sourceMappingURL=components.js.map