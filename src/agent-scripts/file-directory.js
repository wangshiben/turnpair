// 在 MeshAgent 的 ES5 环境中执行，参数由服务端提供。
(function fileDirectoryScript(args, done) {
  var fs = require('fs'),
    uid,
    gid,
    base;
  if (process.platform === 'win32') {
    base = (process.env.PUBLIC || 'C:/Users/Public').split('\\').join('/') + '/Downloads/SharedDesktop';
  } else {
    uid = require('user-sessions').consoleUid();
    var rows = fs.readFileSync('/etc/passwd').toString().split('\n'),
      home;
    for (var i = 0; i < rows.length; i++) {
      var f = rows[i].split(':');
      if (parseInt(f[2]) === uid) {
        home = f[5];
        gid = parseInt(f[3]);
        break;
      }
    }
    if (!home || uid === 0) throw new Error('请先登录图形桌面用户');
    base = home + '/Downloads/SharedDesktop';
  }
  function mkdir(dir) {
    if (fs.existsSync(dir)) return;
    var parent = dir.substring(0, dir.lastIndexOf('/'));
    if (parent !== dir) mkdir(parent);
    fs.mkdirSync(dir);
    if (uid !== undefined) {
      fs.chownSync(dir, uid, gid);
      fs.chmodSync(dir, 493);
    }
  }
  mkdir(base);
  done({ path: base, uid: uid, gid: gid });
});
