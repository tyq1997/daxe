/** Prefer the native desktop clipboard, then use browser-compatible fallbacks. */
export async function copyToClipboard(text: string): Promise<boolean> {
  const desktop = (window as unknown as { daexDesktop?: { copyText?: (value: string) => Promise<boolean> } }).daexDesktop;
  try {
    if (desktop?.copyText && await desktop.copyText(text)) return true;
  } catch { /* Fall through to the browser clipboard. */ }
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* The browser may prohibit clipboard access. */ }
  const active = document.activeElement;
  const field = document.createElement('textarea');
  field.value = text;
  field.readOnly = true;
  field.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
  const host = active?.closest('dialog[open]') ?? document.body;
  host.appendChild(field);
  try {
    field.focus();
    field.select();
    return typeof document.execCommand === 'function' && document.execCommand('copy');
  } catch {
    return false;
  } finally {
    field.remove();
    if (active instanceof HTMLElement) active.focus({ preventScroll: true });
  }
}
