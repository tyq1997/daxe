/**
 * 窗口状态记忆：保存 bounds/maximized，恢复时校验是否仍在某个显示器内。
 *
 * 纯函数，便于单测（不 import electron）。
 */

export interface WindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowState {
  bounds: WindowBounds;
  maximized: boolean;
}

export interface DisplayLike {
  bounds: WindowBounds;
}

export const DEFAULT_WINDOW: WindowState = {
  bounds: { x: 120, y: 80, width: 1280, height: 800 },
  maximized: false,
};

export const MIN_WIDTH = 960;
export const MIN_HEIGHT = 640;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** 解析持久化 JSON；坏数据/旧版本一律回退默认，不抛错。 */
export function parseWindowState(raw: string | null | undefined): WindowState {
  if (!raw) return { ...DEFAULT_WINDOW, bounds: { ...DEFAULT_WINDOW.bounds } };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ...DEFAULT_WINDOW, bounds: { ...DEFAULT_WINDOW.bounds } };
  }
  const record = (parsed ?? {}) as { bounds?: unknown; maximized?: unknown };
  const bounds = (record.bounds ?? {}) as Record<string, unknown>;
  if (
    !isFiniteNumber(bounds['x']) ||
    !isFiniteNumber(bounds['y']) ||
    !isFiniteNumber(bounds['width']) ||
    !isFiniteNumber(bounds['height'])
  ) {
    return { ...DEFAULT_WINDOW, bounds: { ...DEFAULT_WINDOW.bounds } };
  }
  return {
    bounds: {
      x: Math.round(bounds['x']),
      y: Math.round(bounds['y']),
      width: Math.max(MIN_WIDTH, Math.round(bounds['width'])),
      height: Math.max(MIN_HEIGHT, Math.round(bounds['height'])),
    },
    maximized: record.maximized === true,
  };
}

/** 窗口是否与任一显示器有足够重叠（避免恢复到已拔掉的显示器）。 */
export function isVisibleOnAnyDisplay(bounds: WindowBounds, displays: DisplayLike[]): boolean {
  return displays.some((display) => {
    const overlapX = Math.max(
      0,
      Math.min(bounds.x + bounds.width, display.bounds.x + display.bounds.width) -
        Math.max(bounds.x, display.bounds.x),
    );
    const overlapY = Math.max(
      0,
      Math.min(bounds.y + bounds.height, display.bounds.y + display.bounds.height) -
        Math.max(bounds.y, display.bounds.y),
    );
    return overlapX >= 80 && overlapY >= 40;
  });
}

/** 恢复窗口：不可见时回落到主显示器居中，保证用户还能找到窗口。 */
export function restoreWindowState(saved: WindowState, displays: DisplayLike[]): WindowState {
  if (displays.length === 0) return saved;
  if (isVisibleOnAnyDisplay(saved.bounds, displays)) return saved;
  const primary = displays[0]!;
  const width = Math.min(saved.bounds.width, primary.bounds.width);
  const height = Math.min(saved.bounds.height, primary.bounds.height);
  return {
    bounds: {
      x: Math.round(primary.bounds.x + (primary.bounds.width - width) / 2),
      y: Math.round(primary.bounds.y + (primary.bounds.height - height) / 2),
      width,
      height,
    },
    maximized: saved.maximized,
  };
}

/** 只持久化必要字段，避免把 Electron 的 WebPreferences 等写进去。 */
export function serializeWindowState(state: WindowState): string {
  return JSON.stringify({
    bounds: {
      x: state.bounds.x,
      y: state.bounds.y,
      width: state.bounds.width,
      height: state.bounds.height,
    },
    maximized: state.maximized,
  });
}
