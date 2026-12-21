/**
 * TAN-11019：项目创建弹窗与项目详情共用同一套里程碑输入校验/序列化。
 * 只处理表单层语义；业务校验（归属、版本、跨项目引用）仍在服务端收口。
 */
const STATES = new Set(['open', 'done', 'canceled']);
export function normalizeMilestoneDrafts(rows) {
    const milestones = [];
    for (const row of rows) {
        const name = row.name.trim();
        if (!name)
            return { milestones, error: '请填写已添加的里程碑名称，或移除空白行' };
        if (name.length > 120)
            return { milestones, error: `里程碑“${name}”名称超过 120 个字符` };
        const draft = { name };
        const targetAt = row.targetAt.trim();
        if (targetAt) {
            const time = Date.parse(targetAt);
            if (!Number.isFinite(time))
                return { milestones, error: `里程碑“${name}”的目标日期无效` };
            draft.targetAt = new Date(time).toISOString();
        }
        if (row.state !== undefined && row.state !== '') {
            if (!STATES.has(row.state))
                return { milestones, error: `里程碑“${name}”的状态无效` };
            draft.state = row.state;
        }
        milestones.push(draft);
    }
    return { milestones };
}
/** 将服务端错误统一成一行可展示文案，两个入口保持一致。 */
export function milestoneErrorText(error, fallback = '操作失败，请重试') {
    if (error instanceof Error && error.message.trim())
        return error.message;
    return fallback;
}
//# sourceMappingURL=milestone-input.js.map