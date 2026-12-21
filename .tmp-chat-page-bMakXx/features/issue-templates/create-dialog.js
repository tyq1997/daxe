import { appendCustomFieldSummary, stripCustomFieldSummary, } from '@daex/core/issue-templates';
import { createIssueTemplatesApi } from "./api.js";
const STANDARD_CONTROL_NAMES = ['title', 'description', 'state', 'priority', 'assignee', 'project'];
function customValueToString(value) {
    if (value === undefined || value === null)
        return '';
    return typeof value === 'string' ? value : String(value);
}
function customValueFromInput(input) {
    if (input instanceof HTMLInputElement && input.type === 'number' && input.value.trim() === '')
        return '';
    if (input instanceof HTMLInputElement && input.type === 'number')
        return Number(input.value);
    return input.value;
}
/**
 * TAN-11012：创建弹窗的模板选择器。
 * 模板 API 不可用时保持普通建单流程；选择模板后由服务端应用结果统一写回表单，
 * 用户已编辑字段、项目上下文与团队字段策略都在服务端合并，避免前端重复实现口径。
 */
export class IssueTemplateController {
    overlay;
    form;
    api;
    projectContext;
    onMessage;
    editedFields = new Set();
    templates = [];
    application = null;
    customFields = [];
    teamId = null;
    selectedId = null;
    select = null;
    customHost = null;
    messageHost = null;
    initialized = false;
    constructor(options) {
        this.overlay = options.overlay;
        this.form = options.form;
        this.api = options.api ?? createIssueTemplatesApi();
        this.projectContext = options.projectContext ?? {};
        this.onMessage = options.onMessage ?? (() => undefined);
    }
    async initialize(teamId) {
        if (this.initialized)
            return;
        this.initialized = true;
        this.teamId = teamId;
        this.injectControls();
        this.form.addEventListener('input', this.trackEdit);
        this.form.addEventListener('change', this.trackEdit);
        await this.load(teamId);
    }
    async setTeam(teamId) {
        this.teamId = teamId;
        await this.load(teamId);
    }
    injectControls() {
        const host = this.overlay.ownerDocument.createElement('div');
        host.className = 'create-issue-dialog__templates';
        const label = this.overlay.ownerDocument.createElement('label');
        label.className = 'create-issue-pill create-issue-pill--template';
        const title = this.overlay.ownerDocument.createElement('span');
        title.textContent = '模板';
        const select = this.overlay.ownerDocument.createElement('select');
        select.name = 'templateId';
        select.setAttribute('aria-label', '事项模板');
        select.dataset['templateSelect'] = 'true';
        label.append(title, select);
        const messages = this.overlay.ownerDocument.createElement('p');
        messages.className = 'create-issue-template-message';
        messages.setAttribute('role', 'status');
        messages.hidden = true;
        const customHost = this.overlay.ownerDocument.createElement('div');
        customHost.className = 'create-issue-dialog__custom-fields';
        customHost.dataset['templateFields'] = 'true';
        customHost.hidden = true;
        host.append(label, messages, customHost);
        this.form.querySelector('.create-issue-dialog__meta')?.before(host);
        this.select = select;
        this.customHost = customHost;
        this.messageHost = messages;
        select.addEventListener('change', () => {
            void this.applyTemplate(select.value || null);
        });
    }
    async load(teamId) {
        if (!this.select)
            return;
        try {
            const [templates, defaultTemplate] = await Promise.all([
                this.api.list(teamId),
                this.api.getDefault(teamId).catch(() => null),
            ]);
            this.templates = templates;
            const options = [new Option('无模板', '')];
            for (const template of templates) {
                const suffix = template.source === 'inherited' ? ' · 工作区' : template.source === 'team' ? ' · 团队' : '';
                options.push(new Option(`${template.name}${suffix}`, template.id));
            }
            this.select.replaceChildren(...options);
            const defaultId = defaultTemplate && templates.some((item) => item.id === defaultTemplate.id)
                ? defaultTemplate.id
                : null;
            this.select.value = defaultId ?? '';
            await this.applyTemplate(defaultId);
        }
        catch (cause) {
            this.select.replaceChildren(new Option('模板不可用', ''));
            this.application = null;
            this.showMessages([], [], cause instanceof Error ? `模板加载失败：${cause.message}` : '模板加载失败');
            // 普通建单仍可继续：不抛错、不写回表单。
        }
    }
    trackEdit = (event) => {
        const target = event.target;
        if (!(target instanceof HTMLElement))
            return;
        const customKey = target.dataset['templateField'];
        if (customKey) {
            this.editedFields.add(`custom:${customKey}`);
            return;
        }
        const name = target.getAttribute('name');
        if (!name || name === 'templateId' || name === 'createMore' || name === 'teamId')
            return;
        if (!STANDARD_CONTROL_NAMES.includes(name) && name !== 'labels')
            return;
        if (name === 'labels')
            this.editedFields.add('labelIds');
        else if (name === 'assignee') {
            this.editedFields.add('assigneeId');
            this.editedFields.add('assigneeType');
        }
        else if (name === 'project')
            this.editedFields.add('projectId');
        else
            this.editedFields.add(name);
    };
    currentValues() {
        const title = this.readControl('title')?.trim() ?? '';
        const description = stripCustomFieldSummary(this.readControl('description'));
        const state = this.readControl('state');
        const priority = this.readControl('priority');
        const assigneeId = this.readControl('assignee');
        const projectId = this.readControl('project');
        const labelIds = [...this.form.querySelectorAll('input[name="labels"]:checked')]
            .map((input) => input.value);
        const customFieldValues = {};
        for (const input of this.form.querySelectorAll('[data-template-field]')) {
            const key = input.dataset['templateField'];
            if (key)
                customFieldValues[key] = customValueFromInput(input);
        }
        const values = {
            title,
            description,
            ...(state ? { state } : {}),
            ...(priority ? { priority: priority } : {}),
            ...(assigneeId ? { assigneeType: 'agent', assigneeId } : { assigneeType: null, assigneeId: null }),
            ...(projectId ? { projectId } : { projectId: null }),
            labelIds,
            customFieldValues,
        };
        if (this.teamId)
            values.teamId = this.teamId;
        return values;
    }
    readControl(name) {
        return this.form.querySelector(`[name="${name}"]`)?.value;
    }
    writeControl(name, value) {
        if (value === undefined)
            return;
        const element = this.form.querySelector(`[name="${name}"]`);
        if (!element)
            return;
        if (element instanceof HTMLSelectElement) {
            const exists = [...element.options].some((option) => option.value === value);
            if (!exists && value)
                return;
        }
        element.value = value;
    }
    async applyTemplate(templateId) {
        this.selectedId = templateId;
        if (!templateId || !this.teamId) {
            this.application = null;
            this.customFields = [];
            this.renderCustomFields([], {});
            this.showMessages([], []);
            return;
        }
        try {
            const result = await this.api.apply(templateId, {
                teamId: this.teamId,
                projectContext: { ...this.projectContext, teamId: this.teamId },
                current: this.currentValues(),
                editedFields: [...this.editedFields],
            });
            this.application = result;
            this.customFields = result.customFields;
            this.writeControl('title', result.values.title);
            this.writeControl('description', stripCustomFieldSummary(result.values.description));
            this.writeControl('state', result.values.state);
            this.writeControl('priority', result.values.priority);
            this.writeControl('assignee', result.values.assigneeId ?? '');
            this.writeControl('project', result.values.projectId ?? '');
            const labelIds = new Set(result.values.labelIds ?? []);
            for (const input of this.form.querySelectorAll('input[name="labels"]')) {
                input.checked = labelIds.has(input.value);
            }
            this.renderCustomFields(result.customFields, result.values.customFieldValues ?? {});
            this.showMessages(result.warnings, result.errors);
        }
        catch (cause) {
            this.application = null;
            this.showMessages([], [], cause instanceof Error ? `模板应用失败：${cause.message}` : '模板应用失败');
        }
    }
    renderCustomFields(fields, values) {
        const host = this.customHost;
        if (!host)
            return;
        const doc = this.overlay.ownerDocument;
        host.replaceChildren();
        const heading = doc.createElement('strong');
        heading.textContent = '自定义表单';
        host.append(heading);
        for (const field of fields) {
            const label = doc.createElement('label');
            label.className = 'create-issue-custom-field';
            const caption = doc.createElement('span');
            caption.textContent = field.required ? `${field.label} *` : field.label;
            label.append(caption);
            let input;
            if (field.type === 'textarea') {
                input = doc.createElement('textarea');
                input.rows = 3;
            }
            else if (field.type === 'select') {
                const select = doc.createElement('select');
                select.append(new Option('请选择', ''));
                for (const option of field.options ?? [])
                    select.append(new Option(option, option));
                input = select;
            }
            else {
                const text = doc.createElement('input');
                text.type = field.type === 'number' ? 'number' : field.type === 'date' ? 'date' : 'text';
                input = text;
            }
            input.dataset['templateField'] = field.key;
            input.setAttribute('aria-label', field.label);
            if (field.required)
                input.required = true;
            if ('placeholder' in input && field.placeholder)
                input.placeholder = field.placeholder;
            const initial = values[field.key] ?? field.defaultValue;
            input.value = customValueToString(initial);
            label.append(input);
            host.append(label);
        }
        host.hidden = fields.length === 0;
    }
    showMessages(warnings, errors, fallback) {
        if (!this.messageHost)
            return;
        const messages = [
            ...warnings.map((warning) => `${warning.message}（${warning.hint}）`),
            ...errors.map((error) => error.message),
            ...(fallback ? [fallback] : []),
        ];
        this.messageHost.textContent = messages.join('；');
        this.messageHost.hidden = messages.length === 0;
        if (messages.length)
            this.onMessage(messages.join('；'));
    }
    /** 提交前再次按当前表单值校验；返回追加自定义表单后的描述，或明确错误。 */
    async prepareSubmission() {
        if (!this.selectedId || !this.teamId)
            return { ok: true, description: stripCustomFieldSummary(this.readControl('description')) };
        const current = this.currentValues();
        const editedFields = new Set(this.editedFields);
        for (const key of Object.keys(current))
            editedFields.add(key);
        editedFields.add('customFieldValues');
        try {
            const result = await this.api.apply(this.selectedId, {
                teamId: this.teamId,
                projectContext: { ...this.projectContext, teamId: this.teamId },
                current,
                editedFields: [...editedFields],
            });
            this.application = result;
            this.customFields = result.customFields;
            this.showMessages(result.warnings, result.errors);
            if (result.errors.length > 0) {
                return { ok: false, error: result.errors.map((error) => error.message).join('；') };
            }
            if (!result.canSubmit) {
                return { ok: false, error: '当前模板不可提交，请启用模板或切换其他模板' };
            }
            const description = appendCustomFieldSummary(stripCustomFieldSummary(current.description), result.customFields, result.values.customFieldValues ?? {});
            return { ok: true, description };
        }
        catch (cause) {
            return {
                ok: false,
                error: cause instanceof Error ? `模板校验失败：${cause.message}` : '模板校验失败',
            };
        }
    }
}
export function createIssueTemplateController(options) {
    return new IssueTemplateController(options);
}
//# sourceMappingURL=create-dialog.js.map