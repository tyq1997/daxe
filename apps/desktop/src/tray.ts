/**
 * 托盘：关闭窗口不退出，托盘菜单可显示主窗口/打开设置/退出。
 */

import {
  Menu,
  Tray,
  nativeImage,
  type App,
  type BrowserWindow,
  type MenuItemConstructorOptions,
} from 'electron';

export interface TrayOptions {
  app: App;
  getWindow: () => BrowserWindow | null;
  showWindow: () => void;
  hideWindow: () => void;
  onCopyMcpAddress: () => void;
  /** 在已加载的页面上切 hash（由 main 用当前窗口 URL 拼，避免跳到错误端口）。 */
  onNavigate: (hash: string) => void;
  onQuit: () => void;
  /** 图标路径（打包后 resources 里的 icon.png）。 */
  iconPath: string;
  isDev?: boolean;
}

export interface TrayHandle {
  tray: Tray;
  destroy: () => void;
}

/** 创建托盘；菜单：显示主窗口 / 设置 / 退出。 */
export function createTray(options: TrayOptions): TrayHandle {
  const image = nativeImage.createFromPath(options.iconPath);
  const tray = new Tray(image.isEmpty() ? nativeImage.createEmpty() : image);
  tray.setToolTip('daxe 多智能体协同工作台');

  const menu: MenuItemConstructorOptions[] = [
    {
      label: '显示主窗口',
      click: () => {
        options.showWindow();
        options.getWindow()?.focus();
      },
    },
    { type: 'separator' },
    {
      label: '模型与密钥设置…',
      click: () => options.onNavigate('#/settings/providers'),
    },
    {
      label: '用量与成本…',
      click: () => options.onNavigate('#/settings/usage'),
    },
    {
      label: '检查更新…',
      click: () => options.onNavigate('#/settings/updates'),
    },
    { label: '复制本机 MCP 地址', click: options.onCopyMcpAddress },
    { type: 'separator' },
    {
      label: '退出 daxe',
      click: () => options.onQuit(),
    },
  ];
  tray.setContextMenu(Menu.buildFromTemplate(menu));
  tray.on('click', () => {
    options.showWindow();
    options.getWindow()?.focus();
  });
  return { tray, destroy: () => tray.destroy() };
}
