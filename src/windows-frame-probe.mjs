import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { HttpError } from './errors.mjs';
import { log } from './logging.mjs';

const prefix = 'SHARED_DESKTOP_FRAME_PROBE ';

// 此脚本仅由操作员使用的固定帧率测试接口发送。浏览器不能提供脚本、路径或可执行文件内容。
export function windowsProbeStartScript({ id, width, height, binary }) {
  if (!/^[a-f0-9-]{36}$/.test(id) || !Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) throw new Error('Invalid frame-test arguments');
  const encoded = binary.toString('base64');
  const filename = `frame-probe-${createHash('sha256').update(binary).digest('hex').slice(0, 16)}.exe`;
  return `(function(){
    var id='${id}', agent=require('MeshAgent');
    function report(value){value.id=id;agent.SendCommand({action:'msg',type:'console',value:'${prefix}'+JSON.stringify(value)});}
    try {
      if(process.platform!=='win32')throw new Error('Windows agent required');
      if(global._sharedDesktopFrameProbe)throw new Error('A desktop frame test is already running');
      var uid=require('user-sessions').consoleUid();
      if(uid==null||uid===0)throw new Error('No interactive Windows user is logged in');
      var fs=require('fs'), directory=process.env.ProgramData+'\\\\SharedDesktopAgent';
      if(!fs.existsSync(directory))fs.mkdirSync(directory);
      var executable=directory+'\\\\${filename}';
      if(!fs.existsSync(executable))fs.writeFileSync(executable,Buffer.from('${encoded}','base64'));
      var child=require('child_process').execFile(executable,['SharedDesktopFrameProbe.exe','--id',id,'--width','${width}','--height','${height}','--seconds','15'],{type:1,uid:uid});
      var active={id:id,child:child,pending:''};global._sharedDesktopFrameProbe=active;
      active.timer=setTimeout(function(){try{child.kill();}catch(e){}},20000);
      child.stdout.on('data',function(chunk){
        active.pending+=chunk.toString();
        if(active.pending.length>8192){active.pending='';return;}
        var at;
        while((at=active.pending.indexOf('\\n'))>=0){
          var line=active.pending.substring(0,at);active.pending=active.pending.substring(at+1);
          try{report(JSON.parse(line));}catch(e){}
        }
      });
      child.stderr.on('data',function(){});
      child.on('exit',function(code){
        clearTimeout(active.timer);if(active.killTimer)clearTimeout(active.killTimer);
        if(global._sharedDesktopFrameProbe===active)delete global._sharedDesktopFrameProbe;
        report({type:'closed',code:code});
      });
    }catch(e){report({type:'error',message:String(e)});}
  })()`;
}

export function windowsProbeStopScript(id) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid frame-test ID');
  return `(function(){var active=global._sharedDesktopFrameProbe;if(active&&active.id==='${id}'){
    try{active.child.stdin.write('stop\\n');}catch(e){}
    if(!active.killTimer)active.killTimer=setTimeout(function(){try{active.child.kill();}catch(e){}},2000);
  }})()`;
}

export class WindowsFrameProbe {
  constructor(config, mesh) {
    this.config = config; this.mesh = mesh; this.current = null;
    this.listener = message => this.receive(message);
    this.disconnected = () => {
      if (this.current?.live) this.fail(this.current, '控制通道已断开，桌面图案将在 15 秒内自动关闭。');
    };
    mesh.on?.('agentConsole', this.listener); mesh.on?.('disconnected', this.disconnected);
  }
  status(session) {
    const active = this.current?.sessionId === session.id ? this.current : null;
    return { available: true, reason: null, platform: 'win32', ...(active ? {
      id: active.id, state: active.state, sourceFps: active.sourceFps, sourceAverageFps: active.sourceAverageFps,
      totalFrames: active.totalFrames, marker: active.marker, screenRefreshHz: active.screenRefreshHz,
      startedAt: active.startedAt, durationSeconds: 15, message: active.message,
      remainingSeconds: Math.max(0, 15 - (Date.now() - Date.parse(active.startedAt)) / 1000),
    } : { state: 'idle' }) };
  }
  async start(session) {
    if (session.owner !== 'human' || session.desktop.state !== 'connected') throw new HttpError(409, 'probe_requires_human', '请先人工接管并连接桌面，再运行双端检测。');
    if (this.current?.live) throw new HttpError(409, 'probe_busy', '已有 Windows 双端检测正在运行，请先停止。');
    const active = this.current = { id: randomUUID(), sessionId: session.id, nodeId: session.desktop.nodeId, state: 'starting',
      width: session.desktop.frame.canvas.width, height: session.desktop.frame.canvas.height, live: true,
      sourceFps: null, sourceAverageFps: null, totalFrames: 0, marker: null, screenRefreshHz: null,
      startedAt: new Date().toISOString(), message: null };
    try {
      const binary = await fs.readFile(path.join(this.config.releaseDirectory || '.local/releases', 'SharedDesktopFrameProbe.exe'));
      if (binary.length < 64 || binary.subarray(0, 2).toString() !== 'MZ' || binary.length > 128 * 1024) throw new Error('Invalid bundled Windows FPS helper');
      await this.mesh.connect();
      if (active.state !== 'starting' || session.owner !== 'human' || session.desktop.state !== 'connected') return this.status(session);
      active.sent = true;
      await this.mesh.agentConsole(active.nodeId, windowsProbeStartScript({ ...active, binary }));
      if (active.state === 'starting') {
        active.readyTimer = setTimeout(() => {
          if (active.state === 'starting') { this.stop(active.sessionId); this.fail(active, 'Windows 桌面测试没有响应；请确认用户已登录且安全软件允许测试程序运行。'); }
        }, 10_000); active.readyTimer.unref();
      }
      log('frame_probe_started', { session: session.id, platform: 'win32', durationSeconds: 15 });
    } catch (error) {
      this.fail(active, error.code === 'ENOENT' ? 'Windows 帧率程序尚未构建，请更新服务端 Windows 包。' : 'Windows 帧率程序启动失败，请检查 Agent 连接。');
      throw new HttpError(409, 'windows_probe_start_failed', active.message);
    }
    return this.status(session);
  }
  receive(message) {
    const active = this.current;
    if (!active || message.nodeid !== active.nodeId || typeof message.value !== 'string' || !message.value.startsWith(prefix)) return;
    let data;
    try { data = JSON.parse(message.value.slice(prefix.length)); } catch { return; }
    if (data.id !== active.id) return;
    if (data.type === 'closed') {
      active.live = false; clearTimeout(active.timer); clearTimeout(active.readyTimer);
      if (['running', 'starting'].includes(active.state)) this.fail(active, 'Windows 桌面测试进程提前退出，请检查显示会话。');
      log('frame_probe_closed', { session: active.sessionId, platform: 'win32', state: active.state, sourceAverageFps: active.sourceAverageFps });
      return;
    }
    if (!['starting', 'running'].includes(active.state)) return;
    if (data.type === 'error') { this.fail(active, `Windows 检测失败：${String(data.message || '未知错误').slice(0, 240)}`); return; }
    if (data.type === 'ready' && active.state === 'starting') {
      const marker = data.marker;
      if (!marker || marker.size !== 32 || !Number.isInteger(marker.x) || !Number.isInteger(marker.y) || marker.x < 0 || marker.y < 0 || marker.x + 32 > active.width || marker.y + 32 > active.height) {
        this.stop(active.sessionId); this.fail(active, 'Windows 测试图案坐标与采集画面不匹配。'); return;
      }
      clearTimeout(active.readyTimer);
      active.marker = marker; active.state = 'running'; active.startedAt = new Date().toISOString();
      active.screenRefreshHz = Number.isFinite(data.screenRefreshHz) && data.screenRefreshHz > 1 ? data.screenRefreshHz : null;
      active.timer = setTimeout(() => { this.stop(active.sessionId); this.fail(active, 'Windows 帧率样本回传超时，检测已停止。'); }, 18_000);
      active.timer.unref();
    }
    if (data.type === 'sample' || data.type === 'complete') {
      if (!Number.isFinite(data.fps) || data.fps < 0 || data.fps > 1000 || !Number.isFinite(data.averageFps) || data.averageFps < 0 || data.averageFps > 1000 || !Number.isInteger(data.frames) || data.frames < 0) return;
      active.sourceFps = data.fps; active.sourceAverageFps = data.averageFps; active.totalFrames = data.frames;
      if (data.type === 'complete') { active.state = 'complete'; clearTimeout(active.timer); clearTimeout(active.readyTimer); }
    }
  }
  fail(active, message) {
    active.state = 'error'; active.message = message; active.live = false;
    clearTimeout(active.timer); clearTimeout(active.readyTimer);
    // 原生进程和 Agent 的看门狗仍会限制远程进程的运行时长。
  }
  stop(sessionId) {
    const active = this.current;
    if (!active || active.sessionId !== sessionId || !active.live) return;
    if (['starting', 'running'].includes(active.state)) active.state = 'stopped';
    clearTimeout(active.timer); clearTimeout(active.readyTimer);
    if (!active.sent) { active.live = false; return; }
    void this.mesh.agentConsole(active.nodeId, windowsProbeStopScript(active.id)).catch(() => {});
  }
  close() {
    if (this.current) this.stop(this.current.sessionId);
    this.mesh.off?.('agentConsole', this.listener); this.mesh.off?.('disconnected', this.disconnected);
  }
}
