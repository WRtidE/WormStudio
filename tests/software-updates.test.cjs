'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createHash} = require('node:crypto');
const vm = require('node:vm');
const {Updates, findUpdate} = require('../tools/electron/updates.cjs');
const appUpdate = require('../src/platforms/app_update.cjs');
const {version: currentVersion} = require('../tools/electron/package.json');
const nextMajor = Number(currentVersion.split('.')[0]) + 1;
const newerVersion = `${nextMajor}.10.0`;
const bytes = Buffer.from('offline installer');
const asset = {name:'WormStudio-Mac-arm64.zip', browser_download_url:'https://example.org/app.zip',
  size:bytes.length, digest:'sha256:'+createHash('sha256').update(bytes).digest('hex')};
const release = {tag_name:`v${newerVersion}`, body:'更新说明', assets:[asset]};

test('restart installation requires a verified ZIP and serializes install requests', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'worm-install-'));
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  let finish, calls = 0;
  const updates = new Updates({directory:dir, downloads:dir, platform:'win32', arch:'x64', notify(){},
    installer:async record => { calls++; assert.equal(record.archive, 'verified.zip'); await new Promise(resolve => { finish = resolve; }); }});
  updates.cache.release = {...asset, name:'WormStudio-Windows-x64.zip', version:newerVersion};
  updates.downloaded = 'verified.zip';
  updates.transfer = {status:'done'};
  assert.equal(updates.state().canInstall, true);
  const running = updates.install();
  assert.equal(updates.state().installing, true);
  await updates.install();
  assert.equal(calls, 1);
  finish(); await running;
  updates.cache.release.digest = null;
  assert.equal(updates.state().canInstall, false);
  await updates.install();
  assert.equal(calls, 1);
});
test('selects the highest stable newer installer for this OS and architecture', () => {
  const list = [release, {...release, tag_name:`v${nextMajor}.9.0`}, {...release, tag_name:`v${nextMajor}.11.0`, prerelease:true},
    {...release, tag_name:`v${nextMajor}.12.0`, assets:[{...asset, name:'source.zip'}]}];
  assert.equal(findUpdate(list,'darwin','arm64').version, newerVersion);
  assert.equal(findUpdate(list,'win32','x64'), null);
  assert.equal(findUpdate([{...release, tag_name:`v${currentVersion}`}],'darwin','arm64'), null);
  assert.equal(findUpdate([{...release, tag_name:'v1.0.0'}],'darwin','arm64'), null);
});
const zip = {...asset, name:'WormStudio-Windows-x64.zip'};
const windows = {...release, assets:[zip]};
test('only the launched workspace can acknowledge its own update job', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'worm-ready-'));
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  const id = require('node:crypto').randomUUID();
  const job = path.join(dir, 'updates', id);
  fs.mkdirSync(job, {recursive:true});
  process.env.WORM_STUDIO_UPDATE_ID = '../outside';
  assert.equal(appUpdate.startup(dir).confirm, undefined);
  process.env.WORM_STUDIO_UPDATE_ID = id;
  const launch = appUpdate.startup(dir);
  assert.equal(process.env.WORM_STUDIO_UPDATE_ID, undefined);
  assert.deepEqual(fs.readdirSync(job), []);
  launch.confirm(currentVersion);
  assert.equal(fs.readFileSync(path.join(job,'ready'),'utf8'), process.pid+':'+currentVersion);
  process.env.WORM_STUDIO_UPDATE_ROLLBACK = '1';
  assert.deepEqual(appUpdate.startup(dir), {restored:true});
  assert.deepEqual(appUpdate.startup(dir), {restored:false});
});

test('Windows prefers a digest-bearing ZIP with a matching version, retaining manual fallbacks', () => {
  const pick = (...assets) => findUpdate([{...release, assets}], 'win32', 'x64');
  const exe = {...zip, name:'WormStudio-Windows-x64.exe'};
  const wrong = {...zip, name:'WormStudio-Windows-x64-v'+currentVersion+'.zip'};
  const matching = {...zip, name:'WormStudio_Windows_x64_'+newerVersion+'.ZIP'};
  assert.equal(pick(wrong), null);
  assert.equal(pick(wrong, exe, matching).name, matching.name);
  assert.equal(pick(matching, exe).name, matching.name);
  assert.equal(pick(exe, {...zip, digest:null}).name, exe.name);
  assert.equal(pick({...zip, browser_download_url:'http://example.org/file.zip'}, exe).name, exe.name);
  assert.throws(() => pick({...zip, browser_download_url:'broken'}), /链接无效/);
  assert.equal(findUpdate([windows, {...release, tag_name:'v'+nextMajor+'.11.0', assets:[exe]}], 'win32', 'x64').name, exe.name);
});

async function downloadedUpdate(t, installer) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'worm-retry-'));
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  const app = new Updates({directory:dir, downloads:dir, platform:'win32', arch:'x64', installer, notify(){},
    fetch:async url => url === zip.browser_download_url ? new Response(bytes) : Response.json([windows])});
  await app.check();
  await app.download();
  assert.equal(app.state().transfer.status,'done');
  return app;
}

test('refresh retains an unchanged package but invalidates same-version replacements at the same URL', async t => {
  for (const change of [{digest:'sha256:'+'0'.repeat(64)}, {size:bytes.length+1}, {name:'WormStudio-Windows-x64.exe'}]) {
    const app = await downloadedUpdate(t, () => assert.fail('obsolete package must not be installed'));
    const original = app.downloaded;
    app.fetch = async () => Response.json([{...windows, body:'仅更新说明'}]);
    await app.check();
    assert.equal(app.downloaded, original);
    assert.equal(app.state().transfer.status, 'done');
    app.fetch = async () => Response.json([{...windows, assets:[{...zip,...change}]}]);
    await app.check();
    assert.equal(app.downloaded, null);
    assert.match(app.state().transfer.message, /重新下载/);
    assert.equal(app.state().canInstall, false);
    assert.deepEqual(fs.readFileSync(original), bytes);
    await app.install();
  }
});

test('a moved or truncated manual installer returns to the download action without revealing an obsolete path', async t => {
  const app = await downloadedUpdate(t);
  const shown = [];
  const show = file => shown.push(file);
  await app.reveal(show);
  assert.deepEqual(shown, [app.downloaded]);
  fs.renameSync(app.downloaded, app.downloaded+'.moved');
  await app.reveal(show);
  assert.equal(app.downloaded, null);
  assert.match(app.state().transfer.message, /找不到/);
  await app.download();
  fs.truncateSync(app.downloaded, 1);
  await app.reveal(show);
  assert.match(app.state().transfer.message, /损坏/);
  await app.download();
  fs.writeFileSync(app.downloaded, Buffer.alloc(bytes.length));
  await app.reveal(show);
  assert.match(app.state().transfer.message, /校验失败/);
  assert.equal(shown.length, 1);
  await app.download();
  await app.reveal(show);
  assert.equal(shown[1], app.downloaded);
});

test('Settings retries a damaged archive by downloading again, preserving the package on other install errors', async t => {
  let calls = 0;
  const app = await downloadedUpdate(t, async record => {
    calls++;
    // Both files must fail the real archive check, before any installation is staged.
    if (calls <= 2) return appUpdate.prepare(record);
    if (calls === 3) throw Object.assign(Error('更新辅助文件不存在'),{code:'ENOENT'});
    if (calls === 4) throw Object.assign(Error('无法写入'),{code:'EACCES'});
  });
  const elements = new Map();
  function getElementById(id) {
    if (!elements.has(id)) elements.set(id, {addEventListener(event, action){this[event]=action;}, querySelector(){return this;}});
    return elements.get(id);
  }
  const settings = {
    state:async () => app.state(), gpuAvailable:async () => false,
    onOpenUpdates(){}, onGpuStatus(){}, onChange(render){app.notify=()=>render(app.state());},
    download:()=>app.download(), install:()=>app.install()
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../tools/electron/settings.js'),'utf8'), {
    document:{getElementById}, window:{settings}
  });
  await Promise.resolve();
  const button = getElementById('download');
  assert.equal(button.textContent, '重启并更新');
  const original = app.downloaded;
  fs.writeFileSync(original, Buffer.alloc(bytes.length));
  await button.click();
  assert.equal(app.downloaded, null);
  assert.match(getElementById('transfer').textContent, /校验失败/);
  assert.equal(button.textContent, '重新下载');
  assert.equal(button.disabled, false);
  await button.click();
  assert.equal(calls, 1);
  assert.notEqual(app.downloaded, original);
  fs.renameSync(app.downloaded, app.downloaded+'.moved');
  await button.click();
  assert.equal(button.textContent, '重新下载');
  assert.match(getElementById('transfer').textContent, /找不到/);
  await button.click();
  const replacement = app.downloaded;
  assert.deepEqual(fs.readFileSync(replacement), bytes);
  for (const error of [/辅助文件/, /无法写入/]) {
    await button.click();
    assert.match(app.state().error, error);
    assert.equal(button.textContent, '重启并更新');
    assert.equal(app.downloaded, replacement);
  }
  await button.click();
  assert.equal(app.state().error, '');
  assert.equal(calls, 5);
});

test('daily auto check, persistent opt-out, manual refresh and offline last known release', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'worm-update-'));
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  let calls = 0, failure = false;
  const options = {directory:dir,downloads:dir,platform:'darwin',arch:'arm64',notify(){},
    fetch:async () => { calls++; return failure ? new Response(null,{status:404}) : Response.json([release]); }};
  const updates = new Updates(options);
  await updates.startup(); await new Updates(options).startup();
  assert.equal(calls,1);
  updates.setAuto(false);
  const next = new Updates(options);
  assert.equal(next.state().auto,false);
  failure = true;
  await next.check();
  assert.equal(calls,2); assert.match(next.state().error,/404/);
  assert.equal(next.state().release.notes,'更新说明');
});
test('saves complete verified bytes, avoids overwrites and discards corrupted downloads', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'worm-download-'));
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  const app = new Updates({directory:dir,downloads:dir,platform:'darwin',arch:'arm64',notify(){},
    fetch:async url => url===asset.browser_download_url ? new Response(bytes) : Response.json([release])});
  await app.check(); await app.download(); await app.download();
  assert.deepEqual(fs.readFileSync(app.downloaded),bytes);
  assert.equal(path.basename(app.downloaded),'WormStudio-Mac-arm64 (1).zip');
  app.fetch = async () => new Response(Buffer.alloc(bytes.length));
  await app.download();
  assert.equal(app.state().transfer.status,'error');
  assert.equal(fs.readdirSync(dir).filter(n => n.endsWith('.part') || n.includes('(2)')).length,0);
});

test('preserves existing downloads on volumes without hard links', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worm-no-links-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const existing = path.join(dir, asset.name);
  fs.writeFileSync(existing, 'previous download');
  t.mock.method(fs.promises, 'link', async () => {
    throw Object.assign(new Error('Hard links unavailable'), {code:'EPERM'});
  });
  const app = new Updates({directory:dir, downloads:dir, platform:'darwin', arch:'arm64', notify(){},
    fetch:async url => url === asset.browser_download_url ? new Response(bytes) : Response.json([release])});
  await app.check();
  await app.download();
  assert.equal(app.state().transfer.status, 'done');
  assert.equal(fs.readFileSync(existing, 'utf8'), 'previous download');
  assert.equal(path.basename(app.downloaded), 'WormStudio-Mac-arm64 (1).zip');
  assert.deepEqual(fs.readFileSync(app.downloaded), bytes);
});
