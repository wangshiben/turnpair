// 在 MeshAgent 的 ES5 环境中执行，参数由服务端提供。
(function clipboardReadScript(args, done, linuxClipboard) {
  if (process.platform === 'linux') {
    args.writing = false;
    linuxClipboard(args, done);
  } else {
    var c = require('clipboard');
    c.dispatchRead().then(
      function (text) {
        text = text === undefined || text === null ? '' : String(text);
        if (Buffer.from(text).length > 32768) {
          done(null, '文字剪贴板超过 32 KiB');
          return;
        }
        done({ text: text });
      },
      function () {
        done(null, '无法读取当前桌面的文字剪贴板');
      }
    );
  }
});
