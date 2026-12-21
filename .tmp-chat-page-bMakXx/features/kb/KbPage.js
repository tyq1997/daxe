import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createKbApi } from "./api.js";
import { CollectionList, SearchPanel, SourceStatusList, UploadDropzone } from "./components.js";
import { loadScopedOverrides, saveScopedOverride, visibleCollections } from "./scope.js";
export function KbPage({ api: injected, permissions, pollMs = 2000, documentId = null, teamId = null, }) {
    const api = useMemo(() => injected ?? createKbApi(), [injected]);
    const perms = permissions ?? (typeof window === 'undefined' ? {} : window.__daexKbPermissions ?? {});
    const [collections, setCollections] = useState([]);
    const [activeId, setActiveId] = useState(null);
    const [sources, setSources] = useState([]);
    const [error, setError] = useState('');
    const [scopes, setScopes] = useState(() => loadScopedOverrides());
    const [linkedDocument, setLinkedDocument] = useState(null);
    const [documentError, setDocumentError] = useState('');
    const appliedLink = useRef(null);
    // 只保留有权限的集合；active 也必须从这里取（否则无权限集合仍会渲染主区）。
    const visible = visibleCollections(collections.map((collection) => ({
        ...collection,
        scope: (scopes[collection.id]?.scope ?? 'personal'),
        projectId: scopes[collection.id]?.projectId ?? null,
    })), perms);
    const active = visible.find((collection) => collection.id === activeId) ?? null;
    const refreshCollections = useCallback(async () => {
        try {
            const items = await api.listCollections();
            setCollections(items);
            setActiveId((current) => current ?? items[0]?.id ?? null);
            setError('');
        }
        catch (e) {
            setError(e instanceof Error ? e.message : '集合加载失败');
        }
    }, [api]);
    const refreshSources = useCallback(async () => {
        if (!active) {
            setSources([]);
            return;
        }
        try {
            setSources(await api.listSources(active.name));
        }
        catch {
            /* 轮询失败不打断页面，下一次再试 */
        }
    }, [api, active]);
    useEffect(() => {
        void refreshCollections();
    }, [refreshCollections]);
    // 深链目标按真实文档 ID 读取；带团队 ID 让服务端重新核对集合 ACL。
    useEffect(() => {
        appliedLink.current = null;
        if (!documentId) {
            setLinkedDocument(null);
            setDocumentError('');
            return;
        }
        let cancelled = false;
        setLinkedDocument(null);
        setDocumentError('');
        api
            .getDocument(documentId, teamId)
            .then((doc) => {
            if (!cancelled)
                setLinkedDocument(doc);
        })
            .catch(() => {
            if (!cancelled)
                setDocumentError('文档不可用或当前团队无权访问');
        });
        return () => {
            cancelled = true;
        };
    }, [api, documentId, teamId]);
    // 集合加载完成后再切到文档所属集合，避免被“首个可见集合”回退覆盖。
    useEffect(() => {
        if (!documentId || !linkedDocument || appliedLink.current === documentId)
            return;
        if (!visible.some((collection) => collection.id === linkedDocument.collectionId))
            return;
        appliedLink.current = documentId;
        setActiveId(linkedDocument.collectionId);
    }, [documentId, linkedDocument, visible]);
    useEffect(() => {
        void refreshSources();
        const timer = setInterval(() => void refreshSources(), pollMs);
        return () => clearInterval(timer);
    }, [refreshSources, pollMs]);
    // 可见集合变化（权限变化/删除）后，activeId 若已不可见则重置到第一个可见项。
    useEffect(() => {
        if (visible.length === 0) {
            if (activeId !== null)
                setActiveId(null);
            return;
        }
        if (!visible.some((collection) => collection.id === activeId)) {
            setActiveId(visible[0]?.id ?? null);
        }
    }, [visible, activeId]);
    const scopeOf = (collection) => scopes[collection.id] ?? { scope: 'personal' };
    const changeScope = (collectionId, scope) => {
        saveScopedOverride(collectionId, { scope });
        setScopes(loadScopedOverrides());
    };
    return (_jsxs("div", { className: "kb-page", "data-testid": "kb-page", children: [_jsx(CollectionList, { collections: visible, activeId: activeId, permissions: perms, scopeOf: scopeOf, onSelect: setActiveId, onCreate: async (name) => {
                    const created = await api.createCollection(name);
                    await refreshCollections();
                    setActiveId(created.id);
                }, onDelete: (id) => {
                    void api.deleteCollection(id).then(async () => {
                        setActiveId(null);
                        await refreshCollections();
                    });
                } }), _jsxs("main", { className: "kb-main", children: [error && (_jsx("p", { className: "kb-error", role: "alert", children: error })), documentId && documentError && (_jsx("p", { className: "kb-error", role: "alert", "data-testid": "kb-document-error", children: documentError })), documentId &&
                        linkedDocument &&
                        collections.length > 0 &&
                        !visible.some((collection) => collection.id === linkedDocument.collectionId) && (_jsx("p", { className: "kb-error", role: "alert", "data-testid": "kb-document-error", children: "\u6587\u6863\u6240\u5C5E\u96C6\u5408\u4E0D\u53EF\u89C1\u6216\u5F53\u524D\u56E2\u961F\u65E0\u6743\u8BBF\u95EE" })), documentId && !linkedDocument && !documentError && _jsx("p", { className: "muted", children: "\u6B63\u5728\u5B9A\u4F4D\u6587\u6863\u2026" }), active ? (_jsxs(_Fragment, { children: [_jsxs("header", { className: "kb-main-head", children: [_jsx("h1", { children: active.name }), _jsxs("label", { className: "kb-scope-select", children: ["\u8303\u56F4", _jsxs("select", { "aria-label": "\u96C6\u5408\u8303\u56F4", value: scopeOf(active).scope, onChange: (event) => changeScope(active.id, event.target.value), children: [_jsx("option", { value: "personal", children: "\u4E2A\u4EBA" }), _jsx("option", { value: "team", children: "\u56E2\u961F" }), _jsx("option", { value: "project", children: "\u9879\u76EE" })] })] })] }), documentId &&
                                linkedDocument &&
                                visible.some((collection) => collection.id === linkedDocument.collectionId) && (_jsxs("section", { className: "kb-linked-document", "data-testid": "kb-linked-document", "data-document-id": linkedDocument.id, children: [_jsxs("header", { className: "kb-linked-document__head", children: [_jsx("h2", { children: linkedDocument.title }), _jsx("small", { children: linkedDocument.sourcePath })] }), _jsx("p", { className: "kb-linked-document__body", children: linkedDocument.body.slice(0, 2000) })] })), _jsx(UploadDropzone, { collectionName: active.name, onUpload: (file) => api.upload(active.name, file), onUploaded: () => void refreshSources() }), _jsx(SourceStatusList, { sources: sources, onRetry: (sourceId) => {
                                    void api.retrySource(sourceId).then(() => refreshSources());
                                } })] })) : (_jsx("p", { className: "muted", children: "\u9009\u62E9\u6216\u65B0\u5EFA\u4E00\u4E2A\u96C6\u5408\u5F00\u59CB\u3002" }))] }), _jsx(SearchPanel, { disabled: !active, onSearch: (query) => (active ? api.search(active.name, query) : Promise.resolve([])) })] }));
}
//# sourceMappingURL=KbPage.js.map