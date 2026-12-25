const inputEl = document.querySelector<HTMLTextAreaElement>('#tool-input');
const runBtn = document.querySelector<HTMLButtonElement>('#run-btn');
const clearBtn = document.querySelector<HTMLButtonElement>('#clear-btn');
const statsEl = document.querySelector<HTMLDivElement>('#stats');
const outputEl = document.querySelector<HTMLPreElement>('#output');

const encoder = new TextEncoder();

function updateStats(text: string): void {
  if (!statsEl) return;
  const chars = text.length;
  const lines = text.length === 0 ? 0 : text.split(/\r?\n/).length;
  const bytes = encoder.encode(text).length;
  statsEl.textContent = `字符：${chars} · 行数：${lines} · 字节：${bytes}`;
}

const edit = document.querySelector<HTMLButtonElement>('#edit')!;
const preview = document.querySelector<HTMLButtonElement>('#preview')!;
const format = document.querySelector<HTMLElement>('#format')!;
const example = inputEl?.value ?? '';

function showResult(show: boolean): void {
  if (!inputEl || !outputEl) return;
  edit.setAttribute('aria-pressed', String(!show));
  preview.setAttribute('aria-pressed', String(show));
  inputEl.hidden = show;
  outputEl.hidden = !show;
}

function refresh(): void {
  if (!inputEl || !outputEl) return;
  const raw = inputEl.value.trim();
  updateStats(inputEl.value);
  if (!raw) {
    format.textContent = '等待输入';
    outputEl.textContent = '请输入文本或 JSON。';
    return;
  }
  try {
    outputEl.textContent = JSON.stringify(JSON.parse(raw), null, 2);
    format.textContent = '● 有效 JSON';
  } catch {
    format.textContent = '普通文本 · 按行显示';
    outputEl.textContent = raw.split(/\r?\n/).map((line, i) => `${i + 1} | ${line}`).join('\n');
  }
}

function replaceInput(text: string): void {
  if (!inputEl) return;
  inputEl.value = text;
  showResult(false);
  refresh();
  inputEl.focus();
}

edit.addEventListener('click', () => showResult(false));
preview.addEventListener('click', () => showResult(true));
inputEl?.addEventListener('input', refresh);
runBtn?.addEventListener('click', () => {
  refresh();
  showResult(true);
  outputEl?.focus();
});
clearBtn?.addEventListener('click', () => replaceInput(''));
document.querySelector('#sample')?.addEventListener('click', () => replaceInput(example));
refresh();
