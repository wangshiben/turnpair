// 在 MeshAgent 的 ES5 环境中执行，参数由服务端提供。
(function nativeMedia(args, done) {
  if (process.platform !== 'win32') throw new Error('Native video currently requires Windows');
  var fs = require('fs'),
    job = global._sharedDesktopNativeVideo;
  var cancelled =
      global._sharedDesktopNativeVideoCancelled || (global._sharedDesktopNativeVideoCancelled = {}),
    now = Date.now();
  for (var cancelledId in cancelled) {
    if (now - cancelled[cancelledId] > 300000) delete cancelled[cancelledId];
  }
  if (args.operation === 'stop') {
    cancelled[args.id] = now;
    if (job && job.id === args.id) {
      try {
        job.child.kill();
      } catch (e) {}
      delete global._sharedDesktopNativeVideo;
    }
    done({ ok: true });
  } else {
    if (cancelled[args.id]) throw new Error('Native capture lease was cancelled');
    if (job) throw new Error('Native capture is already running');
    var exe = process.env.ProgramFiles + '\\SharedDesktopAgent\\native-video\\' + args.filename;
    if (
      !fs.existsSync(exe) ||
      require('SHA256Stream').create().syncHash(fs.readFileSync(exe)).toString('hex').toLowerCase() !==
        args.sha256
    )
      throw new Error('Native video is not deployed or hash does not match');
    var uid = require('user-sessions').consoleUid();
    if (uid == null || uid === 0) throw new Error('No interactive Windows user');
    var child = require('child_process').execFile(exe, ['SharedDesktopCapture.exe'], {
      type: 1,
      uid: uid,
    });
    var active = { id: args.id, child: child };
    global._sharedDesktopNativeVideo = active;
    child.stdout.on('data', function () {});
    child.stderr.on('data', function () {});
    child.on('exit', function () {
      if (global._sharedDesktopNativeVideo === active) delete global._sharedDesktopNativeVideo;
    });
    child.stdin.write(args.config);
    done({ started: true });
  }
});
