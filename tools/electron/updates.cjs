'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {createHash, randomUUID} = require('node:crypto');
const {Transform, Readable} = require('node:stream');
const {pipeline} = require('node:stream/promises');
const {verifyArchive} = require('../../src/platforms/app_update.cjs');
const {version: current} = require('./package.json');
const github = 'https://api.github.com/repos/WRtidE/WormStudio/releases';
const day = 24 * 60 * 60 * 1000;

// Public releases use stable three-part version numbers, optionally prefixed with v.
function versionParts(value) {
  const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(value);
  return match && match.slice(1).map(Number);
}
function compare(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}
function packageName(name, platform, arch, version) {
  if (typeof name !== 'string') return false;
  const match = /^wormstudio[-_](mac|macos|windows|win32)[-_](arm64|x64|universal)(?:[-_]v?(\d+\.\d+\.\d+))?\.(zip|exe|dmg)$/.exec(name.toLowerCase());
  if (!match || (match[3] && match[3] !== version)) return false;
  const [,os,cpu,,ext] = match;
  return platform === 'darwin' ? ['mac','macos'].includes(os) && [arch,'universal'].includes(cpu) && ['zip','dmg'].includes(ext)
    : platform === 'win32' && ['windows','win32'].includes(os) && cpu === arch && ['zip','exe'].includes(ext);
}
function installableZip(asset) {
  return /\.zip$/i.test(asset?.name) && /^sha256:[a-f0-9]{64}$/.test(asset.digest || '');
}
function packageUrl(value) {
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
}
function findUpdate(releases, platform, arch) {
  if (!Array.isArray(releases)) throw Error('更新信息格式错误');
  let best, invalidLink = false;
  for (const r of releases) {
    const parts = versionParts(r?.tag_name);
    if (!parts || r.draft || r.prerelease || compare(parts, versionParts(current)) <= 0) continue;
    if (best && compare(parts, versionParts(best.version)) <= 0) continue;
    const version = parts.join('.');
    if (!Array.isArray(r.assets)) continue;
    // Prefer a Windows package that can be installed in-app, regardless of upload order.
    for (const asset of r.assets) {
      if (!packageName(asset?.name, platform, arch, version)) continue;
      const url = packageUrl(asset.browser_download_url);
      if (!url) { invalidLink = true; continue; }
      const preferred = platform === 'win32' && installableZip(asset);
      if (best?.version === version && !preferred) continue;
      best = {version, notes: String(r.body || '').trim(), name: asset.name,
        url, size: asset.size, digest: asset.digest || null};
      if (preferred || platform !== 'win32') break;
    }
  }
  if (!best && invalidLink) throw Error('安装包下载链接无效');
  return best || null;
}

async function saveVerifiedFile(temp, destination) {
  try {
    await fs.promises.link(temp, destination);
  } catch (err) {
    if (!['EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(err.code)) throw err;
    // Some download volumes allow regular files but do not support hard links.
    // Exclusive creation preserves the caller's numbered-name retry on collision.
    await fs.promises.copyFile(temp, destination, fs.constants.COPYFILE_EXCL);
  }
}

class Updates {
  constructor({directory, downloads, fetch, notify, feed = github, platform = process.platform, arch = process.arch, installer = null}) {
    Object.assign(this, {downloads, fetch, notify, feed, platform, arch});
    this.installer = installer;
    this.installing = false;
    this.file = path.join(directory, 'software-updates.json');
    this.cache = {auto: true, checked: 0, attempted: 0, release: null};
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (typeof saved.auto === 'boolean') this.cache.auto = saved.auto;
      if (saved.install === current && saved.platform === platform && saved.arch === arch && saved.feed === feed &&
          (!saved.release || packageName(saved.release.name, platform, arch, saved.release.version))) {
        Object.assign(this.cache, {checked: saved.checked, attempted: saved.attempted, release: saved.release, error:saved.error});
      }
    } catch { /* First launch or unreadable settings: check again. */ }
    this.checking = false;
    this.error = this.cache.error || '';
    this.downloaded = null;
    this.transfer = null;
  }
  state() {
    const {auto, checked, release} = this.cache;
    return {current, auto, checked, checking: this.checking, error: this.error,
      release: release && {version: release.version, notes: release.notes}, transfer: this.transfer,
      installing:this.installing, canInstall:Boolean(this.installer && this.transfer?.status === 'done' && installableZip(release))};
  }
  save() {
    const tmp = this.file + '.' + randomUUID();
    try {
      fs.mkdirSync(path.dirname(this.file), {recursive:true});
      fs.writeFileSync(tmp, JSON.stringify({...this.cache, error:this.error, feed:this.feed, install:current, platform:this.platform, arch:this.arch}));
      fs.renameSync(tmp, this.file);
    } finally { fs.rmSync(tmp, {force:true}); }
  }
  setAuto(value) {
    if (typeof value !== 'boolean') throw Error('检查更新设置无效');
    this.cache.auto = value;
    this.save();
    this.notify();
  }
  startup() {
    if (this.cache.auto && Date.now() - (this.cache.attempted || 0) >= day) return this.check();
  }
  async check() {
    if (this.installing || this.checking || this.transfer?.status === 'loading') return;
    this.checking = true;
    this.error = '';
    this.notify();
    try {
      this.cache.attempted = Date.now();
      if (new URL(this.feed).protocol !== 'https:') throw Error('更新源地址无效');
      const response = await this.fetch(this.feed, {signal: AbortSignal.timeout(15000), cache:'no-store',
        headers: {Accept:'application/json'}});
      if (response.status === 404) throw Error('更新源尚未公开或地址不存在（HTTP 404）');
      if (!response.ok) throw Error('更新源暂不可用（HTTP '+response.status+'）');
      const release = findUpdate(await response.json(), this.platform, this.arch);
      const previous = this.cache.release;
      if (['url','version','name','size','digest'].some(key => previous?.[key] !== release?.[key])) {
        const replaced = this.downloaded && previous.version === release?.version;
        this.resetDownload(replaced ? '安装包已更新，请重新下载' : null);
      }
      Object.assign(this.cache, {release, checked:Date.now()});
    } catch (err) {
      this.error = /^更新|^安装包/.test(err.message) ? err.message : '检查失败，请检查网络后重试';
    } finally {
      this.checking = false;
      try { this.save(); } catch { this.error = '更新设置保存失败'; }
      this.notify();
    }
  }
  resetDownload(message) {
    // Leave files in Downloads untouched. Only forget the obsolete selection.
    this.downloaded = null;
    this.transfer = message ? {status:'error', message} : null;
  }
  async reveal(show) {
    if (this.installing || this.checking || this.transfer?.status !== 'done') return;
    const file = this.downloaded;
    const {size, digest} = this.cache.release;
    let message;
    try {
      const info = await fs.promises.stat(file);
      if (!info.isFile() || !info.size || (size && info.size !== size)) message = '安装包已损坏，请重新下载';
      else if (digest) await verifyArchive(file, digest);
    } catch (error) {
      if (error.code === 'INVALID_UPDATE_ARCHIVE') message = error.message;
      else if (['ENOENT','ENOTDIR'].includes(error.code)) message = '找不到安装包，请重新下载';
      else throw error;
    }
    if (file !== this.downloaded) return;
    if (!message) return show(file);
    this.resetDownload(message);
    this.notify();
  }
  async install() {
    if (this.installing || this.checking || !this.state().canInstall) return;
    this.installing = true;
    this.error = '';
    this.notify();
    try { await this.installer({archive:this.downloaded, ...this.cache.release}); }
    catch (error) {
      if (error.code === 'INVALID_UPDATE_ARCHIVE') this.resetDownload(error.message);
      else this.error = '更新未完成：'+error.message;
    }
    finally { this.installing = false; this.notify(); }
  }
  async download() {
    const release = this.cache.release;
    if (this.installing || !release || this.checking || this.transfer?.status === 'loading') return;
    this.downloaded = null;
    this.transfer = {status:'loading', percent:null};
    this.notify();
    const temp = path.join(this.downloads, '.WormStudio-' + randomUUID() + '.part');
    try {
      if (!packageName(release.name, this.platform, this.arch, release.version) || !packageUrl(release.url)) throw Error('无效的安装包');
      await fs.promises.mkdir(this.downloads, {recursive:true});
      const abort = new AbortController();
      let timer;
      const reset = () => { clearTimeout(timer); timer = setTimeout(() => abort.abort(), 60000); };
      const hash = createHash('sha256');
      let received = 0, last = 0;
      try {
        reset();
        const response = await this.fetch(release.url, {signal:abort.signal, cache:'no-store'});
        if (!response.ok || !response.body) throw Error('下载请求失败');
        const total = release.size || Number(response.headers.get('content-length'));
        const meter = new Transform({transform:(chunk, encoding, next) => {
          received += chunk.length;
          hash.update(chunk);
          reset();
          if (total && Date.now() - last > 300) {
            last = Date.now();
            this.transfer.percent = Math.min(99, Math.floor(received * 100 / total));
            this.notify();
          }
          next(null, chunk);
        }});
        await pipeline(Readable.fromWeb(response.body), meter, fs.createWriteStream(temp, {flags:'wx'}));
        if (!received || (total && received !== total)) throw Error('安装包下载不完整');
      } finally { clearTimeout(timer); }
      if (release.digest && release.digest !== 'sha256:' + hash.digest('hex')) throw Error('安装包校验失败');
      const {name, ext} = path.parse(release.name);
      let destination;
      for (let i = 0; ; i++) {
        destination = path.join(this.downloads, name + (i ? ' (' + i + ')' : '') + ext);
        try { await saveVerifiedFile(temp, destination); break; }
        catch (err) { if (err.code !== 'EEXIST') throw err; }
      }
      this.downloaded = destination;
      this.transfer = {status:'done'};
    } catch (err) {
      this.transfer = {status:'error', message: /^安装包/.test(err.message) ? err.message : '下载失败，请检查网络和磁盘空间后重试'};
    } finally {
      await fs.promises.rm(temp, {force:true}).catch(() => {});
      this.notify();
    }
  }
}
module.exports = {Updates, findUpdate};
