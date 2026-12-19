'use strict';
// Never traverse a packaged .asar as a virtual directory when discarding a stage.
const fs = process.versions.electron ? require('original-fs') : require('node:fs');
const path = require('node:path');
const {randomUUID, createHash} = require('node:crypto');
const {execFile} = require('node:child_process');
const execute = require('node:util').promisify(execFile);

function supported(executable, resources, platform = process.platform) {
  return platform === 'win32' && path.basename(executable).toLowerCase() === 'wormstudio.exe' &&
    path.resolve(resources) === path.join(path.dirname(executable), 'resources');
}

function startup(directory) {
  const id = process.env.WORM_STUDIO_UPDATE_ID;
  const restored = process.env.WORM_STUDIO_UPDATE_ROLLBACK === '1';
  delete process.env.WORM_STUDIO_UPDATE_ID;
  delete process.env.WORM_STUDIO_UPDATE_ROLLBACK;
  if (!id || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) return {restored};
  const ready = path.join(directory, 'updates', id, 'ready');
  return {restored, confirm(version) {
    // Publish the complete marker atomically so the waiting helper never reads a partial PID.
    fs.writeFileSync(ready+'.tmp', process.pid+':'+version, {flag:'wx'});
    fs.renameSync(ready+'.tmp', ready);
  }};
}

function invalidArchive(message) {
  return Object.assign(Error(message), {code:'INVALID_UPDATE_ARCHIVE'});
}

async function verifyArchive(archive, digest) {
  const hash = createHash('sha256');
  try {
    for await (const chunk of fs.createReadStream(archive)) hash.update(chunk);
  } catch (error) {
    if (['ENOENT','ENOTDIR','EISDIR'].includes(error.code)) throw invalidArchive('找不到安装包，请重新下载');
    throw error;
  }
  if ('sha256:'+hash.digest('hex') !== digest) throw invalidArchive('安装包校验失败，请重新下载');
}

async function prepare({archive, digest, version, executable, directory}) {
  if (!/^sha256:[a-f0-9]{64}$/.test(digest || '')) throw Error('安装包缺少可信校验值，请手动安装');
  await verifyArchive(archive, digest);
  const target = path.dirname(path.resolve(executable));
  const id = randomUUID();
  const cache = path.join(path.dirname(target), '.'+path.basename(target)+'.updates');
  const stage = path.join(cache, 'stage-'+id);
  const backup = path.join(cache, 'previous-'+id);
  const job = path.join(directory, 'updates', id);
  await fs.promises.mkdir(job, {recursive:true});
  const script = path.join(job, 'apply.ps1');
  await fs.promises.copyFile(path.join(__dirname, 'app_update.ps1'), script);
  const plan = path.join(job, 'plan.json');
  await fs.promises.writeFile(plan, JSON.stringify({archive, version, target, stage, backup, parentPid:process.pid,
    log:path.join(job, 'result.log')}));
  const powershell = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Plan', plan];
  await execute(powershell, [...args, '-Prepare'], {windowsHide:true, timeout:600000, maxBuffer:1024*1024});
  const discard = () => fs.promises.rm(stage, {recursive:true, force:true, maxRetries:3});
  const start = () => {
    const env = {...process.env};
    for (const key of Object.keys(env)) if (key.startsWith('WORM_STUDIO_') || key.startsWith('WORMSTUDIO_') ||
      ['ELECTRON_RUN_AS_NODE','PYTHONPATH','PYTHONHOME'].includes(key)) delete env[key];
    // A detached Windows PowerShell may skip -File. Let a short-lived
    // PowerShell launch the independent helper and acknowledge its creation.
    return execute(powershell, [...args, '-Launch'], {cwd:job, env, windowsHide:true});
  };
  return {start, discard};
}
module.exports = {supported, prepare, startup, verifyArchive};
