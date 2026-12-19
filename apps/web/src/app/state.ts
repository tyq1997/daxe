export type SidebarState = 'expanded' | 'collapsed';
export type ThemeState = 'dark' | 'light';

export const SIDEBAR_STORAGE_KEY = 'daex.shell.sidebar';
export const THEME_STORAGE_KEY = 'daex.shell.theme.v2';

type ReadableStorage = Pick<Storage, 'getItem'>;
type WritableStorage = Pick<Storage, 'setItem'>;

export function loadSidebar(storage: ReadableStorage): SidebarState {
  return storage.getItem(SIDEBAR_STORAGE_KEY) === 'collapsed' ? 'collapsed' : 'expanded';
}

export function saveSidebar(storage: WritableStorage, state: SidebarState): void {
  storage.setItem(SIDEBAR_STORAGE_KEY, state);
}

export function loadTheme(storage: ReadableStorage): ThemeState {
  return storage.getItem(THEME_STORAGE_KEY) === 'dark' ? 'dark' : 'light';
}

export function saveTheme(storage: WritableStorage, state: ThemeState): void {
  storage.setItem(THEME_STORAGE_KEY, state);
}

export function toggleSidebar(state: SidebarState): SidebarState {
  return state === 'expanded' ? 'collapsed' : 'expanded';
}

export function toggleTheme(state: ThemeState): ThemeState {
  return state === 'dark' ? 'light' : 'dark';
}
