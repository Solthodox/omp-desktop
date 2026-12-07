const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ompDesktop', Object.freeze({
  detect: () => ipcRenderer.invoke('omp:detect'),
  locate: () => ipcRenderer.invoke('omp:locate'),
  chooseProject: () => ipcRenderer.invoke('omp:choose-project'),
  useProject: token => ipcRenderer.invoke('omp:use-project', token),
  inspectWorkspace: (selection) => ipcRenderer.invoke('omp:inspect-workspace', selection),
  clearSessionSelection: () => ipcRenderer.invoke('omp:clear-session-selection'),
  listSessions: selection => ipcRenderer.invoke('omp:list-sessions', selection),
  searchSessions: request => ipcRenderer.invoke('omp:search-sessions', request),
  manageSessions: request => ipcRenderer.invoke('omp:manage-sessions', request),
  restoreSessionArchive: () => ipcRenderer.invoke('omp:restore-session-archive'),
  setSessionPinned: request => ipcRenderer.invoke('omp:set-session-pinned', request),
  previewSession: handle => ipcRenderer.invoke('omp:preview-session', handle),
  verifiedChatHistory: owner => ipcRenderer.invoke('omp:verified-chat-history', owner),
  selectSession: request => ipcRenderer.invoke('omp:select-session', request),
  resumeSession: request => ipcRenderer.invoke('omp:resume-session', request),
  acceptContinuation: generation => ipcRenderer.invoke('omp:accept-continuation', generation),
  inspectGit: (selection) => ipcRenderer.invoke('omp:inspect-git', selection),
  projectFiles: (selection) => ipcRenderer.invoke('omp:project-files', selection),
  completeProjectFiles: request => ipcRenderer.invoke('omp:complete-project-files', request),
  previewChatImage: request => ipcRenderer.invoke('omp:preview-chat-image', request),
  copyChatImage: request => ipcRenderer.invoke('omp:copy-chat-image', request),
  connect: (selection) => ipcRenderer.invoke('omp:connect', selection),
  getChatOptions: (owner, query) => ipcRenderer.invoke('omp:get-chat-options', owner, query),
  setChatOption: (owner, choice) => ipcRenderer.invoke('omp:set-chat-option', owner, choice),
  disconnect: (generation, forSwitch = false) => ipcRenderer.invoke('omp:disconnect', generation, forSwitch),
  prompt: (generation, message, images) => ipcRenderer.invoke('omp:prompt', generation, message, images),
  abortTurn: generation => ipcRenderer.invoke('omp:abort-turn', generation),
  steer: (owner, message, images) => ipcRenderer.invoke('omp:steer', owner, message, images),
  retryReply: (owner, expectedFailedEntryId) => ipcRenderer.invoke('omp:retry-reply', owner, expectedFailedEntryId),
  branchForEdit: request => ipcRenderer.invoke('omp:branch-for-edit', request),
  copyChatText: text => ipcRenderer.invoke('omp:copy-chat-text', text),
  openChatLink: url => ipcRenderer.invoke('omp:open-chat-link', url),
  getChatSessionInfo: owner => ipcRenderer.invoke('omp:get-chat-session-info', owner),
  copyChatJournalPath: owner => ipcRenderer.invoke('omp:copy-chat-journal-path', owner),
  onTurn: (callback) => {
    ipcRenderer.on('omp:turn-event', (_event, update) => callback(update));
  },
  onConnectionClosed: (callback) => {
    ipcRenderer.on('omp:connection-closed', (_event, message) => callback(message));
  },
}));
