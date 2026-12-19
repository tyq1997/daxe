const eventName = 'daex:agents-changed';
const storageKey = 'daex.agents-changed';

export function notifyAgentRegistryWrite(path: string, method: string): void {
  if (typeof window === 'undefined' || method === 'GET' || method === 'HEAD') return;
  const { origin, pathname } = new URL(path, window.location.href);
  if (origin !== window.location.origin || !(
    (method === 'POST' && /^\/api\/agents(?:\/[^/]+\/(?:clone|enabled|probe|health-check))?$/.test(pathname)) ||
    (method === 'PATCH' && /^\/api\/agents\/[^/]+(?:\/sharing)?$/.test(pathname)) ||
    (method === 'DELETE' && /^\/api\/agents\/[^/]+$/.test(pathname)) ||
    ((method === 'PUT' || method === 'DELETE') && /^\/api\/agents\/[^/]+\/teams\/[^/]+$/.test(pathname))
  )) return;
  window.dispatchEvent(new window.Event(eventName));
  try { window.localStorage.setItem(storageKey, `${Date.now()}:${Math.random()}`); } catch { /* Storage can be disabled. */ }
}

export function watchAgentRegistry(refresh: () => void): () => void {
  const onStorage = (event: StorageEvent) => { if (event.key === storageKey) refresh(); };
  window.addEventListener(eventName, refresh);
  window.addEventListener('storage', onStorage);
  window.addEventListener('focus', refresh);
  window.addEventListener('daex:auth-changed', refresh);
  return () => {
    window.removeEventListener(eventName, refresh);
    window.removeEventListener('storage', onStorage);
    window.removeEventListener('focus', refresh);
    window.removeEventListener('daex:auth-changed', refresh);
  };
}
