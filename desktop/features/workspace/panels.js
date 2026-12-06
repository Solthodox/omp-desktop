window.createWorkspacePanels = function createWorkspacePanels({ git, files }) {
  const gitPanel = document.getElementById('git-panel');
  const filesPanel = document.getElementById('files-panel');
  const tabGit = document.getElementById('tab-git');
  const tabFiles = document.getElementById('tab-files');

  // The selected tab can become visible by opening the narrow workspace rail
  // or widening the window, without a tab change. Never load a hidden scope.
  const visibility = new ResizeObserver(entries => {
    for (const { target, contentRect } of entries) {
      if (contentRect.width) (target === gitPanel ? git : files).show();
    }
  });
  visibility.observe(gitPanel);
  visibility.observe(filesPanel);

  function select(tab) {
    const browsing = tab === tabFiles;
    tabGit.setAttribute('aria-selected', String(!browsing));
    tabFiles.setAttribute('aria-selected', String(browsing));
    tabGit.tabIndex = browsing ? -1 : 0;
    tabFiles.tabIndex = browsing ? 0 : -1;
    gitPanel.hidden = browsing;
    filesPanel.hidden = !browsing;
    if ((browsing ? filesPanel : gitPanel).checkVisibility()) (browsing ? files : git).show();
  }

  for (const tab of [tabGit, tabFiles]) {
    tab.addEventListener('click', () => select(tab));
    tab.addEventListener('keydown', event => {
      let next;
      if (event.key === 'Home') next = tabGit;
      else if (event.key === 'End') next = tabFiles;
      else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') next = tab === tabGit ? tabFiles : tabGit;
      else return;
      event.preventDefault();
      select(next);
      next.focus();
    });
  }

  return {
    setScope(scope, available) {
      // Invalidate both views before starting a read under the new scope.
      git.setScope(scope, available);
      files.setScope(scope, available);
      if (!available) return;
      if (gitPanel.checkVisibility()) git.show();
      else if (filesPanel.checkVisibility()) files.show();
    },
  };
};
