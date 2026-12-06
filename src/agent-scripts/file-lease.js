// 在 MeshAgent 的 ES5 环境中执行，参数由服务端提供。
(function fileLeaseScript(args, done) {
  var fs = require('fs'),
    file = args.directory + '/' + args.temporary;
  if (!global._sharedDesktopUploads) global._sharedDesktopUploads = {};
  var leases = global._sharedDesktopUploads;
  if (args.operation === 'reserve') {
    if (fs.existsSync(file)) throw new Error('临时文件已存在');
    var lease = { at: Date.now() };
    leases[args.temporary] = lease;
    lease.timer = setInterval(function () {
      if (Date.now() - lease.at > 90000) {
        try {
          if (fs.existsSync(file)) fs.unlinkSync(file);
          clearInterval(lease.timer);
          delete leases[args.temporary];
        } catch (e) {}
      }
    }, 15000);
    done({ ok: true });
  } else if (args.operation === 'touch') {
    if (leases[args.temporary]) leases[args.temporary].at = Date.now();
    done({ ok: true });
  } else if (args.operation === 'remove') {
    try {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    } catch (e) {
      if (leases[args.temporary]) leases[args.temporary].at = 0;
      throw e;
    }
    if (leases[args.temporary]) {
      clearInterval(leases[args.temporary].timer);
      delete leases[args.temporary];
    }
    done({ ok: true });
  } else if (args.operation === 'finish') {
    if (!leases[args.temporary]) throw new Error('上传已过期');
    var stat = fs.statSync(file);
    if (stat.size !== args.size) throw new Error('文件长度不一致');
    if (args.uid !== undefined) {
      fs.chownSync(file, args.uid, args.gid);
      fs.chmodSync(file, 420);
    }
    var name = args.name,
      at = name.lastIndexOf('.'),
      ext = at > 0 ? name.substring(at) : '',
      stem = name.substring(0, name.length - ext.length),
      n = 1;
    while (fs.existsSync(args.directory + '/' + name)) {
      if (n > 10000) throw new Error('同名文件过多');
      name = stem + ' (' + n++ + ')' + ext;
    }
    fs.renameSync(file, args.directory + '/' + name);
    clearInterval(leases[args.temporary].timer);
    delete leases[args.temporary];
    done({ name: name, size: stat.size });
  }
});
