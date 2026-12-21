import { createElement, useEffect, useState } from 'react';
import { ArchivedTemplateFieldSchema, IssueTemplateValuesSchema, TemplateCustomFieldSchema, } from '@daex/core/issue-templates';
import { createIssueTemplatesApi, } from "./api.js";
const emptyDraft = {
    selectedId: '',
    name: '',
    scope: 'team',
    title: '',
    description: '',
    priority: 'none',
    projectId: '',
    labels: '',
    customFieldsText: '[]',
    isDefault: false,
};
function parseJson(text) {
    return JSON.parse(text);
}
function customFieldsFromText(text) {
    const parsed = TemplateCustomFieldSchema.array().safeParse(parseJson(text));
    if (!parsed.success)
        throw new Error(`自定义表单 JSON 无效：${parsed.error.issues[0]?.message ?? '格式错误'}`);
    return parsed.data;
}
function archivedFieldsFromText(text) {
    const parsed = ArchivedTemplateFieldSchema.array().safeParse(parseJson(text));
    if (!parsed.success)
        throw new Error(`归档字段 JSON 无效：${parsed.error.issues[0]?.message ?? '格式错误'}`);
    return parsed.data;
}
function buildValues(draft, customFields) {
    const customFieldValues = {};
    for (const field of customFields) {
        if (field.defaultValue !== undefined)
            customFieldValues[field.key] = field.defaultValue;
    }
    const candidate = {
        ...(draft.title.trim() ? { title: draft.title.trim() } : {}),
        ...(draft.description.trim() ? { description: draft.description.trim() } : {}),
        ...(draft.priority ? { priority: draft.priority } : {}),
        ...(draft.projectId.trim() ? { projectId: draft.projectId.trim() } : {}),
        ...(draft.labels.trim()
            ? { labelIds: draft.labels.split(',').map((item) => item.trim()).filter(Boolean) }
            : {}),
        ...(Object.keys(customFieldValues).length ? { customFieldValues } : {}),
    };
    const parsed = IssueTemplateValuesSchema.safeParse(candidate);
    if (!parsed.success)
        throw new Error(`模板预填值无效：${parsed.error.issues[0]?.message ?? '格式错误'}`);
    return parsed.data;
}
function customFieldsTextFor(template) {
    const fields = template.customFields.map((field) => ({
        ...field,
        ...(template.values.customFieldValues?.[field.key] !== undefined
            ? { defaultValue: template.values.customFieldValues?.[field.key] }
            : {}),
    }));
    return JSON.stringify(fields, null, 2);
}
/** TAN-11012：团队设置中的事项模板管理与字段策略。 */
export function IssueTemplateSettings({ teamId, canEdit, canEditWorkspace = false, api, }) {
    const templatesApi = api ?? createIssueTemplatesApi();
    const [templates, setTemplates] = useState([]);
    const [policy, setPolicy] = useState(null);
    const [draft, setDraft] = useState(emptyDraft);
    const [copyName, setCopyName] = useState('');
    const [copyScope, setCopyScope] = useState('team');
    const [allowedFieldsText, setAllowedFieldsText] = useState('');
    const [archivedFieldsText, setArchivedFieldsText] = useState('[]');
    const [archiveKey, setArchiveKey] = useState('');
    const [archiveReplacement, setArchiveReplacement] = useState('');
    const [archiveReason, setArchiveReason] = useState('');
    const [error, setError] = useState(null);
    const [notice, setNotice] = useState(null);
    const [warnings, setWarnings] = useState([]);
    const patchDraft = (patch) => setDraft((current) => ({ ...current, ...patch }));
    const reload = async () => {
        const [items, nextPolicy] = await Promise.all([
            templatesApi.list(teamId, true),
            templatesApi.policy(teamId),
        ]);
        setTemplates(items);
        setPolicy(nextPolicy);
        setAllowedFieldsText(nextPolicy.allowedFields.join(', '));
        setArchivedFieldsText(JSON.stringify(nextPolicy.archivedFields, null, 2));
    };
    useEffect(() => {
        let cancelled = false;
        void (async () => {
            try {
                await reload();
            }
            catch (cause) {
                if (!cancelled)
                    setError(cause instanceof Error ? cause.message : '模板加载失败');
            }
        })();
        return () => {
            cancelled = true;
        };
    }, [teamId]);
    const selectTemplate = (id) => {
        const template = templates.find((item) => item.id === id);
        if (!template) {
            setDraft({ ...emptyDraft, selectedId: '' });
            return;
        }
        setDraft({
            selectedId: id,
            name: template.name,
            scope: template.teamId ? 'team' : 'workspace',
            title: template.values.title ?? '',
            description: template.values.description ?? '',
            priority: template.values.priority ?? 'none',
            projectId: template.values.projectId ?? '',
            labels: (template.values.labelIds ?? []).join(', '),
            customFieldsText: customFieldsTextFor(template),
            isDefault: template.isDefault,
        });
    };
    const run = async (action, message) => {
        setError(null);
        setNotice(null);
        try {
            const result = await action();
            setWarnings(result.warnings ?? []);
            setNotice(message);
            await reload();
        }
        catch (cause) {
            setError(cause instanceof Error ? cause.message : '操作失败');
        }
    };
    const saveTemplate = (event) => {
        event.preventDefault();
        if (!canEdit)
            return;
        if (draft.scope === 'workspace' && !canEditWorkspace) {
            setError('工作区模板仅团队 owner 可创建或编辑');
            return;
        }
        void run(async () => {
            const customFields = customFieldsFromText(draft.customFieldsText);
            const values = buildValues(draft, customFields);
            const description = draft.description.trim() || null;
            const selected = templates.find((item) => item.id === draft.selectedId);
            if (selected) {
                return templatesApi.update(selected.id, {
                    version: selected.version,
                    name: draft.name.trim(),
                    description,
                    values,
                    customFields,
                    isActive: true,
                    isDefault: draft.isDefault,
                }, teamId);
            }
            return templatesApi.create({
                name: draft.name.trim(),
                description,
                teamId: draft.scope === 'workspace' ? null : teamId,
                values,
                customFields,
                isActive: true,
                isDefault: draft.isDefault,
            }, teamId);
        }, draft.selectedId ? '模板已更新' : '模板已创建');
    };
    const selected = templates.find((item) => item.id === draft.selectedId);
    const warningText = warnings.map((warning) => `${warning.message}（${warning.hint}）`).join('；');
    return createElement('section', { className: 'team-settings__section', 'data-testid': 'issue-template-settings' }, createElement('h2', null, '事项模板'), createElement('p', { className: 'team-settings__hint' }, '管理团队/工作区模板、默认值与允许的预填字段。'), error ? createElement('p', { role: 'alert', 'data-testid': 'issue-template-error' }, error) : null, notice ? createElement('p', { className: 'teams-notice' }, notice) : null, warningText
        ? createElement('p', { className: 'teams-notice', 'data-testid': 'issue-template-warnings' }, warningText)
        : null, createElement('label', { className: 'team-settings__field' }, '选择模板', createElement('select', {
        'data-testid': 'issue-template-select',
        value: draft.selectedId,
        onChange: (event) => selectTemplate(event.target.value),
    }, createElement('option', { value: '' }, '新建模板'), ...templates.map((template) => createElement('option', { key: template.id, value: template.id }, `${template.name}${template.teamId ? ' · 团队' : ' · 工作区'}${template.isDefault ? ' · 默认' : ''}${template.isActive ? '' : ' · 已停用'}`)))), canEdit
        ? createElement('form', { className: 'issue-template-form', 'data-testid': 'issue-template-form', onSubmit: saveTemplate }, createElement('input', {
            'data-testid': 'issue-template-name',
            'aria-label': '模板名称',
            placeholder: '模板名称',
            value: draft.name,
            onChange: (event) => patchDraft({ name: event.target.value }),
            required: true,
        }), createElement('select', {
            'aria-label': '模板作用域',
            value: draft.scope,
            onChange: (event) => patchDraft({ scope: event.target.value }),
        }, createElement('option', { value: 'team' }, '团队模板'), createElement('option', { value: 'workspace', disabled: !canEditWorkspace }, '工作区模板（仅 owner）')), createElement('input', {
            'data-testid': 'issue-template-title',
            'aria-label': '预填标题',
            placeholder: '预填标题',
            value: draft.title,
            onChange: (event) => patchDraft({ title: event.target.value }),
        }), createElement('textarea', {
            'aria-label': '预填描述',
            placeholder: '预填描述',
            rows: 3,
            value: draft.description,
            onChange: (event) => patchDraft({ description: event.target.value }),
        }), createElement('label', null, '优先级', createElement('select', {
            'aria-label': '预填优先级',
            value: draft.priority,
            onChange: (event) => patchDraft({ priority: event.target.value }),
        }, ...['none', 'low', 'medium', 'high', 'urgent'].map((value) => createElement('option', { key: value, value }, value)))), createElement('input', {
            'aria-label': '预填项目 ID',
            placeholder: '预填项目 ID',
            value: draft.projectId,
            onChange: (event) => patchDraft({ projectId: event.target.value }),
        }), createElement('input', {
            'aria-label': '预填标签 ID（逗号分隔）',
            placeholder: '预填标签 ID（逗号分隔）',
            value: draft.labels,
            onChange: (event) => patchDraft({ labels: event.target.value }),
        }), createElement('textarea', {
            'data-testid': 'issue-template-custom-fields',
            'aria-label': '自定义表单 JSON',
            placeholder: '自定义表单 JSON',
            rows: 5,
            value: draft.customFieldsText,
            onChange: (event) => patchDraft({ customFieldsText: event.target.value }),
        }), createElement('label', { className: 'team-settings__toggle' }, createElement('input', {
            type: 'checkbox',
            checked: draft.isDefault,
            onChange: (event) => patchDraft({ isDefault: event.target.checked }),
        }), '设为默认模板'), createElement('button', { type: 'submit', 'data-testid': 'issue-template-save' }, draft.selectedId ? '保存修改' : '创建模板'))
        : null, selected && canEdit
        ? createElement('div', { className: 'issue-template-actions' }, createElement('input', {
            'aria-label': '复制名称',
            placeholder: '复制为新模板的名称',
            value: copyName,
            onChange: (event) => setCopyName(event.target.value),
        }), createElement('select', {
            'aria-label': '复制作用域',
            value: copyScope,
            onChange: (event) => setCopyScope(event.target.value),
        }, createElement('option', { value: 'team' }, '复制到本团队'), createElement('option', { value: 'workspace', disabled: !canEditWorkspace }, '复制到工作区（仅 owner）')), createElement('button', {
            type: 'button',
            'data-testid': 'issue-template-copy',
            onClick: () => void run(async () => templatesApi.copy(selected.id, { name: copyName.trim() || `${selected.name} 副本`, teamId: copyScope === 'workspace' ? null : teamId }, teamId), '模板已复制'),
        }, '复制模板'), createElement('button', {
            type: 'button',
            'data-testid': 'issue-template-deactivate',
            onClick: () => void run(async () => templatesApi.deactivate(selected.id, selected.version, teamId), '模板已停用'),
        }, '停用'), createElement('button', {
            type: 'button',
            'data-testid': 'issue-template-default',
            onClick: () => void run(async () => templatesApi.setDefault(selected.id, selected.version, teamId), '已设为默认模板'),
        }, '设为默认'))
        : null, createElement('h3', null, '团队字段策略'), createElement('p', { className: 'team-settings__hint' }, '逗号分隔允许字段；归档字段会给出可恢复提示。'), policy
        ? createElement('div', { className: 'issue-template-policy', 'data-testid': 'issue-template-policy' }, createElement('textarea', {
            'aria-label': '允许字段',
            rows: 2,
            value: allowedFieldsText,
            disabled: !canEdit,
            onChange: (event) => setAllowedFieldsText(event.target.value),
        }), createElement('textarea', {
            'aria-label': '归档字段 JSON',
            rows: 3,
            value: archivedFieldsText,
            disabled: !canEdit,
            onChange: (event) => setArchivedFieldsText(event.target.value),
        }), ...policy.archivedFields.map((field) => createElement('button', {
            key: field.key,
            type: 'button',
            'data-testid': `template-field-restore-${field.key}`,
            disabled: !canEdit,
            onClick: () => void run(async () => {
                await templatesApi.restoreField(teamId, field.key);
                return {};
            }, `已恢复字段 ${field.key}`),
        }, `恢复 ${field.key}`)), canEdit
            ? createElement('div', { className: 'issue-template-policy__actions' }, createElement('button', {
                type: 'button',
                'data-testid': 'template-policy-save',
                onClick: () => void run(async () => {
                    const allowedFields = allowedFieldsText
                        .split(',')
                        .map((item) => item.trim())
                        .filter(Boolean);
                    const archivedFields = archivedFieldsFromText(archivedFieldsText);
                    await templatesApi.updatePolicy(teamId, { allowedFields, archivedFields });
                    return {};
                }, '字段策略已更新'),
            }, '保存字段策略'), createElement('input', {
                'aria-label': '归档字段 key',
                placeholder: '归档字段 key',
                value: archiveKey,
                onChange: (event) => setArchiveKey(event.target.value),
            }), createElement('input', {
                'aria-label': '替换字段 key',
                placeholder: '替换字段 key（可选）',
                value: archiveReplacement,
                onChange: (event) => setArchiveReplacement(event.target.value),
            }), createElement('input', {
                'aria-label': '归档原因',
                placeholder: '归档原因（可选）',
                value: archiveReason,
                onChange: (event) => setArchiveReason(event.target.value),
            }), createElement('button', {
                type: 'button',
                'data-testid': 'template-field-archive',
                onClick: () => void run(async () => {
                    await templatesApi.archiveField(teamId, archiveKey.trim(), {
                        ...(archiveReplacement.trim() ? { replacedBy: archiveReplacement.trim() } : {}),
                        ...(archiveReason.trim() ? { reason: archiveReason.trim() } : {}),
                    });
                    setArchiveKey('');
                    setArchiveReplacement('');
                    setArchiveReason('');
                    return {};
                }, '字段已归档'),
            }, '归档字段'))
            : null)
        : null);
}
//# sourceMappingURL=IssueTemplateSettings.js.map