// SPDX-License-Identifier: MIT
import fs from 'node:fs';
import path from 'node:path';
import { isIPv4 } from 'node:net';
import { spawn } from 'node:child_process';
import { HttpError } from './errors.mjs';

export function rtcSettings(settings) {
  if (!settings) return null;
  const { publicIp, minPort, maxPort } = settings;
  if (
    (publicIp && !isIPv4(publicIp)) ||
    !Number.isInteger(minPort) ||
    !Number.isInteger(maxPort) ||
    minPort < 1024 ||
    maxPort > 65535 ||
    minPort > maxPort
  )
    throw new Error('Invalid native WebRTC UDP port range or publicIp');
  const executable = path.resolve(
    '.local/runtime',
    process.platform === 'win32' ? 'media-rtc.exe' : 'media-rtc'
  );
  return fs.existsSync(executable) ? { executable, minPort, maxPort, publicIp } : null;
}

// 每个已鉴权的视频租约独占一个通过标准输入输出通信的子进程。观看端可提供 SDP offer，进程参数和网络配置由本机决定。
export class MediaRtc {
  constructor(settings, sdp, onEvent, signal) {
    if (
      typeof sdp !== 'string' ||
      sdp.length > 65536 ||
      !sdp.startsWith('v=0') ||
      !/^m=application /m.test(sdp)
    ) {
      throw new HttpError(400, 'invalid_sdp', 'Invalid WebRTC data channel offer');
    }
    const { executable, ...network } = settings;
    this.child = spawn(executable, [], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const answer = Promise.withResolvers();
    this.answer = answer.promise;
    let buffered = '';
    const end = () => {
      if (this.closed) return;
      this.closed = true;
      this.ready = false;
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
      answer.reject(new HttpError(503, 'rtc_unavailable', 'WebRTC negotiation ended'));
      this.child.kill();
      onEvent('closed');
    };
    this.close = end;
    const abort = () => end();
    const timeout = setTimeout(end, 12000);
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (data) => {
      buffered += data;
      if (buffered.length > 131072) return end();
      let newline;
      while ((newline = buffered.indexOf('\n')) >= 0) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        try {
          const message = JSON.parse(line);
          if (message.type === 'answer' && typeof message.sdp === 'string') answer.resolve(message.sdp);
          if (message.type === 'ready') {
            clearTimeout(timeout);
            this.ready = true;
            onEvent('ready');
          }
          if (message.type === 'keyframe') onEvent('keyframe');
        } catch {
          return end();
        }
      }
    });
    this.child.once('exit', end);
    this.child.once('error', end);
    this.child.stdin.on('error', end);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) end();
    else this.child.stdin.write(JSON.stringify({ ...network, sdp }) + '\n');
  }

  get bufferedAmount() {
    return this.child.stdin.writableLength;
  }

  send(packet) {
    const length = Buffer.allocUnsafe(4);
    length.writeUInt32BE(packet.length);
    const pipe = this.child.stdin;
    pipe.cork();
    pipe.write(length);
    pipe.write(packet);
    pipe.uncork();
  }
}
