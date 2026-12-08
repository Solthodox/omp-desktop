window.createWorkspacePanels = function createWorkspacePanels({ git, files, subagents }) {
  const descriptors = [
    { tab: document.getElementById('tab-git'), panel: document.getElementById('git-panel'), view: git },
    { tab: document.getElementById('tab-files'), panel: document.getElementById('files-panel'), view: files },
    ...(subagents ? [{ tab: document.getElementById('tab-subagents'), panel: document.getElementById('subagents-panel'), view: subagents }] : []),
  ];

  const visibility = new ResizeObserver(entries => {
    for (const { target, contentRect } of entries) {
      if (contentRect.width) descriptors.find(item => item.panel === target)?.view.show();
    }
  });
  for (const { panel } of descriptors) visibility.observe(panel);

  function select(tab) {
    const selected = descriptors.find(item => item.tab === tab);
    if (!selected) return;
    for (const item of descriptors) {
      const active = item === selected;
      item.tab.setAttribute('aria-selected', String(active));
      item.tab.tabIndex = active ? 0 : -1;
      item.panel.hidden = !active;
    }
    if (selected.panel.checkVisibility()) selected.view.show();
  }

  for (const { tab } of descriptors) {
    tab.addEventListener('click', () => select(tab));
    tab.addEventListener('keydown', event => {
      const index = descriptors.findIndex(item => item.tab === tab);
      let target;
      if (event.key === 'Home') target = descriptors[0];
      else if (event.key === 'End') target = descriptors.at(-1);
      else if (event.key === 'ArrowLeft') target = descriptors[(index + descriptors.length - 1) % descriptors.length];
      else if (event.key === 'ArrowRight') target = descriptors[(index + 1) % descriptors.length];
      else return;
      event.preventDefault();
      select(target.tab);
      target.tab.focus();
    });
  }

  return {
    setScope(scope, available) {
      for (const { view } of descriptors) view.setScope(scope, available);
      if (!available) return;
      descriptors.find(({ panel }) => panel.checkVisibility())?.view.show();
    },
    selectFiles() {
      const item = descriptors.find(({ tab }) => tab.id === 'tab-files');
      if (item) { select(item.tab); item.tab.focus(); }
    },
    selectSubagents() {
      const item = descriptors.find(({ tab }) => tab.id === 'tab-subagents');
      if (item) { select(item.tab); item.tab.focus(); }
    },
  };
};
