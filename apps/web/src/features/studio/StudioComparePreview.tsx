import type { ReactElement, ReactNode } from 'react';

export type StudioCompareMode = 'live' | 'side-by-side' | 'slider';

export interface StudioComparePreviewProps {
  mode: StudioCompareMode;
  baselineUrl: string | null;
  sliderPercent: number;
  onSliderPercentChange: (value: number) => void;
  children: ReactNode;
}

/**
 * TAN-11270：修改前后视觉对比容器。
 * - live：直接渲染实时预览；
 * - side-by-side：左侧修改前基线截图（S5 截图）+ 右侧实时预览；
 * - slider：实时预览下方叠加基线截图，按 clip-path 裁剪并支持拖动滑块。
 */
export function StudioComparePreview({
  mode,
  baselineUrl,
  sliderPercent,
  onSliderPercentChange,
  children,
}: StudioComparePreviewProps): ReactElement {
  if (mode === 'live' || !baselineUrl) {
    return <>{children}</>;
  }

  if (mode === 'side-by-side') {
    return (
      <div className="st-compare-side" data-testid="studio-compare-side">
        <div className="st-compare-pane st-compare-pane--before">
          <span className="st-compare-badge">修改前 · 基线截图</span>
          <div className="st-compare-image-wrap">
            <img
              className="st-compare-image"
              data-testid="studio-compare-before-image"
              src={baselineUrl}
              alt="AI 修改前的预览基线截图"
              draggable={false}
            />
          </div>
        </div>
        <div className="st-compare-pane st-compare-pane--after">
          <span className="st-compare-badge st-compare-badge--after">修改后 · 实时预览</span>
          <div className="st-compare-live">{children}</div>
        </div>
      </div>
    );
  }

  const clamped = Math.max(0, Math.min(100, sliderPercent));
  return (
    <div className="st-compare-slider" data-testid="studio-compare-slider">
      <div className="st-compare-slider__live">{children}</div>
      <img
        className="st-compare-image st-compare-slider__before"
        data-testid="studio-compare-before-image"
        src={baselineUrl}
        alt="AI 修改前的预览基线截图"
        draggable={false}
        style={{ clipPath: `inset(0 ${100 - clamped}% 0 0)` }}
      />
      <span className="st-compare-badge st-compare-badge--left">修改前</span>
      <span className="st-compare-badge st-compare-badge--right">修改后 · 实时</span>
      <div className="st-compare-slider__divider" style={{ left: `${clamped}%` }} aria-hidden="true" />
      <div className="st-compare-slider__control">
        <span className="st-compare-slider__label">拖动对比</span>
        <input
          type="range"
          min={0}
          max={100}
          step={1}
          value={clamped}
          data-testid="studio-compare-slider-range"
          aria-label="拖动滑块对比修改前后"
          onChange={(event) => onSliderPercentChange(Number(event.target.value))}
        />
        <span className="mono st-compare-slider__value">{clamped}%</span>
      </div>
    </div>
  );
}
