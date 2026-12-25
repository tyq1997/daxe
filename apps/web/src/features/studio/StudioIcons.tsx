import type { ReactElement } from 'react';

export interface StudioIconProps {
  className?: string;
  size?: number;
}

/**
 * 鼠标指针图标（用于 Studio 元素「点选」按钮、选中元素 Chip 与批注定位）。
 */
export function StudioMousePointerIcon({
  className,
  size = 13,
}: StudioIconProps): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-testid="studio-cursor-icon"
      className={className ? `st-inline-icon ${className}` : 'st-inline-icon'}
    >
      <path d="M3.2 2.4 13 6.8 8.3 8.4 6.7 13.1 3.2 2.4Z" />
      <path d="M8.6 8.7 12.6 12.7" />
    </svg>
  );
}

/** 加号图标（首页「新建项目」入口）。 */
export function StudioPlusIcon({ className, size = 20 }: StudioIconProps): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className ? `st-inline-icon ${className}` : 'st-inline-icon'}
    >
      <path d="M10 4.25v11.5" />
      <path d="M4.25 10h11.5" />
    </svg>
  );
}

/** 文件夹图标（首页「我的项目」入口）。 */
export function StudioFolderIcon({ className, size = 20 }: StudioIconProps): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className ? `st-inline-icon ${className}` : 'st-inline-icon'}
    >
      <path d="M2.75 6.25A1.75 1.75 0 0 1 4.5 4.5h3.3l1.65 1.75h6.05a1.75 1.75 0 0 1 1.75 1.75v6.25A1.75 1.75 0 0 1 15.5 16h-11a1.75 1.75 0 0 1-1.75-1.75V6.25Z" />
    </svg>
  );
}

/** 模板网格图标（首页「我的模板」入口）。 */
export function StudioTemplatesIcon({ className, size = 20 }: StudioIconProps): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className ? `st-inline-icon ${className}` : 'st-inline-icon'}
    >
      <rect x="3" y="3.25" width="6" height="6" rx="1.4" />
      <rect x="11" y="3.25" width="6" height="6" rx="1.4" />
      <rect x="3" y="11" width="6" height="5.75" rx="1.4" />
      <rect x="11" y="11" width="6" height="5.75" rx="1.4" />
    </svg>
  );
}
