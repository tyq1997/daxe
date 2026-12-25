import { appError } from '../../http/errors.ts';

/** 与 StudioScreenshotRectSchema 的宽高上限一致。 */
export const STUDIO_PNG_MAX_DIMENSION = 16_384;
/** 单张 PNG 资产上限：临时截图不应成为磁盘/内存放大器。 */
export const STUDIO_SCREENSHOT_MAX_BYTES = 32 * 1024 * 1024;

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10] as const;

/** 校验 PNG 签名/IHDR 并返回尺寸；非法图片直接抛 VALIDATION_ERROR。 */
export function readStudioPngSize(png: Buffer): { width: number; height: number } {
  if (!Buffer.isBuffer(png) || png.length < 24) {
    throw appError('VALIDATION_ERROR', '截图必须是完整的 PNG 图片');
  }
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (png[i] !== PNG_SIGNATURE[i]) {
      throw appError('VALIDATION_ERROR', '截图不是有效的 PNG 图片');
    }
  }
  if (png.readUInt32BE(8) !== 13 || png.toString('ascii', 12, 16) !== 'IHDR') {
    throw appError('VALIDATION_ERROR', '截图 PNG 缺少 IHDR');
  }
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width > STUDIO_PNG_MAX_DIMENSION ||
    height > STUDIO_PNG_MAX_DIMENSION
  ) {
    throw appError('VALIDATION_ERROR', `截图 PNG 尺寸无效或超过 ${STUDIO_PNG_MAX_DIMENSION}px`);
  }
  return { width, height };
}
