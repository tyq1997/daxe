/** 项目列表和时间线共用同一组原生控件与筛选状态。 */
export function createProjectListTools(): HTMLElement {
  const toolbar = document.createElement('div');
  toolbar.className = 'projects-linear-toolbar project-tools';
  toolbar.innerHTML = `
    <label class="projects-linear-search"><span class="sr-only">搜索项目</span><input type="search" aria-label="搜索项目" placeholder="搜索项目…"></label>
    <details class="project-tools__options">
      <summary>筛选与显示 <span data-option-count></span></summary>
      <div class="project-tools__panel">
        <label>状态<select aria-label="筛选项目状态"><option value="all">所有状态</option><option value="backlog">待办列表</option><option value="planned">计划中</option><option value="in_progress">进行中</option><option value="done">已完成</option><option value="canceled">已取消</option></select></label>
        <label>标签<select data-project-label aria-label="按标签筛选项目"><option value="all">所有标签</option></select></label>
        <label>分组<select data-project-group aria-label="项目分组"><option value="none">不分组</option><option value="label">按标签</option><option value="team">按团队</option><option value="state">按状态</option></select></label>
        <label>排序<select data-project-sort aria-label="项目排序"><option value="name">按名称</option><option value="target">按目标日期</option><option value="priority">按优先级</option></select></label>
        <div class="project-tools__panel-foot">
          <label class="projects-archived-filter"><input type="checkbox" data-project-archived /> 显示归档项目</label>
          <button type="button" class="project-label-manage">管理标签</button>
        </div>
      </div>
    </details>
    <div class="projects-layout-switch" role="group" aria-label="项目视图"><button type="button" data-project-layout="list" aria-pressed="true">列表</button><button type="button" data-project-layout="timeline" aria-pressed="false">时间线</button></div>
    <span class="projects-linear-toolbar__count sr-only" aria-live="polite"></span>`;
  const options = toolbar.querySelector('details')!;
  options.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && options.open) {
      event.preventDefault();
      options.open = false;
      options.querySelector('summary')?.focus();
    }
  });
  options.addEventListener('focusout', (event) => {
    const view = options.ownerDocument.defaultView;
    if (view && event.relatedTarget instanceof view.Node && !options.contains(event.relatedTarget)) options.open = false;
  });
  return toolbar;
}
