// 在 MeshAgent 的 ES5 环境中执行，参数由服务端提供。
(function linuxClipboard(args, done) {
  var fs = require('fs'),
    uid = require('user-sessions').consoleUid(),
    xinfo = require('monitor-info').getXInfo(uid);
  if (!fs.existsSync('/usr/local/libexec/shared-desktop-clipboard'))
    throw new Error('GNOME X11 文字剪贴板组件尚未安装，请在被控端运行 npm run clipboard:install');
  var clipArgs = [args.writing ? 'write' : 'read'];
  var child = require('child_process').execFile(
    '/usr/bin/env',
    ['env', '--default-signal=TERM,INT,HUP', '/usr/local/libexec/shared-desktop-clipboard'].concat(
      clipArgs
    ),
    { uid: uid, env: { DISPLAY: xinfo.display, XAUTHORITY: xinfo.xauthority } }
  );
  var output = [],
    outputBytes = 0,
    stderr = '';
  var timeout = setTimeout(function () {
    try {
      child.kill();
    } catch (e) {}
    done(null, 'X11 剪贴板响应超时');
  }, 5000);
  child.stdout.on('data', function (v) {
    outputBytes += v.length;
    if (outputBytes > 32768) {
      try {
        child.kill();
      } catch (e) {}
      done(null, '文字剪贴板超过 32 KiB');
    } else output.push(v);
  });
  child.stderr.on('data', function (v) {
    stderr += v.toString();
    if (stderr.length > 4096) stderr = stderr.substring(0, 4096);
  });
  child.on('exit', function (code) {
    clearTimeout(timeout);
    if (code !== 0) {
      done(null, 'X11 剪贴板不可用或当前内容不是文字');
      return;
    }
    done(args.writing ? { ok: true } : { text: Buffer.concat(output).toString() });
  });
  if (args.writing)
    child.stdin.write(args.text, function () {
      this.end();
    });
});
