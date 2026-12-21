'use strict';
// Standalone Electron test entrypoint. Uses the production bar/IPC/host and
// real cancel-default native dialog, with a writer that never opens media.
const { app, BrowserWindow, ipcMain, screen, dialog } = require('electron');
const { join, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { createCallHost } = require('../../features/live-assistant/call-host.cjs');
app.whenReady().then(async () => {
  const workspace = resolve(__dirname, '../../features/workspace/renderer/index.html');
  const main = new BrowserWindow({ show: false, webPreferences: { sandbox:true, contextIsolation:true, nodeIntegration:false } });
  await main.loadFile(workspace);
  const host = createCallHost({ BrowserWindow, ipcMain, screen, dialog, mainPageUrl:pathToFileURL(workspace).href,
    userDataDir:app.getPath('userData'), env:{}, geminiConnection:null });
  let pulse;
  const playLevel = () => {
    clearTimeout(pulse);
    pulse = setTimeout(() => host.voice(writer, { type: 'live_levels', input: .64, output: 0 }), 600);
  };
  const writer = { model:{provider:'fixture',id:'offline'}, async startLive() {
    await new Promise(resolve => setTimeout(resolve, 450));
    playLevel();
    return { status:'ready', voice:'fixture' };
  }, async muteLive(muted) {
    if (!muted) playLevel();
    return { status:'ready', muted };
  }, async stopLive() { clearTimeout(pulse); return { status:'stopped' }; } };
  const opened = await host.open({ writer, contents: main.webContents, sessionId:'isolated', generation:1, view:{},
    current:()=>!main.isDestroyed(), abort:async()=>({status:'idle'}), showMain:()=>{} });
  if (opened.status !== 'ready') throw Error('Failed to open test bar');
}).catch(()=>app.exit(1));
