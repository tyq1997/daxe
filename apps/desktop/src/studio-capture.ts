/**
 * TAN-11267：Studio 预览原生区域截图的纯校验工具。
 *
 * 真正截图在 main.ts 中用 `webContents.capturePage(rect)` 完成；这里只放
 * 可在 Node（不启动 Electron）下单测的边界校验与 PNG 元数据解析。
 */

export const STUDIO_CAPTURE_CHANNEL = 'daex:studio-capture-rect';
/** 与 @daex/studio-core 的 StudioScreenshotRectSchema 上限保持一致。 */
export const STUDIO_CAPTURE_MAX_DIMENSION = 16_384;

export interface StudioCaptureRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type StudioCaptureRectInput = StudioCaptureRect;

export interface StudioCaptureViewport {
  width: number;
  height: number;
}

export type StudioCaptureErrorCode =
  | 'INVALID_RECT'
  | 'OUT_OF_BOUNDS'
  | 'TOO_LARGE'
  | 'WINDOW_UNAVAILABLE'
  | 'CAPTURE_FAILED';

export class StudioCaptureError extends Error {
  readonly code: StudioCaptureErrorCode;

  constructor(code: StudioCaptureErrorCode, message: string) {
    super(message);
    this.name = 'StudioCaptureError';
    this.code = code;
  }
}

export interface StudioCaptureRectResult {
  mimeType: 'image/png';
  /** PNG 字节的标准 Base64；渲染进程可直接 POST 给临时截图资产接口。 */
  base64: string;
  /** 实际 PNG 像素尺寸（可能因系统缩放倍率大于请求的逻辑像素矩形）。 */
  width: number;
  height: number;
  /** 校验/取整后真正传给 capturePage 的矩形（DIP / 视口坐标）。 */
  rect: StudioCaptureRect;
}

/** 主进程内部的原生截帧（Buffer 不经过 IPC 结构化克隆）。 */
export interface StudioCaptureFrame {
  png: Buffer;
  width: number;
  height: number;
  rect: StudioCaptureRect;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function numberField(record: Record<string, unknown>, key: 'x' | 'y' | 'width' | 'height'): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new StudioCaptureError('INVALID_RECT', `截图矩形 ${key} 必须是有限数字`);
  }
  return value;
}

/**
 * 严格校验来自渲染进程的矩形，并返回可安全交给 capturePage 的整数矩形。
 *
 * - x/y 必须是非负有限数字，width/height 必须是正有限数字；
 * - 不接受字符串、NaN、Infinity、缺失字段或数组；
 * - 每边都不得超过 16384（与核心契约一致）；
 * - 必须完全落在当前主窗口内容区（视口）内，绝不截主窗口外的桌面；
 * - 小数坐标向外取整（floor 左/上、ceil 右/下），避免裁掉元素边缘像素。
 */
export function validateStudioCaptureRect(
  input: unknown,
  viewport: StudioCaptureViewport,
): StudioCaptureRect {
  if (!isRecord(input)) {
    throw new StudioCaptureError('INVALID_RECT', '截图矩形必须是 { x, y, width, height } 对象');
  }
  const x = numberField(input, 'x');
  const y = numberField(input, 'y');
  const width = numberField(input, 'width');
  const height = numberField(input, 'height');
  if (x < 0 || y < 0) throw new StudioCaptureError('INVALID_RECT', '截图矩形 x/y 不能为负数');
  if (width <= 0 || height <= 0) {
    throw new StudioCaptureError('INVALID_RECT', '截图矩形 width/height 必须为正数');
  }
  if (
    width > STUDIO_CAPTURE_MAX_DIMENSION ||
    height > STUDIO_CAPTURE_MAX_DIMENSION ||
    x > STUDIO_CAPTURE_MAX_DIMENSION ||
    y > STUDIO_CAPTURE_MAX_DIMENSION
  ) {
    throw new StudioCaptureError('TOO_LARGE', `截图矩形不能超过 ${STUDIO_CAPTURE_MAX_DIMENSION}px`);
  }
  if (
    !isRecord(viewport) ||
    !Number.isFinite(viewport.width) ||
    !Number.isFinite(viewport.height) ||
    viewport.width <= 0 ||
    viewport.height <= 0
  ) {
    throw new StudioCaptureError('WINDOW_UNAVAILABLE', '主窗口视口尺寸不可用');
  }
  const left = Math.floor(x);
  const top = Math.floor(y);
  const right = Math.ceil(x + width);
  const bottom = Math.ceil(y + height);
  if (right > viewport.width || bottom > viewport.height) {
    throw new StudioCaptureError(
      'OUT_OF_BOUNDS',
      `截图矩形超出主窗口视口 ${Math.floor(viewport.width)}x${Math.floor(viewport.height)}`,
    );
  }
  if (right - left <= 0 || bottom - top <= 0 || right - left > STUDIO_CAPTURE_MAX_DIMENSION || bottom - top > STUDIO_CAPTURE_MAX_DIMENSION) {
    throw new StudioCaptureError('TOO_LARGE', '截图矩形取整后尺寸无效');
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
}

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10] as const;

/** 读取 PNG 的 IHDR 尺寸；非法/截断 PNG 直接拒绝。 */
export function readPngDimensions(png: Uint8Array): { width: number; height: number } {
  if (!(png instanceof Uint8Array) || png.byteLength < 24) {
    throw new StudioCaptureError('CAPTURE_FAILED', '截图结果不是有效 PNG（数据过短）');
  }
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (png[i] !== PNG_SIGNATURE[i]) {
      throw new StudioCaptureError('CAPTURE_FAILED', '截图结果不是有效 PNG（签名不匹配）');
    }
  }
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  // 12..16 是第一个 chunk 的 length+type；IHDR 必须排第一。
  if (view.getUint32(8, false) !== 13 || view.getUint32(12, false) !== 0x49484452) {
    throw new StudioCaptureError('CAPTURE_FAILED', '截图结果缺少 PNG IHDR');
  }
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (!width || !height) {
    throw new StudioCaptureError('CAPTURE_FAILED', '截图结果 PNG 尺寸无效');
  }
  return { width, height };
}
