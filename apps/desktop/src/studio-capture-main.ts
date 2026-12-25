/**
 * TAN-11267：主进程侧原生区域截图实现。
 *
 * 只依赖传入的 BrowserWindow，不直接 import Electron 运行时，便于 Electron
 * 冒烟脚本复用同一套边界校验与 capturePage 调用。
 */

import type { BrowserWindow } from 'electron';
import {
  readPngDimensions,
  StudioCaptureError,
  validateStudioCaptureRect,
  type StudioCaptureFrame,
  type StudioCaptureRectResult,
} from './studio-capture.ts';

export async function captureStudioRectFromWindow(
  window: BrowserWindow | null,
  input: unknown,
): Promise<StudioCaptureFrame> {
  if (!window || window.isDestroyed() || window.webContents.isDestroyed()) {
    throw new StudioCaptureError('WINDOW_UNAVAILABLE', '桌面主窗口不可用');
  }
  if (!window.isVisible() || window.isMinimized()) {
    throw new StudioCaptureError('WINDOW_UNAVAILABLE', '桌面主窗口当前不可见');
  }
  const [viewportWidth = 0, viewportHeight = 0] = window.getContentSize();
  const rect = validateStudioCaptureRect(input, { width: viewportWidth, height: viewportHeight });
  let image: Electron.NativeImage;
  try {
    image = await window.webContents.capturePage(rect);
  } catch (error) {
    throw new StudioCaptureError('CAPTURE_FAILED', `原生截图失败：${(error as Error).message}`);
  }
  if (image.isEmpty()) {
    throw new StudioCaptureError('CAPTURE_FAILED', '原生截图为空（主窗口可能尚未完成绘制）');
  }
  const png = image.toPNG();
  const { width, height } = readPngDimensions(png);
  return { png, width, height, rect };
}

export function toStudioCaptureResult(frame: StudioCaptureFrame): StudioCaptureRectResult {
  return {
    mimeType: 'image/png',
    base64: frame.png.toString('base64'),
    width: frame.width,
    height: frame.height,
    rect: frame.rect,
  };
}
