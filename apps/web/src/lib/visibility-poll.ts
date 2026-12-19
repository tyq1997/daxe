/**
 * 全局可见性感知轮询控制器（TAN-11220）。
 *
 * 页面隐藏时暂停轮询（可选 `hiddenIntervalMs` 低频保活），回到可见时先经过
 * `resumeCooldownMs` + 随机抖动再刷新一次，避免多个模块切回前台时同一毫秒齐发请求。
 * 同一个轮询器始终单飞：上一次异步任务没有结束，下一次 tick / 外部触发都会跳过。
 */
import { useEffect, useMemo, useRef } from 'react';

export const DEFAULT_RESUME_COOLDOWN_MS = 3_000;
export const RESUME_JITTER_MIN_MS = 100;
export const RESUME_JITTER_MAX_MS = 400;

/** 只依赖浏览器 document 的可见性接口，测试可注入假实现。 */
export interface VisibilityDocument {
  readonly hidden: boolean;
  addEventListener(type: 'visibilitychange', listener: () => void): void;
  removeEventListener(type: 'visibilitychange', listener: () => void): void;
}

export interface VisibilityPollerOptions {
  /** 可见时的轮询间隔；<= 0 表示只做事件触发，不定时轮询。 */
  intervalMs: number;
  /** 隐藏时的低频保活间隔；不传或 <= 0 表示隐藏期间完全暂停。 */
  hiddenIntervalMs?: number;
  /** 从隐藏回到可见后的冷却时间，默认 3000ms；另加 100～400ms 随机抖动。 */
  resumeCooldownMs?: number;
  /** 回到可见时是否立即补一次刷新，默认 true。 */
  runOnResume?: boolean;
  /** start() 时是否立即执行一次，默认 true。 */
  runOnStart?: boolean;
  /** 测试注入：随机源，返回 [0, 1)。 */
  random?: () => number;
  /** 测试注入：document 实现；不传时使用全局 document。 */
  document?: VisibilityDocument | null;
}

export interface VisibilityPoller {
  /** 开始监听可见性并调度轮询；重复调用无副作用。 */
  start(): void;
  /** 停止轮询并移除监听，可再次 start()。 */
  stop(): void;
  /** 永久停止并清理全部监听器与定时器。 */
  destroy(): void;
  /** 立即刷新（用于用户操作后的显式刷新），仍受隐藏与单飞约束。 */
  refresh(): void;
  /** 合并外部事件/焦点触发的刷新，经冷却与抖动后执行一次。 */
  request(): void;
  /** 动态调整轮询间隔（例如空闲退避 / 有待审批项时恢复快轮询）。 */
  setIntervalMs(intervalMs: number): void;
  /** 当前是否处于 start() 后且未停止。 */
  isRunning(): boolean;
  /** 当前是否有异步刷新在执行。 */
  isInFlight(): boolean;
}

function normalizeInterval(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function normalizeCooldown(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

export function createVisibilityPoller(
  fn: () => void | Promise<unknown>,
  options: VisibilityPollerOptions,
): VisibilityPoller {
  const targetDocument =
    options.document === undefined
      ? typeof document === 'undefined'
        ? null
        : (document as unknown as VisibilityDocument)
      : options.document;
  const random = options.random ?? Math.random;
  const runOnResume = options.runOnResume !== false;
  const runOnStart = options.runOnStart !== false;
  const resumeCooldownMs =
    options.resumeCooldownMs === undefined
      ? DEFAULT_RESUME_COOLDOWN_MS
      : normalizeCooldown(options.resumeCooldownMs);
  const hiddenInterval = normalizeInterval(options.hiddenIntervalMs);

  let intervalMs = normalizeInterval(options.intervalMs);
  let started = false;
  let destroyed = false;
  let hidden = targetDocument?.hidden === true;
  let periodicTimer: ReturnType<typeof setInterval> | null = null;
  let wakeTimer: ReturnType<typeof setTimeout> | null = null;
  let inFlight: Promise<void> | null = null;
  let visibilityListenerAttached = false;

  const isHidden = (): boolean => targetDocument?.hidden === true;

  function clearPeriodicTimer(): void {
    if (periodicTimer !== null) {
      clearInterval(periodicTimer);
      periodicTimer = null;
    }
  }

  function clearWakeTimer(): void {
    if (wakeTimer !== null) {
      clearTimeout(wakeTimer);
      wakeTimer = null;
    }
  }

  function jitterMs(): number {
    const raw = random();
    const ratio = Number.isFinite(raw) ? Math.min(0.999999, Math.max(0, raw)) : 0;
    return RESUME_JITTER_MIN_MS + Math.floor(ratio * (RESUME_JITTER_MAX_MS - RESUME_JITTER_MIN_MS + 1));
  }

  function run(allowHidden = false): void {
    if (destroyed || !started || inFlight) return;
    if (!allowHidden && isHidden()) return;
    let result: void | Promise<unknown>;
    try {
      result = fn();
    } catch {
      // 轮询失败不能让调度器停止；下一轮继续尝试。
      return;
    }
    if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
      const pending: Promise<void> = Promise.resolve(result)
        .then(
          () => undefined,
          () => undefined,
        )
        .finally(() => {
          if (inFlight === pending) inFlight = null;
        });
      inFlight = pending;
    }
  }

  function schedulePeriodic(): void {
    clearPeriodicTimer();
    if (destroyed || !started) return;
    const delay = hidden ? hiddenInterval : intervalMs;
    if (delay <= 0) return;
    periodicTimer = setInterval(() => {
      if (destroyed || !started) return;
      const nextHidden = isHidden();
      if (nextHidden !== hidden) {
        handleVisibilityChange();
        return;
      }
      if (hidden) {
        if (hiddenInterval > 0) run(true);
        return;
      }
      run();
    }, delay);
  }

  function scheduleWake(): void {
    if (destroyed || !started || wakeTimer !== null) return;
    clearPeriodicTimer();
    wakeTimer = setTimeout(
      () => {
        wakeTimer = null;
        if (destroyed || !started) return;
        if (isHidden()) {
          hidden = true;
          if (hiddenInterval > 0) schedulePeriodic();
          return;
        }
        hidden = false;
        run();
        schedulePeriodic();
      },
      resumeCooldownMs + jitterMs(),
    );
  }

  function handleVisibilityChange(): void {
    if (destroyed || !started) return;
    const nextHidden = isHidden();
    if (nextHidden === hidden) return;
    hidden = nextHidden;
    clearWakeTimer();
    clearPeriodicTimer();
    if (hidden) {
      if (hiddenInterval > 0) schedulePeriodic();
      return;
    }
    if (runOnResume) scheduleWake();
    else schedulePeriodic();
  }

  const poller: VisibilityPoller = {
    start(): void {
      if (started || destroyed) return;
      started = true;
      hidden = isHidden();
      if (targetDocument && !visibilityListenerAttached) {
        targetDocument.addEventListener('visibilitychange', handleVisibilityChange);
        visibilityListenerAttached = true;
      }
      if (hidden) {
        if (hiddenInterval > 0) schedulePeriodic();
        return;
      }
      if (runOnStart) run();
      schedulePeriodic();
    },
    stop(): void {
      if (!started && !visibilityListenerAttached) {
        clearPeriodicTimer();
        clearWakeTimer();
        return;
      }
      started = false;
      clearPeriodicTimer();
      clearWakeTimer();
      if (targetDocument && visibilityListenerAttached) {
        targetDocument.removeEventListener('visibilitychange', handleVisibilityChange);
        visibilityListenerAttached = false;
      }
    },
    destroy(): void {
      poller.stop();
      destroyed = true;
    },
    refresh(): void {
      if (destroyed || !started) return;
      if (isHidden() !== hidden) handleVisibilityChange();
      if (isHidden()) return;
      clearWakeTimer();
      run();
      schedulePeriodic();
    },
    request(): void {
      if (destroyed || !started) return;
      if (isHidden() !== hidden) handleVisibilityChange();
      if (isHidden()) return;
      scheduleWake();
    },
    setIntervalMs(next: number): void {
      intervalMs = normalizeInterval(next);
      if (destroyed || !started) return;
      if (isHidden() !== hidden) handleVisibilityChange();
      if (hidden || wakeTimer !== null) return;
      schedulePeriodic();
    },
    isRunning(): boolean {
      return started && !destroyed;
    },
    isInFlight(): boolean {
      return inFlight !== null;
    },
  };

  return poller;
}

export interface VisibilityIntervalHandle {
  refresh(): void;
  request(): void;
  setIntervalMs(intervalMs: number): void;
  isActive(): boolean;
}

export interface UseVisibilityIntervalOptions extends Omit<VisibilityPollerOptions, 'intervalMs'> {
  /** 是否启用轮询；默认 intervalMs 为正数时启用。 */
  enabled?: boolean;
}

/**
 * React 版可见性感知轮询：
 * - `intervalMs` 为 0 / false / null 或 `enabled: false` 时不启动；
 * - 回调通过 ref 读取最新闭包，避免每次渲染重建定时器；
 * - 返回稳定句柄，可 request()（合并事件触发）、refresh()（立即刷新）或动态 setIntervalMs()。
 */
export function useVisibilityInterval(
  callback: () => void | Promise<unknown>,
  intervalMs: number | null | false | undefined,
  options: UseVisibilityIntervalOptions = {},
): VisibilityIntervalHandle {
  const callbackRef = useRef(callback);
  callbackRef.current = callback;
  const pollerRef = useRef<VisibilityPoller | null>(null);
  const intervalRef = useRef(0);
  const active =
    options.enabled !== false &&
    typeof intervalMs === 'number' &&
    Number.isFinite(intervalMs) &&
    intervalMs > 0;
  if (active) intervalRef.current = intervalMs as number;

  const {
    hiddenIntervalMs,
    resumeCooldownMs,
    runOnResume,
    runOnStart,
    random,
    document: targetDocument,
  } = options;

  useEffect(() => {
    if (!active) return;
    const poller = createVisibilityPoller(() => callbackRef.current(), {
      intervalMs: intervalRef.current,
      ...(hiddenIntervalMs === undefined ? {} : { hiddenIntervalMs }),
      ...(resumeCooldownMs === undefined ? {} : { resumeCooldownMs }),
      ...(runOnResume === undefined ? {} : { runOnResume }),
      ...(runOnStart === undefined ? {} : { runOnStart }),
      ...(random === undefined ? {} : { random }),
      ...(targetDocument === undefined ? {} : { document: targetDocument }),
    });
    pollerRef.current = poller;
    poller.start();
    return () => {
      poller.destroy();
      if (pollerRef.current === poller) pollerRef.current = null;
    };
  }, [active, hiddenIntervalMs, resumeCooldownMs, runOnResume, runOnStart, random, targetDocument]);

  useEffect(() => {
    if (active && typeof intervalMs === 'number') pollerRef.current?.setIntervalMs(intervalMs);
  }, [active, intervalMs]);

  return useMemo<VisibilityIntervalHandle>(
    () => ({
      refresh: () => pollerRef.current?.refresh(),
      request: () => pollerRef.current?.request(),
      setIntervalMs: (next: number) => pollerRef.current?.setIntervalMs(next),
      isActive: () => Boolean(pollerRef.current?.isRunning()),
    }),
    [],
  );
}
