import { createElement } from 'react';
import { shellIcon, type ShellIcon } from './shell-icons.ts';

/** 使用与侧栏相同的静态几何图标，名称通过类型限定。 */
export function WorkflowSymbol({ name, className = 'workflow-symbol' }: { name: ShellIcon; className?: string }): JSX.Element {
  return createElement('span', {
    className,
    'aria-hidden': true,
    dangerouslySetInnerHTML: { __html: shellIcon(name) },
  });
}
