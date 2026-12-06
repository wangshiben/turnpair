// 部署工具仅供操作员本地调用，未通过 HTTP 接口开放。
import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentRPC } from './agent-rpc.mjs';
import { MeshFiles } from './mesh-files.mjs';

const powershellJob = `if(process.platform!=='win32')throw new Error('Windows agent required');
  if(!global._sharedDesktopMaintenance)global._sharedDesktopMaintenance={};var jobs=global._sharedDesktopMaintenance;
  if(a.operation==='start'){
    jobs[a.id]={state:'preparing',stdout:'',stderr:'',startedAt:Date.now(),encoded:''};
    jobs[a.id].prepareTimer=setTimeout(function(){if(jobs[a.id]&&jobs[a.id].state==='preparing')delete jobs[a.id];},60000);done({state:'preparing'});
  }else if(a.operation==='chunk'){
    var j=jobs[a.id];if(!j||j.state!=='preparing')throw new Error('Invalid maintenance job');
    if(typeof a.chunk!=='string'||a.chunk.length>2000||j.encoded.length>100000)throw new Error('Maintenance script too large');
    j.encoded+=a.chunk;done({ok:true});
  }else if(a.operation==='run'){
    var job=jobs[a.id];if(!job||job.state!=='preparing')throw new Error('Invalid maintenance job');clearTimeout(job.prepareTimer);job.state='running';
    var fs=require('fs'),directory=process.env.SystemRoot+'/System32/config/systemprofile/SharedDesktopMaintenance';
    if(!fs.existsSync(directory))fs.mkdirSync(directory);
    job.file=directory+'/'+a.id+'.ps1';fs.writeFileSync(job.file,Buffer.concat([Buffer.from('fffe','hex'),Buffer.from(job.encoded,'base64')]));
    // Agent 会截断过长的进程参数，因此将临时脚本放在受保护的 SYSTEM 配置目录，进程退出后立即删除。
    var child=require('child_process').execFile(process.env.SystemRoot+'/System32/WindowsPowerShell/v1.0/powershell.exe',
      ['powershell.exe','-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',job.file]);delete job.encoded;
    job.child=child;job.timer=setTimeout(function(){try{child.kill();}catch(e){}job.state='timeout';},a.timeoutMs);
    child.stdout.on('data',function(v){if(job.stdout.length<131072)job.stdout+=v.toString();});
    child.stderr.on('data',function(v){if(job.stderr.length<32768)job.stderr+=v.toString();});
    child.on('exit',function(code){clearTimeout(job.timer);job.code=code;if(job.state==='running')job.state='complete';delete job.child;
      try{fs.unlinkSync(job.file);}catch(e){}
      setTimeout(function(){delete jobs[a.id];},60000);});done({state:'running'});
  }else if(a.operation==='poll'){
    var j=jobs[a.id];if(!j)throw new Error('Maintenance job expired');
    done({state:j.state,code:j.code,stdout:j.state==='running'?'':Buffer.from(j.stdout).toString('base64'),stderr:j.state==='running'?'':Buffer.from(j.stderr).toString('base64')});
  }else if(a.operation==='cancel'){var j=jobs[a.id];if(j){clearTimeout(j.prepareTimer);if(j.child)try{j.child.kill();}catch(e){}else delete jobs[a.id];}done({ok:true});}`;

export const psString = value => `'${String(value).replaceAll("'", "''")}'`;

export class WindowsMaintenance {
  constructor(config, mesh) { this.config = config; this.mesh = mesh; this.rpc = new AgentRPC(mesh); }
  async powershell(nodeId, source, { timeoutMs = 120_000 } = {}) {
    const id = randomUUID();
    const script = `$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; [Console]::OutputEncoding = [Text.Encoding]::UTF8;\n${source}`;
    try {
      await this.rpc.call(nodeId, powershellJob, { operation: 'start', id });
      // 控制消息的大小必须低于原生 Agent 的单条消息上限。
      const encoded = Buffer.from(script, 'utf16le').toString('base64');
      for (let at = 0; at < encoded.length; at += 2000) {
        await this.rpc.call(nodeId, powershellJob, { operation: 'chunk', id, chunk: encoded.slice(at, at + 2000) });
      }
      await this.rpc.call(nodeId, powershellJob, { operation: 'run', id, timeoutMs });
      const deadline = Date.now() + timeoutMs + 5000;
      while (Date.now() < deadline) {
        await delay(400);
        const result = await this.rpc.call(nodeId, powershellJob, { operation: 'poll', id });
        if (result.state === 'running') continue;
        result.stdout = Buffer.from(result.stdout || '', 'base64').toString('utf8');
        result.stderr = Buffer.from(result.stderr || '', 'base64').toString('utf8');
        if (result.state !== 'complete' || result.code !== 0) {
          throw new Error(`Windows maintenance failed (${result.state}, exit ${result.code}): ${result.stderr.slice(0, 4000)}`);
        }
        return result.stdout.replace(/^\uFEFF/, '').trim();
      }
      throw new Error('Windows maintenance timed out');
    } finally {
      await this.rpc.call(nodeId, powershellJob, { operation: 'cancel', id }).catch(() => {});
    }
  }
  async upload(nodeId, source, destination, { onProgress } = {}) {
    const match = destination.replaceAll('\\', '/').match(/^(C:\/ProgramData\/SharedDesktopAgent\/[A-Za-z0-9_./-]+)\/([A-Za-z0-9_.-]+)$/i);
    if (!match || match[1].split('/').includes('..') || match[2].startsWith('.')) throw new Error('Deployment destination must be inside C:/ProgramData/SharedDesktopAgent');
    const [, directory, name] = match;
    await this.powershell(nodeId, `New-Item -ItemType Directory -Force -Path ${psString(directory)} | Out-Null`);
    const stat = await fs.promises.stat(source), hash = createHash('sha256');
    const files = new MeshFiles(this.mesh, nodeId, this.config, AbortSignal.timeout(10 * 60_000));
    try {
      await files.connect(); await files.uploadStart(directory, name);
      let sent = 0;
      for await (const chunk of fs.createReadStream(source, { highWaterMark: 65536 })) {
        hash.update(chunk); await files.uploadChunk(chunk); sent += chunk.length;
        onProgress?.(sent, stat.size);
      }
      await files.uploadDone();
    } finally { files.close(); }
    const expected = hash.digest('hex');
    const actual = await this.powershell(nodeId, `(Get-FileHash -Algorithm SHA256 -LiteralPath ${psString(destination)}).Hash.ToLowerInvariant()`);
    if (actual !== expected) throw new Error('Windows deployment SHA-256 mismatch');
    return { bytes: stat.size, sha256: expected, destination };
  }
  close() { this.rpc.close(); }
}
