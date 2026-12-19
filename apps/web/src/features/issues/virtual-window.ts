import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';

export interface VirtualWindowItem {
  index: number;
  start: number;
  size: number;
}

export interface VirtualWindowSlice {
  items: VirtualWindowItem[];
  totalSize: number;
  startIndex: number;
  endIndex: number;
}

const EMPTY_SLICE: VirtualWindowSlice = {
  items: [],
  totalSize: 0,
  startIndex: 0,
  endIndex: 0,
};

/**
 * 轻量固定行高窗口计算（TAN-11222）。
 *
 * 给定每行高度、滚动位置与视口高度，返回可视区上下 overscan 行。
 * 前缀和在一次循环内完成，再用二分查找定位首尾可见行，避免为上万行创建
 * 虚拟节点或引入重型虚拟滚动依赖。分组头与事项行可以有不同的固定高度。
 */
export function computeVirtualWindow(
  rowHeights: readonly number[],
  scrollTop: number,
  viewportHeight: number,
  overscan: number,
): VirtualWindowSlice {
  const count = rowHeights.length;
  if (count === 0) return EMPTY_SLICE;

  const starts = new Array<number>(count);
  let totalSize = 0;
  for (let index = 0; index < count; index += 1) {
    starts[index] = totalSize;
    totalSize += Math.max(0, rowHeights[index] ?? 0);
  }

  const viewport = Math.max(0, viewportHeight);
  const maxScroll = Math.max(0, totalSize - viewport);
  const top = Math.min(Math.max(0, scrollTop), maxScroll);
  const bottom = top + viewport;

  // 第一个底边越过视口顶边的行。
  let low = 0;
  let high = count;
  while (low < high) {
    const middle = (low + high) >> 1;
    const size = Math.max(0, rowHeights[middle] ?? 0);
    if (starts[middle]! + size <= top) low = middle + 1;
    else high = middle;
  }
  const firstVisible = Math.min(low, count - 1);

  // 最后一个顶边仍在视口底边之上的行。
  low = firstVisible;
  high = count;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (starts[middle]! < bottom) low = middle + 1;
    else high = middle;
  }
  const lastVisible = Math.max(firstVisible, low - 1);

  const safeOverscan = Math.max(0, Math.floor(overscan));
  const startIndex = Math.max(0, firstVisible - safeOverscan);
  const endIndex = Math.min(count, lastVisible + safeOverscan + 1);
  const items: VirtualWindowItem[] = [];
  for (let index = startIndex; index < endIndex; index += 1) {
    items.push({
      index,
      start: starts[index]!,
      size: Math.max(0, rowHeights[index] ?? 0),
    });
  }
  return { items, totalSize, startIndex, endIndex };
}

export interface UseVirtualWindowOptions {
  rowHeights: readonly number[];
  enabled: boolean;
  overscan?: number;
  fallbackViewportHeight?: number;
}

export interface VirtualWindowController extends VirtualWindowSlice {
  /** 把某一行滚入视口（auto 只做最小滚动），并同步窗口状态。 */
  scrollToIndex(index: number, align?: 'auto' | 'start' | 'end'): void;
}

/**
 * 自研极简虚拟滚动：只监听滚动容器的 scroll 与尺寸变化，窗口大小固定为
 * 「可视行 + overscan」。无 ResizeObserver/jsdom 环境退化为 600px 视口估算，
 * 便于单测在无布局引擎下仍能得到确定的挂载行数。
 */
export function useVirtualWindow(
  scrollRef: RefObject<HTMLElement | null>,
  { rowHeights, enabled, overscan = 15, fallbackViewportHeight = 600 }: UseVirtualWindowOptions,
): VirtualWindowController {
  const [viewportHeight, setViewportHeight] = useState(fallbackViewportHeight);
  const [scrollTop, setScrollTop] = useState(0);
  const heightsRef = useRef(rowHeights);
  heightsRef.current = rowHeights;
  const count = rowHeights.length;

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const read = (): void => {
      const rectHeight =
        typeof element.getBoundingClientRect === 'function'
          ? element.getBoundingClientRect().height
          : 0;
      const measured = element.clientHeight || rectHeight || fallbackViewportHeight;
      const nextViewport = Math.max(1, Math.round(measured));
      setViewportHeight((previous) => (previous === nextViewport ? previous : nextViewport));
      setScrollTop((previous) => (previous === element.scrollTop ? previous : element.scrollTop));
    };
    read();
    if (!enabled) return;
    element.addEventListener('scroll', read, { passive: true });
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(read);
      observer.observe(element);
    }
    return () => {
      element.removeEventListener('scroll', read);
      observer?.disconnect();
    };
  }, [enabled, count, fallbackViewportHeight, scrollRef]);

  const slice = useMemo(
    () => computeVirtualWindow(rowHeights, scrollTop, viewportHeight, overscan),
    [rowHeights, scrollTop, viewportHeight, overscan],
  );

  const scrollToIndex = useCallback(
    (index: number, align: 'auto' | 'start' | 'end' = 'auto'): void => {
      const element = scrollRef.current;
      const heights = heightsRef.current;
      if (!element || index < 0 || index >= heights.length) return;
      let start = 0;
      for (let cursor = 0; cursor < index; cursor += 1) {
        start += Math.max(0, heights[cursor] ?? 0);
      }
      const size = Math.max(0, heights[index] ?? 0);
      let totalSize = start + size;
      for (let cursor = index + 1; cursor < heights.length; cursor += 1) {
        totalSize += Math.max(0, heights[cursor] ?? 0);
      }
      const rectHeight =
        typeof element.getBoundingClientRect === 'function'
          ? element.getBoundingClientRect().height
          : 0;
      const viewport = Math.max(1, element.clientHeight || rectHeight || fallbackViewportHeight);
      const maxScroll = Math.max(0, totalSize - viewport);
      let next = element.scrollTop;
      if (align === 'start') next = start;
      else if (align === 'end') next = start + size - viewport;
      else if (start < next) next = start;
      else if (start + size > next + viewport) next = start + size - viewport;
      next = Math.min(Math.max(0, next), maxScroll);
      if (next !== element.scrollTop) element.scrollTop = next;
      setScrollTop((previous) => (previous === next ? previous : next));
    },
    [fallbackViewportHeight, scrollRef],
  );

  return { ...slice, scrollToIndex };
}
