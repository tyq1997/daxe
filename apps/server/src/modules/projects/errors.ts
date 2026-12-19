export type ProjectErrorCode = 'NOT_FOUND' | 'CONFLICT' | 'VALIDATION';

/** 项目子资源统一错误类型；路由层映射为 404/409/400。 */
export class ProjectServiceError extends Error {
  readonly code: ProjectErrorCode;
  readonly details?: unknown;

  constructor(code: ProjectErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'ProjectServiceError';
    this.code = code;
    this.details = details;
  }
}
