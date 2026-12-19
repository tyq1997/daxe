import type { ProjectResourceDto } from './api.ts';

/** TAN-11017：项目概览清单/资源的展示与校验规则，纯函数便于单测。 */

export function resourceSourceLabel(resource: Pick<ProjectResourceDto, 'source'>): string {
  return resource.source === 'kb' ? '知识库文档' : '外部链接';
}

export function resourceLinkStatusLabel(resource: Pick<ProjectResourceDto, 'linkStatus'>): string {
  switch (resource.linkStatus) {
    case 'source_missing':
      return '源文档已失效';
    case 'invalid':
      return '链接无效';
    default:
      return '已关联';
  }
}

/** 只把 http/https 交给 href，阻断 javascript:/data: 之类的注入。 */
export function safeResourceHref(url: string | null): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

/** 表单侧 URL 预检；返回 null 表示合法，否则返回可直接展示的错误文案。 */
export function validateExternalUrl(raw: string): string | null {
  const value = raw.trim();
  if (!value) return '请填写外部链接';
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return '外部链接格式无效，请填写完整的 http(s) 地址';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return '外部链接只支持 http 或 https 协议';
  }
  if (!parsed.hostname) return '外部链接缺少主机名';
  return null;
}

/** 把服务端错误码/文案收敛成协作者能看懂的提示。 */
export function assetErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : '操作失败';
  if (/已被其他协作者更新/.test(message)) return '内容已被其他协作者更新，请刷新后重试';
  if (/顺序与当前列表不一致|顺序中有重复项|已删除的项/.test(message)) {
    return '列表已变化，请刷新后重试';
  }
  if (/没有项目清单与资源的操作权限|没有权限/.test(message)) {
    return '当前身份没有修改项目清单或资源的权限';
  }
  if (/知识库文档不存在/.test(message)) return '知识库文档不存在，请重新选择';
  if (/外部链接/.test(message)) return message;
  return message;
}
