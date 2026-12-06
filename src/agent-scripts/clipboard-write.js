// 在 MeshAgent 的 ES5 环境中执行，参数由服务端提供。
(function clipboardWriteScript(args, done, linuxClipboard) {
  var c = require('clipboard');
  if (process.platform === 'win32') {
    var child = require('ScriptContainer').Create({
      sessionId: require('user-sessions').consoleUid(),
    });
    var timer = setTimeout(function () {
      try {
        child.exit();
      } catch (e) {}
      done(null, '写入剪贴板超时');
    }, 5000);
    child.on('data', function (v) {
      clearTimeout(timer);
      try {
        child.exit();
      } catch (e) {}
      if (v === true) done({ ok: true });
      else done(null, '写入剪贴板失败');
    });
    child.on('exit', function () {
      clearTimeout(timer);
      done(null, '剪贴板进程提前退出');
    });
    child.ExecuteString(
      "require('ScriptContainer').on('data',function(v){try{require('clipboard')(v);require('ScriptContainer').send(true);}catch(e){require('ScriptContainer').send(false);}});"
    );
    child.send(args.text);
  } else if (process.platform === 'linux') {
    args.writing = true;
    linuxClipboard(args, done);
  } else {
    c.dispatchWrite(args.text);
    done({ ok: true });
  }
});
