// 在 MeshAgent 的 ES5 环境中执行，参数由服务端提供。
(function stopGamepad(id) {
  var activeGamepad = global._sharedDesktopGamepad;
  if (activeGamepad && activeGamepad.id === id) {
    activeGamepad.stopped = true;
    activeGamepad.stoppedAt = Date.now();
    try {
      activeGamepad.child.stdin.write(Buffer.from('47500102000000000000000000000000', 'hex'));
    } catch (e) {}
    if (!activeGamepad.killTimer)
      activeGamepad.killTimer = setTimeout(function () {
        activeGamepad.killTimer = null;
        try {
          activeGamepad.child.kill();
        } catch (e) {}
        if (activeGamepad.finish) activeGamepad.finish();
      }, 1500);
  }
});
