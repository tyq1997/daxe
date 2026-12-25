import assert from 'node:assert/strict';
import test from 'node:test';
import {
  readPngDimensions,
  StudioCaptureError,
  STUDIO_CAPTURE_MAX_DIMENSION,
  validateStudioCaptureRect,
} from './studio-capture.ts';

const viewport = { width: 1280, height: 800 };

function rejectsWith(input: unknown, code: string, vp = viewport): void {
  assert.throws(
    () => validateStudioCaptureRect(input, vp),
    (error: unknown) => error instanceof StudioCaptureError && error.code === code,
  );
}

test('TAN-11267 合法矩形：整视口与预览区局部裁剪原样通过', () => {
  assert.deepEqual(validateStudioCaptureRect({ x: 0, y: 0, width: 1280, height: 800 }, viewport), {
    x: 0,
    y: 0,
    width: 1280,
    height: 800,
  });
  assert.deepEqual(validateStudioCaptureRect({ x: 700, y: 120, width: 520, height: 640 }, viewport), {
    x: 700,
    y: 120,
    width: 520,
    height: 640,
  });
  // 恰好到视口右/下边缘是合法的。
  assert.deepEqual(validateStudioCaptureRect({ x: 1200, y: 700, width: 80, height: 100 }, viewport), {
    x: 1200,
    y: 700,
    width: 80,
    height: 100,
  });
});

test('TAN-11267 小数 boundingBox 向外取整，覆盖元素完整像素', () => {
  assert.deepEqual(validateStudioCaptureRect({ x: 10.4, y: 20.6, width: 100.2, height: 50.3 }, viewport), {
    x: 10,
    y: 20,
    width: 101,
    height: 51,
  });
});

test('TAN-11267 越界矩形（主窗口视口外/触碰外沿）被安全拦截', () => {
  rejectsWith({ x: 1200, y: 0, width: 81, height: 100 }, 'OUT_OF_BOUNDS');
  rejectsWith({ x: 0, y: 750, width: 100, height: 51 }, 'OUT_OF_BOUNDS');
  rejectsWith({ x: 1280, y: 0, width: 1, height: 1 }, 'OUT_OF_BOUNDS');
  rejectsWith({ x: 1920, y: 0, width: 100, height: 100 }, 'OUT_OF_BOUNDS'); // 主窗口外桌面
  rejectsWith({ x: 10, y: 10, width: 1271, height: 10 }, 'OUT_OF_BOUNDS');
});

test('TAN-11267 负数/零宽高/非数字/超大矩形全部拒绝', () => {
  rejectsWith({ x: -1, y: 0, width: 10, height: 10 }, 'INVALID_RECT');
  rejectsWith({ x: 0, y: -1, width: 10, height: 10 }, 'INVALID_RECT');
  rejectsWith({ x: 0, y: 0, width: 0, height: 10 }, 'INVALID_RECT');
  rejectsWith({ x: 0, y: 0, width: 10, height: 0 }, 'INVALID_RECT');
  rejectsWith({ x: 0, y: 0, width: -10, height: 10 }, 'INVALID_RECT');
  rejectsWith({ x: Number.NaN, y: 0, width: 10, height: 10 }, 'INVALID_RECT');
  rejectsWith({ x: 0, y: 0, width: Number.POSITIVE_INFINITY, height: 10 }, 'INVALID_RECT');
  rejectsWith({ x: '0', y: 0, width: 10, height: 10 }, 'INVALID_RECT');
  rejectsWith({ x: 0, y: 0, width: 10 }, 'INVALID_RECT');
  rejectsWith(null, 'INVALID_RECT');
  rejectsWith([], 'INVALID_RECT');
  rejectsWith({ x: 0, y: 0, width: STUDIO_CAPTURE_MAX_DIMENSION + 1, height: 10 }, 'TOO_LARGE');
  rejectsWith({ x: 0, y: 0, width: 10, height: STUDIO_CAPTURE_MAX_DIMENSION + 1 }, 'TOO_LARGE');
  // 窗口视口本身异常（最小化/销毁时可能为 0）时也拒绝。
  rejectsWith({ x: 0, y: 0, width: 10, height: 10 }, 'WINDOW_UNAVAILABLE', { width: 0, height: 800 });
  rejectsWith({ x: 0, y: 0, width: 10, height: 10 }, 'WINDOW_UNAVAILABLE', { width: 1280, height: Number.NaN });
});

test('TAN-11267 截图返回值必须是带 IHDR 的完整 PNG', () => {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
    'base64',
  );
  assert.deepEqual(readPngDimensions(png), { width: 1, height: 1 });
  assert.throws(() => readPngDimensions(png.subarray(0, 16)), StudioCaptureError);
  const bad = Buffer.from(png);
  bad[1] = 0;
  assert.throws(() => readPngDimensions(bad), StudioCaptureError);
});
