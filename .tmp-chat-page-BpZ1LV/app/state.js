export const SIDEBAR_STORAGE_KEY = 'daex.shell.sidebar';
export const THEME_STORAGE_KEY = 'daex.shell.theme.v2';
export function loadSidebar(storage) {
    return storage.getItem(SIDEBAR_STORAGE_KEY) === 'collapsed' ? 'collapsed' : 'expanded';
}
export function saveSidebar(storage, state) {
    storage.setItem(SIDEBAR_STORAGE_KEY, state);
}
export function loadTheme(storage) {
    return storage.getItem(THEME_STORAGE_KEY) === 'dark' ? 'dark' : 'light';
}
export function saveTheme(storage, state) {
    storage.setItem(THEME_STORAGE_KEY, state);
}
export function toggleSidebar(state) {
    return state === 'expanded' ? 'collapsed' : 'expanded';
}
export function toggleTheme(state) {
    return state === 'dark' ? 'light' : 'dark';
}
//# sourceMappingURL=state.js.map