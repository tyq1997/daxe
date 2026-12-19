/**
 * TAN-11053 返修：经设备反向隧道访问「设备本机」模型端点的协议。
 *
 * 关键约束：baseUrl 中的回环地址属于发起请求的设备，不属于服务端所在主机。
 * 服务端只把请求交给对应设备的隧道，由设备端在其本机发起到 127.0.0.1 的请求。
 */

export interface ModelProxyRequest {
  type: 'model.request';
  requestId: string;
  method: string;
  /** 设备本机完整 URL（服务端已校验只允许回环/显式可信主机）。 */
  url: string;
  headers: Record<string, string>;
  body?: string;
}

export interface ModelProxyResponse {
  type: 'model.response';
  requestId: string;
  status: number;
  headers: Record<string, string>;
}

/** data 为 base64，避免二进制/多行文本在 JSON 帧中被破坏。 */
export interface ModelProxyChunk {
  type: 'model.chunk';
  requestId: string;
  data: string;
}

export interface ModelProxyEnd {
  type: 'model.end';
  requestId: string;
  error?: string;
}

export type ModelProxyMessage = ModelProxyResponse | ModelProxyChunk | ModelProxyEnd;

export function isModelProxyMessage(value: unknown): value is ModelProxyMessage {
  if (!value || typeof value !== 'object') return false;
  const type = (value as { type?: unknown }).type;
  return (
    type === 'model.response' || type === 'model.chunk' || type === 'model.end'
  );
}
