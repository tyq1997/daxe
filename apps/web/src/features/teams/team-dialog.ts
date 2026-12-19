interface TeamDialogOptions {
  currentName?: string;
  save(values: { name: string; key: string }): Promise<void>;
}

export function showTeamDialog({ currentName, save }: TeamDialogOptions): void {
  if (document.querySelector('#team-dialog')) return;
  const rename = currentName !== undefined;
  const dialog = document.createElement('dialog');
  dialog.id = 'team-dialog';
  dialog.className = 'team-dialog';
  dialog.setAttribute('aria-labelledby', 'team-dialog-title');
  dialog.innerHTML = `
    <form class="create-team-dialog">
      <header>
        <strong id="team-dialog-title">${rename ? '团队改名' : '新建团队'}</strong>
        <button type="button" data-close aria-label="关闭">×</button>
      </header>
      <label>团队名称<input name="name" maxlength="120" placeholder="例如：产品团队" required autofocus /></label>
      ${rename ? '' : `
        <label>团队标识<input name="key" maxlength="10" placeholder="例如：PROD" required /></label>
        <p>事项编号会使用团队标识，例如 PROD-1。</p>`}
      <p class="create-team-error" role="alert" hidden></p>
      <footer>
        <button type="button" data-close>取消</button>
        <button type="submit" class="is-primary">${rename ? '保存名称' : '创建团队'}</button>
      </footer>
    </form>`;
  const form = dialog.querySelector('form')!;
  const name = form.elements.namedItem('name') as HTMLInputElement;
  const key = form.elements.namedItem('key') as HTMLInputElement | null;
  const error = form.querySelector<HTMLElement>('[role="alert"]')!;
  const submit = form.querySelector<HTMLButtonElement>('[type="submit"]')!;
  if (rename) name.value = currentName;

  const fail = (message: string) => {
    error.hidden = false;
    error.textContent = message;
  };
  const dismiss = () => {
    if (!submit.disabled) dialog.close();
  };
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  dialog.addEventListener('cancel', (event) => {
    if (submit.disabled) event.preventDefault();
  });
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog || (event.target as Element).closest('[data-close]')) dismiss();
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    error.hidden = true;
    const nextName = name.value.trim();
    const nextKey = key?.value.trim().toUpperCase() ?? '';
    if (!nextName) {
      fail('请输入团队名称');
      name.focus();
      return;
    }
    if (key && !/^[A-Z][A-Z0-9]{1,9}$/.test(nextKey)) {
      fail('请输入 2 至 10 位字母或数字，并以字母开头');
      key.focus();
      return;
    }
    submit.disabled = true;
    try {
      await save({ name: nextName, key: nextKey });
      dialog.close();
    } catch (cause) {
      fail(cause instanceof Error ? cause.message : rename ? '改名失败，请重试' : '创建失败，请重试');
      submit.disabled = false;
    }
  });
  document.body.append(dialog);
  dialog.showModal();
  if (rename) name.select();
}
