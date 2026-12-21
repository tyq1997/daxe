/** Codex emits /C:/..., C:\..., POSIX paths and <...> destinations with spaces. */
export function localFileHref(destination: string): string | null {
  const raw = destination.startsWith('<') && destination.endsWith('>') ? destination.slice(1, -1) : destination;
  const anchor = raw.match(/#L\d+(?:-L?\d+)?$/i)?.[0] ?? '';
  let path = raw.slice(0, raw.length - anchor.length).replace(/^file:\/\/(?:localhost(?=\/))?/i, '');
  try { path = decodeURIComponent(path); } catch { /* literal percent in a local filename */ }
  path = path.replaceAll('\\', '/');
  if (/^[a-z]:\//i.test(path)) path = '/' + path;
  if (!/^\/(?!\/)/.test(path) || /[\u0000-\u001f]/.test(path)) return null;
  return 'file://' + encodeURI(path).replaceAll('#', '%23').replaceAll('?', '%3F') + anchor;
}

export function localFilePath(href: string): string {
  const path = href.replace(/^file:\/\//i, '').split('#')[0] ?? '';
  return decodeURIComponent(path).replace(/^\/(?=[a-z]:\/)/i, '');
}
