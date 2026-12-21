import { createElement, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createApiClient } from "../../lib/api.js";
import { OnboardingWizard } from "./OnboardingWizard.js";
import { loadOnboardingState, saveOnboardingState, shouldAutoOpen } from "./steps.js";
import { AgentStep, WorkspaceStep, WORKSPACE_STORAGE_KEY } from "./WizardStepForms.js";
/**
 * TAN-10083：引导完成时若 token 尚未落到页面 origin（preload 在 about:blank 写入），
 * 主动向桌面桥要一次会话并写回 localStorage，再重试请求。
 */
export async function ensureDesktopToken(storage) {
    const bridge = globalThis.daexDesktop;
    let token = globalThis.__daexDesktop?.token ?? '';
    if (!token && bridge?.getSession) {
        try {
            token = (await bridge.getSession())?.token ?? '';
        }
        catch {
            token = '';
        }
    }
    if (!token.trim())
        return false;
    try {
        storage?.setItem('daex.token', token.trim());
    }
    catch {
        return false;
    }
    return true;
}
function localStore() {
    try {
        return typeof localStorage === 'undefined' ? null : localStorage;
    }
    catch {
        return null;
    }
}
function projectCountOf(data) {
    if (Array.isArray(data))
        return data.length;
    if (data && typeof data === 'object' && Array.isArray(data.items)) {
        return (data.items).length;
    }
    return 0;
}
async function defaultProjectCount(client) {
    try {
        return projectCountOf(await client.get('/api/projects'));
    }
    catch {
        return 0;
    }
}
/**
 * 挂载首次启动引导：全新数据目录（没有项目且没完成/跳过）时自动打开。
 * 所有请求走认证 client（x-daex-token），reset 失败有可读提示。
 */
export function mountOnboarding(host, options = {}) {
    const storage = options.storage ?? localStore();
    const client = options.client ?? createApiClient();
    let openFn = () => undefined;
    function Root() {
        const [open, setOpen] = useState(Boolean(options.force));
        const [emptyVisible, setEmptyVisible] = useState(false);
        openFn = () => setOpen(true);
        useEffect(() => {
            if (options.force)
                return;
            let cancelled = false;
            void (async () => {
                const state = loadOnboardingState(storage);
                const count = await (options.fetchProjectCount ?? (() => defaultProjectCount(client)))();
                if (cancelled)
                    return;
                setOpen(shouldAutoOpen(state, count));
                setEmptyVisible(count === 0);
            })();
            return () => {
                cancelled = true;
            };
        }, []);
        const close = () => {
            setOpen(false);
            options.onClose?.();
        };
        if (open) {
            return createElement(OnboardingWizard, {
                ...(storage ? { storage } : {}),
                onClose: close,
                // 引导只做配置，不再自动创建示例 issue/Agent（TAN-10086）。
                // 需要演示数据时用空状态的「重置演示数据」或显式调用 /api/demo/seed。
                onFinish: async () => undefined,
                renderStep: (stepId) => {
                    if (stepId === 'workspace') {
                        let initial = '';
                        try {
                            initial = (storage ?? localStore())?.getItem(WORKSPACE_STORAGE_KEY) ?? '';
                        }
                        catch {
                            initial = '';
                        }
                        return createElement(WorkspaceStep, { initial, client });
                    }
                    if (stepId === 'agent')
                        return createElement(AgentStep, { api: { client } });
                    return null;
                },
                onSkip: () => {
                    const state = loadOnboardingState(storage);
                    saveOnboardingState(storage, { ...state, skipped: true, updatedAt: new Date().toISOString() });
                },
            });
        }
        if (emptyVisible) {
            // 空状态模块已移除；保留隐藏占位，避免旧逻辑把空态覆盖到其他页面。
            return createElement('div', { className: 'onboarding-root', hidden: true });
        }
        return createElement('div', { className: 'onboarding-root', hidden: true });
    }
    const root = createRoot(host);
    root.render(createElement(Root));
    return {
        unmount() {
            root.unmount();
        },
        open: () => openFn(),
    };
}
//# sourceMappingURL=mount.js.map