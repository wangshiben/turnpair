import http from 'node:http';
import https from 'node:https';
import { pipeline } from 'node:stream/promises';
import { managementTheme } from './management-theme.mjs';

export const managementPath = '/management/';

// MeshCentral 默认租户使用根路径。为网页添加路径前缀时保留原 Agent 地址、租户标识、账户和控制连接。
function browserHtml(html, upstreamPath) {
  const escaped = upstreamPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return html
    .replace(/(\b(?:href|src|action)\s*=\s*["']?)\/(?!\/)/gi, `$1${managementPath}`)
    .replace(new RegExp(`(\\bvar domainUrl\\s*=\\s*['"])${escaped}(['"])`, 'g'), `$1${managementPath}$2`)
    .replace(/\bvar serverPublicNamePort\s*=\s*['"][^'"\r\n]*['"]/g, 'var serverPublicNamePort = window.location.host')
    .replace('serverinfo = message.serverinfo;', `serverinfo = message.serverinfo;
                    serverinfo.name = window.location.hostname;
                    serverinfo.port = Number(window.location.port || (window.location.protocol === 'https:' ? 443 : 80));
                    serverinfo.https = window.location.protocol === 'https:';`)
    .replace(/window\.location\.origin\s*\+\s*'\?node=/g, `window.location.origin + '${managementPath}?node=`)
    .replace(/<\/head>/i, `${managementTheme}</head>`);
}

export class ManagementProxy {
  requests = new Set();
  sockets = new Set();
  clients = new Map();
  constructor(config) { this.config = config; }

  target(requestUrl) {
    const base = this.config.meshUrl;
    // 只在已配置的上游地址后拼接路径，防止浏览器提供的 // 或 .. 将请求转向其他服务器或租户。
    const suffix = requestUrl.slice(managementPath.length);
    const url = new URL(base.href);
    const split = suffix.indexOf('?');
    url.pathname = base.pathname + (split < 0 ? suffix : suffix.slice(0, split));
    url.search = split < 0 ? '' : suffix.slice(split);
    if (!url.pathname.startsWith(base.pathname)) throw new Error('Invalid management path');
    return url;
  }

  headers(req, target, upgrade = false) {
    const headers = { ...req.headers, host: target.host, 'accept-encoding': 'identity' };
    delete headers.authorization;
    delete headers['x-meshauth'];
    for (const name of Object.keys(headers)) if (name.startsWith('x-forwarded-')) delete headers[name];
    // 避免将工作台登录令牌转发给上游应用。
    if (headers.cookie) headers.cookie = headers.cookie.split(';').filter(part => !part.trim().startsWith('desktop_session=')).join(';');
    if (headers.origin) headers.origin = target.origin;
    if (headers.referer) delete headers.referer;
    if (!upgrade) { delete headers.connection; delete headers.upgrade; }
    return headers;
  }

  responseHeaders(headers, target, request) {
    // MeshCentral 使用普通表单导航。使用 no-referrer 会使 Chromium 在这些 POST 请求中发送 Origin: null，same-origin 可保留 CSRF 来源校验。
    const result = { ...headers, 'cache-control': 'no-store', 'referrer-policy': 'same-origin' };
    delete result['transfer-encoding'];
    delete result.connection;
    if (result.location) {
      const destination = new URL(result.location, target);
      if (destination.origin === this.config.meshUrl.origin && destination.pathname.startsWith(this.config.meshUrl.pathname)) {
        result.location = managementPath + destination.pathname.slice(this.config.meshUrl.pathname.length) + destination.search + destination.hash;
      }
    }
    if (result['set-cookie']) result['set-cookie'] = result['set-cookie'].map(cookie => {
      cookie = cookie.replace(/;\s*Domain=[^;]*/gi, '');
      // MeshCentral 在自己的 HTTPS 端口上服务，因此给会话 Cookie 设置 Secure。网关通过 HTTP 提供访问时，转发该属性会使浏览器静默丢弃 Cookie，后续控制 WebSocket 会报 noauth。
      if (!request?.socket?.encrypted) cookie = cookie.replace(/;\s*Secure\b/gi, '');
      return /;\s*Path=/i.test(cookie)
        ? cookie.replace(/;\s*Path=[^;]*/i, `; Path=${managementPath}`)
        : `${cookie}; Path=${managementPath}`;
    });
    return result;
  }

  request(req, target, upgrade = false) {
    const transport = target.protocol === 'https:' ? https : http;
    const upstream = transport.request(target, { method: req.method, headers: this.headers(req, target, upgrade), ca: this.config.ca });
    this.requests.add(upstream);
    upstream.once('close', () => this.requests.delete(upstream));
    upstream.setTimeout(30_000, () => upstream.destroy(new Error('Management upstream timed out')));
    return upstream;
  }

  async forward(req, res) {
    const target = this.target(req.url), upstream = this.request(req, target);
    const abort = () => upstream.destroy();
    res.once('close', abort);
    // 管理应用自行提供 CSP，以支持上游网页的内联脚本。其他路由继续使用工作台的严格 CSP。
    res.removeHeader('Content-Security-Policy');
    try {
      await new Promise((resolve, reject) => {
        upstream.once('error', reject);
        upstream.once('response', async response => {
          try {
            const headers = this.responseHeaders(response.headers, target, req);
            if (req.method !== 'HEAD' && /text\/html/i.test(headers['content-type'] || '')) {
              const chunks = []; let size = 0;
              for await (const chunk of response) {
                size += chunk.length;
                if (size > 16 * 1024 * 1024) throw new Error('Management page exceeds size limit');
                chunks.push(chunk);
              }
              const html = browserHtml(Buffer.concat(chunks).toString('utf8'), this.config.meshUrl.pathname);
              delete headers['content-encoding'];
              delete headers.etag;
              headers['content-length'] = Buffer.byteLength(html);
              res.writeHead(response.statusCode, headers); res.end(html);
            } else {
              res.writeHead(response.statusCode, headers);
              await pipeline(response, res);
            }
            resolve();
          } catch (error) { reject(error); }
        });
        req.once('error', reject);
        req.pipe(upstream);
      });
    } finally { res.off('close', abort); }
  }

  upgrade(req, socket, head, actorId) {
    this.clients.set(socket, actorId);
    socket.once('close', () => this.clients.delete(socket));
    const target = this.target(req.url), upstream = this.request(req, target, true);
    const abort = () => upstream.destroy();
    socket.once('close', abort);
    upstream.once('error', () => { if (!socket.destroyed) socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n'); });
    upstream.once('response', response => {
      response.resume();
      socket.end(`HTTP/1.1 ${response.statusCode} Upgrade rejected\r\nConnection: close\r\n\r\n`);
    });
    upstream.once('upgrade', (response, peer, upstreamHead) => {
      upstream.setTimeout(0);
      socket.off('close', abort);
      this.sockets.add(socket); this.sockets.add(peer);
      socket.once('error', () => peer.destroy());
      peer.once('error', () => socket.destroy());
      socket.once('close', () => { this.sockets.delete(socket); peer.destroy(); });
      peer.once('close', () => { this.sockets.delete(peer); socket.destroy(); });
      // 保留握手中重复出现的响应头，包括上游设置的 Cookie。
      const lines = [`HTTP/1.1 ${response.statusCode} ${response.statusMessage}`];
      for (let i = 0; i < response.rawHeaders.length; i += 2) lines.push(`${response.rawHeaders[i]}: ${response.rawHeaders[i + 1]}`);
      socket.write(lines.join('\r\n') + '\r\n\r\n');
      if (head.length) peer.write(head);
      if (upstreamHead.length) socket.write(upstreamHead);
      socket.pipe(peer).pipe(socket);
    });
    socket.once('error', abort);
    upstream.end();
  }

  actorClosed(actorId) {
    for (const [socket, owner] of this.clients) if (owner === actorId) socket.destroy();
  }

  close() {
    for (const request of this.requests) request.destroy();
    for (const socket of this.sockets) socket.destroy();
  }
}
