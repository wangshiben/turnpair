const $ = id => document.getElementById(id);
const bytes = n => n >= 1048576 ? `${(n / 1048576).toFixed(1)} MiB` : n >= 1024 ? `${(n / 1024).toFixed(1)} KiB` : `${n} B`;

export class DesktopSharingUI {
  constructor({ canControl, getSession, input }) {
    this.canControl = canControl; this.getSession = getSession; this.input = input;
    this.epoch = 0; this.jobs = []; this.busy = false; this.maxFileBytes = 1073741824;
    $('clipboard-sync').onchange = () => { this.local = this.remote = undefined; this.clipStatus($('clipboard-sync').checked ? '正在建立同步基线…' : '自动同步已关闭'); void this.sync(); };
    $('clipboard-send').onclick = () => void this.manualSend();
    $('clipboard-get').onclick = () => void this.manualGet();
    $('clipboard-copy').onclick = () => void this.copy();
    $('files-refresh').onclick = () => void this.refresh();
    $('files-choose').onclick = () => $('files-input').click();
    $('files-input').onchange = () => { this.enqueue([...$('files-input').files]); $('files-input').value = ''; };
    for (const target of [$('viewport'), $('file-drop')]) {
      target.addEventListener('dragover', event => {
        if (!event.dataTransfer.types.includes('Files')) return;
        event.preventDefault(); event.dataTransfer.dropEffect = this.canControl() ? 'copy' : 'none'; target.classList.add('file-dragover');
      });
      target.addEventListener('dragleave', event => { if (!target.contains(event.relatedTarget)) target.classList.remove('file-dragover'); });
      target.addEventListener('drop', event => {
        if (!event.dataTransfer.types.includes('Files')) return;
        event.preventDefault(); target.classList.remove('file-dragover'); this.enqueue([...event.dataTransfer.files]);
      });
    }
    // 文件拖到接收区域外时，阻止浏览器打开该文件并离开当前页面。
    window.addEventListener('dragover', e => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); });
    window.addEventListener('drop', e => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); });
    setInterval(() => void this.sync(), 1200);
    window.addEventListener('focus', () => void this.sync());
  }
  clipStatus(text) { $('clipboard-status').textContent = text; }
  fileStatus(text) { $('files-status').textContent = text; }
  update() {
    const s = this.getSession(), active = Boolean(this.canControl()), key = active ? `${s.id}:${s.generation}` : null;
    if (this.key !== key) { this.reset(); this.key = key; }
    for (const id of ['clipboard-send', 'clipboard-get', 'clipboard-sync', 'files-refresh', 'files-choose', 'files-input']) $(id).disabled = !active;
    if (!active) { this.clipStatus('接管桌面后可使用'); this.fileStatus('接管桌面后可传输文件'); }
    else if (!this.ready) { this.ready = true; this.clipStatus('手动收发，或开启自动同步'); this.fileStatus('把文件拖到画面或下方区域即可上传'); }
  }
  reset() {
    this.epoch++; this.ready = false; this.local = this.remote = undefined;
    $('clipboard-sync').checked = false; $('clipboard-text').value = '';
    this.abort?.abort(); this.xhr?.abort();
    for (const job of this.jobs) if (job.state === 'waiting') { job.state = 'cancelled'; job.label.textContent = `${job.file.name} · 已取消`; job.cancel.disabled = true; }
    $('files-list').replaceChildren(); delete $('files-path').dataset.ready; $('files-path').textContent = '连接并接管后，刷新查看接收位置';
  }
  async request(operation, { method = 'GET', data, signal } = {}) {
    if (!this.canControl()) throw new Error('请先接管桌面');
    const s = this.getSession(), epoch = this.epoch;
    const response = await fetch(`/api/sessions/${s.id}/${operation}?generation=${s.generation}`, {
      method, headers: data === undefined ? {} : { 'Content-Type': 'application/json' }, body: data === undefined ? undefined : JSON.stringify(data),
      signal: signal || AbortSignal.timeout(20000),
    });
    const value = await response.json();
    if (epoch !== this.epoch || !this.canControl()) throw new Error('控制权已变化，操作已取消');
    if (!response.ok) throw new Error(value.message || '操作失败');
    return value;
  }
  validateText(text) { if (new TextEncoder().encode(text).length > 32768 || text.includes('\0')) throw new Error('仅支持文字，最大 32 KiB，不支持 NUL 字符'); return text; }
  async locked(fn) {
    if (this.busy) return false;
    this.busy = true; const epoch = this.epoch;
    try { await fn(epoch); return true; }
    catch (error) { if (epoch === this.epoch) this.clipStatus(error.message); return false; }
    finally { this.busy = false; }
  }
  async manualSend() {
    await this.locked(async () => { const text = this.validateText($('clipboard-text').value); await this.request('clipboard', { method: 'PUT', data: { text } }); this.remote = text; this.clipStatus('已写入远端文字剪贴板'); });
  }
  async manualGet() {
    await this.locked(async () => { const { text } = await this.request('clipboard'); $('clipboard-text').value = text; this.remote = text; this.clipStatus('已读取远端文字，可点击「复制到本机」'); });
  }
  async copy() {
    try { await navigator.clipboard.writeText($('clipboard-text').value); this.clipStatus('已复制到本机剪贴板'); }
    catch { $('clipboard-text').focus(); $('clipboard-text').select(); this.clipStatus('浏览器未授权剪贴板，请按 Ctrl+C 复制选中文字'); }
  }
  async sync() {
    if (!$('clipboard-sync').checked || !this.canControl() || document.hidden || !document.hasFocus() || this.busy) return;
    if (!window.isSecureContext || !navigator.clipboard?.readText) { $('clipboard-sync').checked = false; this.clipStatus('自动同步需 HTTPS，请使用手动收发或切换 HTTPS 工作台'); return; }
    await this.locked(async epoch => {
      this.abort = new AbortController();
      const local = this.validateText(await navigator.clipboard.readText());
      if (epoch !== this.epoch || !$('clipboard-sync').checked) return;
      const { text: remote } = await this.request('clipboard', { signal: this.abort.signal });
      if (epoch !== this.epoch || !$('clipboard-sync').checked || document.hidden || !document.hasFocus()) return;
      if (this.local === undefined || this.remote === undefined) {
        this.local = local; this.remote = remote; this.clipStatus('双向同步中 · 首次连接保留两端原有内容'); return;
      }
      if (local !== this.local) {
        await this.request('clipboard', { method: 'PUT', data: { text: local }, signal: this.abort.signal });
        this.local = this.remote = local; this.clipStatus('本机 → 远端 · 文字已同步');
      } else if (remote !== this.remote) {
        await navigator.clipboard.writeText(remote);
        if (epoch !== this.epoch) return;
        this.local = this.remote = remote; $('clipboard-text').value = remote; this.clipStatus('远端 → 本机 · 文字已同步');
      }
    });
    // 读取权限被拒后，避免每秒重新弹出权限提示。
    if (/permission|denied|allowed|授权/i.test($('clipboard-status').textContent)) $('clipboard-sync').checked = false;
  }
  paste() {
    if (!$('clipboard-sync').checked) return false;
    if (this.busy) { this.clipStatus('剪贴板正在同步，请稍后再粘贴'); return true; }
    const epoch = this.epoch;
    this.input({ type: 'key_up', keyCode: 17 });
    void this.locked(async () => {
      const text = this.validateText(await navigator.clipboard.readText());
      if (epoch !== this.epoch) return;
      await this.request('clipboard', { method: 'PUT', data: { text } });
      this.local = this.remote = text;
      if (epoch === this.epoch) this.input({ type: 'key', keys: ['CTRL', 'V'] });
      this.clipStatus('本机文字已同步并粘贴到远端');
    });
    return true;
  }
  enqueue(files) {
    if (!this.canControl()) { this.fileStatus('请先接管桌面再上传文件'); return; }
    if (files.length > 100 || this.jobs.filter(j => ['waiting', 'uploading'].includes(j.state)).length + files.length > 100) { this.fileStatus('单次队列最多 100 个文件'); return; }
    for (const file of files) {
      const row = document.createElement('li'), label = document.createElement('span'), progress = document.createElement('progress'), cancel = document.createElement('button');
      progress.max = 100; progress.value = 0; cancel.textContent = '取消'; cancel.className = 'quiet';
      label.textContent = `${file.name} · ${bytes(file.size)} · 等待上传`; row.append(label, progress, cancel); $('files-progress').append(row);
      const job = { file, row, label, progress, cancel, state: 'waiting', epoch: this.epoch };
      cancel.onclick = () => { job.state = 'cancelled'; if (job.xhr) job.xhr.abort(); label.textContent = `${file.name} · 已取消`; cancel.disabled = true; };
      this.jobs.push(job);
    }
    while (this.jobs.length > 100 && !['waiting', 'uploading'].includes(this.jobs[0].state)) this.jobs.shift().row.remove();
    void this.uploadNext();
  }
  async uploadNext() {
    if (this.uploading) return;
    this.uploading = true;
    try {
      for (const job of this.jobs) {
        if (job.state !== 'waiting') continue;
        if (job.epoch !== this.epoch || !this.canControl()) { job.cancel.click(); continue; }
        job.state = 'uploading';
        try {
          if (job.file.size > this.maxFileBytes) throw new Error(`单文件上限 ${bytes(this.maxFileBytes)}`);
          if (!$('files-path').dataset.ready) await this.refresh(true);
          if (job.epoch !== this.epoch || job.state === 'cancelled') throw new Error('已取消或控制权已变化');
          const result = await this.upload(job);
          job.state = 'complete'; job.progress.value = 100;
          job.label.textContent = `${result.name} · ${bytes(result.size)} · 已保存`;
          this.fileStatus('上传完成，可在接收目录中查看');
        } catch (error) { job.state = 'cancelled'; job.label.textContent = `${job.file.name} · ${error.message}`; }
        finally { job.cancel.disabled = true; }
      }
      if (this.canControl()) await this.refresh();
    } finally { this.uploading = false; }
  }
  upload(job) {
    return new Promise((resolve, reject) => {
      const s = this.getSession(), xhr = this.xhr = job.xhr = new XMLHttpRequest();
      xhr.open('PUT', `/api/sessions/${s.id}/files/${encodeURIComponent(job.file.name)}?generation=${s.generation}`);
      xhr.timeout = 30 * 60 * 1000; xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = e => { if (e.lengthComputable) { job.progress.value = e.loaded / e.total * 100; job.label.textContent = `${job.file.name} · ${Math.round(job.progress.value)}%${e.loaded === e.total ? ' · 远端保存中' : ''}`; } };
      xhr.onload = () => { try { const data = JSON.parse(xhr.responseText); if (xhr.status >= 300) throw new Error(data.message || '上传失败'); if (job.epoch !== this.epoch || job.state === 'cancelled') throw new Error('已取消或控制权已变化'); resolve(data); } catch (e) { reject(e); } };
      xhr.onerror = () => reject(new Error('上传连接中断')); xhr.ontimeout = () => reject(new Error('上传超时')); xhr.onabort = () => reject(new Error('已取消'));
      xhr.send(job.file);
    });
  }
  async refresh(throwError = false) {
    const epoch = this.epoch;
    try {
      const value = await this.request('files');
      $('files-path').textContent = value.path; $('files-path').dataset.ready = '1'; this.maxFileBytes = value.maxFileBytes;
      $('files-list').replaceChildren(...value.files.map(file => {
        const li = document.createElement('li'), name = document.createElement('span'), link = document.createElement('a');
        name.textContent = `${file.name} · ${bytes(file.size)}`; link.textContent = '下载'; link.download = file.name;
        const s = this.getSession(); link.href = `/api/sessions/${s.id}/files/${encodeURIComponent(file.name)}?generation=${s.generation}`;
        li.append(name, link); return li;
      }));
      if (!value.files.length) { const li = document.createElement('li'); li.textContent = '接收目录暂无文件'; $('files-list').append(li); }
      this.fileStatus(`可拖入多个文件 · 单文件上限 ${bytes(this.maxFileBytes)}`);
    } catch (error) { if (epoch === this.epoch) this.fileStatus(error.message); if (throwError) throw error; }
  }
}
