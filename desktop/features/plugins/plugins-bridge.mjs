// Runs only inside the installed OMP's private, detached trusted worker.
// Nothing here imports or executes an installed plugin or catalog entry.
import fs from 'node:fs';
import path from 'node:path';
import { PluginManager } from '@oh-my-pi/pi-coding-agent/extensibility/plugins';
import * as marketplace from '@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace';
import * as dirs from '@oh-my-pi/pi-utils/dirs';
import { resolveOrDefaultProjectRegistryPath } from '@oh-my-pi/pi-coding-agent/discovery/helpers';
import projection from './plugin-projection.cjs';
import adoption from './codex-adoption.cjs';

const DIRECTORY_ENV = ['PI_CONFIG_DIR','PI_CODING_AGENT_DIR','OMP_PROFILE','PI_PROFILE',
  'XDG_CONFIG_HOME','XDG_DATA_HOME','XDG_CACHE_HOME','XDG_STATE_HOME'];
const MAX = 2 * 1024 * 1024;

async function operation(request) {
  const { scope, action, payload } = request;
  // The host selects these directories. Never take a cwd/profile from a
  // renderer-supplied path, and never drift into the bootstrap profile.
  for (const key of DIRECTORY_ENV) {
    delete process.env[key];
    delete Bun.env[key];
    if (typeof scope.env?.[key] === 'string') {
      process.env[key] = scope.env[key];
      Bun.env[key] = scope.env[key];
    }
  }
  const configRoot = path.join(scope.home, scope.env?.PI_CONFIG_DIR || '.omp');
  // Native DirResolver uses os.homedir() fixed at scratch bootstrap. Point
  // only its config path at the canonical selected OMP root, without exposing
  // the real HOME to startup or foreign plugin discovery.
  const configOverride = path.relative(scope.bootstrapHome,configRoot);
  process.env.PI_CONFIG_DIR = Bun.env.PI_CONFIG_DIR = configOverride;
  dirs.setProjectDir(scope.cwd);
  if (scope.profile?.mode === 'named') dirs.setProfile(scope.profile.name);
  else dirs.setAgentDir(scope.agentDir);
  if (path.resolve(dirs.getAgentDir()) !== path.resolve(scope.agentDir)) return { status:'stale' };
  const pluginDir = dirs.getPluginsDir();
  // OMP's getMarketplacesRegistryPath adopts a legacy registry on first XDG
  // resolution. Browsing must NOT migrate it. Native read-only methods accept
  // the explicit native registry path instead. If the configured agent dir
  // was overridden, derive legacy root only when native API exposes it.
  const targetRegistry = path.join(path.dirname(pluginDir),'marketplaces.json');
  const legacyRoot = scope.profile?.mode === 'named' ? path.join(configRoot,'profiles',scope.profile.name) : configRoot;
  const legacyRegistry = path.join(legacyRoot,'marketplaces.json');
  const readRegistry = fs.existsSync(targetRegistry) || !fs.existsSync(legacyRegistry) ? targetRegistry : legacyRegistry;
  if (pluginDir.startsWith(path.dirname(process.env.TMPDIR || '/tmp') + path.sep) &&
      pluginDir.includes('omp-plugins-bootstrap-')) return { status:'unavailable' };
  // Leave any migration to the native CLI explicitly, never as an effect of
  // opening the explorer or reviewing an install.
  if (readRegistry !== targetRegistry && ['add','install','codex-install'].includes(action)) return { status:'unavailable' };
  const nativeOptions = {
    marketplacesRegistryPath: readRegistry,
    installedRegistryPath: marketplace.getInstalledPluginsRegistryPath(),
    projectInstalledRegistryPath: await resolveOrDefaultProjectRegistryPath(scope.cwd),
    marketplacesCacheDir: marketplace.getMarketplacesCacheDir(), pluginsCacheDir: marketplace.getPluginsCacheDir(),
  };
  const manager = new marketplace.MarketplaceManager(nativeOptions);
  if(action==='codex-install'){
    // Do not silently publish a remote definition to an older OMP that may
    // ignore enabled:false. Existing force-enables also defeat that guarantee.
    const connectionGate=async name=>{
      try{
        const utils=await import('@oh-my-pi/pi-utils');
        if(utils.VERSION!=='19.6.1')return false;
        const {readMCPConfigFile}=await import('@oh-my-pi/pi-coding-agent/mcp/config-writer');
        const {isMcpServerEnabled,mcpServerOverrideLists}=await import('@oh-my-pi/pi-coding-agent/mcp/config');
        const cfg=await readMCPConfigFile(utils.getMCPConfigPath('user',scope.cwd));
        const lists=mcpServerOverrideLists(cfg);
        return [name,'vendor'].every(n=>!lists.enabledServers.has(n)&&!isMcpServerEnabled(n,{enabled:false},lists));
      }catch{return false;}
    };
    return adoption.installAdoption({payload,scope,manager,marketplace,nativeOptions,connectionGate});
  }
  if (action === 'inventory') {
    const npm = await new PluginManager(scope.cwd).list();
    const installed = await manager.listInstalledPlugins();
    const catalogs = [];
    for (const entry of (await manager.listMarketplaces()).slice(0,101)) {
      try { catalogs.push({ entry, plugins:await manager.listAvailablePlugins(entry.name) }); }
      catch { catalogs.push({ entry, error:true }); }
    }
    return projection.projectInventory(npm,installed,catalogs);
  }
  if (action === 'add') {
    if (!projection.validSource(payload?.source)) return { status:'invalid' };
    await manager.addMarketplace(payload.source);
    return { status:'saved' };
  }
  if (!['preview','install'].includes(action) || !projection.validId(payload?.id) ||
      !['user','project'].includes(payload?.scope) || typeof payload.fingerprint !== 'string')
    return { status:'invalid' };
  if (payload.scope === 'project' && scope.cwd === scope.home) return { status:'invalid' };
  const [name, catalog] = payload.id.split('@');
  const entry = (await manager.listMarketplaces()).find(m=>m.name===catalog);
  if (!entry) return { status:'stale' };
  if (typeof entry.sourceUri === 'string' && entry.sourceUri.startsWith('~')) return {status:'unavailable'};
  const plugin = await manager.getPluginInfo(name,catalog);
  if (!plugin || projection.hash([entry.name,entry.sourceType,entry.sourceUri,plugin]) !== payload.fingerprint)
    return { status:'stale' };
  const options = { scope:payload.scope, force:false };
  // Both preview and apply are typed native marketplace operations, never the
  // ambiguous npm-or-marketplace command classifier. No source fallback.
  await manager.validateInstallPlugin(name,catalog,options);
  if (action === 'preview') return { status:'ready' };
  const receipt = await manager.installPlugin(name,catalog,options);
  const summaries = await manager.listInstalledPlugins();
  const matching = summaries.some(row=>row.id===payload.id && row.scope===payload.scope &&
    row.entries.some(e=>e.version===receipt?.version && e.enabled!==false));
  return matching ? { status:'saved' } : { status:'unverified' };
}

export default async function pluginsBridge() {
  let answer = { status:'unavailable' };
  const bootstrapAgent=dirs.getAgentDir(), bootstrapProject=dirs.getProjectDir();
  const before=Object.fromEntries(DIRECTORY_ENV.map(key=>[key,process.env[key]]));
  try {
    const input = fs.readFileSync(3);
    if (input.length <= MAX) answer = await operation(JSON.parse(input.toString('utf8')));
  } catch { answer = { status:'unavailable' }; }
  finally {
    // OMP rejects process.exit during guarded extension loading. Restore
    // bootstrap state before returning to that loader; the host terminates
    // the detached worker as soon as its complete frame arrives.
    for (const key of DIRECTORY_ENV) {
      if (before[key]===undefined) { delete process.env[key]; delete Bun.env[key]; }
      else process.env[key]=Bun.env[key]=before[key];
    }
    dirs.setProjectDir(bootstrapProject);
    dirs.setAgentDir(bootstrapAgent);
    if (dirs.getAgentDir() !== bootstrapAgent) answer={status:'unavailable'};
  }
  const output = Buffer.from(JSON.stringify(answer)+'\n');
  const frame = output.length<=MAX ? output : Buffer.from('{"status":"too-large"}\n');
  for (let offset=0; offset<frame.length;) offset+=fs.writeSync(4,frame,offset,frame.length-offset);
}
