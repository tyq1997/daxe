/** TAN-11213：账号接力服务/目录工具的统一错误类型。 */
export type AccountRelayErrorStatus = 400 | 404 | 409;

export type AccountRelayErrorCode =
  | 'VALIDATION_ERROR'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'AGENT_NOT_FOUND'
  | 'TEAM_NOT_FOUND'
  | 'CANDIDATE_NOT_FOUND'
  | 'CANDIDATE_TEAM_MISMATCH'
  | 'INVALID_PATH'
  | 'PATH_ESCAPE'
  | 'PATH_CONFLICT'
  | 'SESSION_LINK_CONFLICT';

/**
 * 错误信息必须是静态、可展示的文案；不得包含用户原文、Token 或完整凭据。
 * 路由层仍会用 redactSecrets 兜底。
 */
export class AccountRelayError extends Error {
  readonly code: AccountRelayErrorCode;
  readonly status: AccountRelayErrorStatus;

  constructor(code: AccountRelayErrorCode, message: string, status: AccountRelayErrorStatus = 400) {
    super(message);
    this.name = 'AccountRelayError';
    this.code = code;
    this.status = status;
  }
}
