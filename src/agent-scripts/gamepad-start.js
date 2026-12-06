// 在 MeshAgent 的 ES5 环境中执行，参数由服务端提供。
(function startGamepad(args) {
  var id = args.id,
    agent = require('MeshAgent'),
    active,
    fs,
    directory,
    executable;
  function report(v) {
    v.id = id;
    return agent.SendCommand({
      action: 'msg',
      type: 'console',
      value: 'SHARED_DESKTOP_GAMEPAD ' + JSON.stringify(v),
    });
  }
  function flushTrace() {
    if (!active || !active.traceEvents || !active.traceEvents.length) return;
    var value = {
      type: 'trace',
      events: active.traceEvents,
      agentWall: Date.now(),
      agentReceived: active.traceReceives || [],
      dropped: active.traceDropped || 0,
      batch: ++active.traceBatch,
    };
    if (report(value) !== false) {
      active.traceEvents = [];
      active.traceReceives = [];
      active.traceDropped = 0;
    }
  }
  function removeStaging() {
    if (!directory) return;
    // Only remove this lease's expected file and newly created directory; never delete a tree recursively.
    try {
      if (executable) fs.unlinkSync(executable);
    } catch (ignore) {}
    try {
      fs.rmdirSync(directory);
    } catch (ignore) {}
    executable = null;
    directory = null;
  }
  function clearTimers(activeGamepad) {
    try {
      if (activeGamepad.watchdog) clearInterval(activeGamepad.watchdog);
    } catch (e) {}
    activeGamepad.watchdog = null;
    try {
      if (activeGamepad.killTimer) clearTimeout(activeGamepad.killTimer);
    } catch (e) {}
    activeGamepad.killTimer = null;
    try {
      if (activeGamepad.traceTimer) clearInterval(activeGamepad.traceTimer);
    } catch (e) {}
    activeGamepad.traceTimer = null;
  }
  try {
    if (process.platform !== args.platform) throw new Error('Agent platform does not match');
    var previous = global._sharedDesktopGamepad;
    if (previous && previous.stopped && Date.now() - (previous.stoppedAt || previous.last) > 10000) {
      try {
        previous.child.kill();
      } catch (e) {}
      clearTimers(previous);
      if (global._sharedDesktopGamepad === previous) delete global._sharedDesktopGamepad;
    }
    if (global._sharedDesktopGamepad) {
      report({
        type: 'error',
        code: 'already_attached',
        message: 'A remote gamepad is already attached',
      });
      return;
    }
    // 只注册一次。输入通过固定格式的数据消息传递，避免为每次手柄采样执行和审计控制台命令。
    if (!global._sharedDesktopGamepadInput1) {
      agent.AddCommandHandler(function (cmd) {
        if (
          !cmd ||
          cmd.action !== 'msg' ||
          cmd.type !== 'shared-desktop-gamepad' ||
          typeof cmd.rights !== 'number' ||
          (cmd.rights & 24) !== 24 ||
          typeof cmd.sessionid !== 'string'
        )
          return;
        var activeGamepad = global._sharedDesktopGamepad;
        if (
          !activeGamepad ||
          activeGamepad.stopped ||
          activeGamepad.id !== cmd.id ||
          (activeGamepad.inputSession && activeGamepad.inputSession !== cmd.sessionid)
        )
          return;
        var hex = cmd.packet;
        if (typeof hex !== 'string' || !(/^[a-f0-9]{32}$/.test(hex) || /^[a-f0-9]{64}$/.test(hex))) return;
        if (
          hex.length === 32
            ? hex.substring(0, 8) !== '47500101'
            : hex.substring(0, 8) !== '47500103' || hex.substring(32, 40) !== '47500101'
        )
          return;
        activeGamepad.inputSession = cmd.sessionid;
        activeGamepad.last = Date.now();
        if (
          cmd.tracing === true &&
          typeof cmd.sequence === 'number' &&
          cmd.sequence >= 0 &&
          cmd.sequence <= 4294967295 &&
          cmd.sequence % 1 === 0
        ) {
          if (!activeGamepad.traceReceives) activeGamepad.traceReceives = [];
          if (activeGamepad.traceReceives.length < 128)
            activeGamepad.traceReceives.push([cmd.sequence, Date.now()]);
        }
        activeGamepad.child.stdin.write(Buffer.from(hex, 'hex'));
      });
      global._sharedDesktopGamepadInput1 = true;
    }

    // Pinned MeshAgent's Windows fs cannot prove DACL/owner or detect reparse points.
    // Do not transfer or launch components through this path on Windows.
    if (args.platform === 'win32') {
      report({
        type: 'error',
        code: 'gamepad_staging_unsupported',
        message: 'Windows gamepad staging requires a verified protected installer.',
      });
      return;
    }

    if (
      args.platform !== 'linux' ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) ||
      !Array.isArray(args.files) ||
      args.files.length !== 1 ||
      args.files[0].name !== 'shared-desktop-gamepad-linux-x64' ||
      !/^[a-f0-9]{64}$/.test(args.files[0].sha256)
    )
      throw new Error('Invalid Linux gamepad asset manifest');
    if (args.cached) {
      // Never reuse a binary from a previous lease.
      report({ type: 'assets-needed' });
      return;
    }

    var file = args.files[0];
    if (typeof file.base64 !== 'string' || !file.base64.length || file.base64.length > 699052)
      throw new Error('Invalid Linux gamepad asset size');
    var bytes = Buffer.from(file.base64, 'base64'),
      sha = require('SHA256Stream').create();
    if (
      !bytes.length ||
      bytes.length > 524288 ||
      sha.syncHash(bytes).toString('hex').toLowerCase() !== file.sha256
    )
      throw new Error('Linux gamepad transfer integrity check failed');
    fs = require('fs');
    var parents = ['/', '/var', '/var/tmp'];
    for (var parentIndex = 0; parentIndex < parents.length; parentIndex++) {
      var info = fs.statSync(parents[parentIndex]);
      if (
        info.uid !== 0 ||
        typeof info.mode !== 'number' ||
        (info.mode & 61440) !== 16384 ||
        ((info.mode & 18) !== 0 && (parentIndex !== 2 || (info.mode & 512) === 0))
      )
        throw new Error('Linux gamepad temporary root is not protected');
    }

    // Non-recursive mkdir in pinned Duktape throws on EEXIST. The random lease id comes from the gateway,
    // and the sticky root prevents other users from replacing the private directory once created.
    var fresh = '/var/tmp/shared-desktop-gamepad-' + id;
    fs.mkdirSync(fresh, 448);
    directory = fresh;
    var privateDir = fs.statSync(directory);
    if (typeof privateDir.uid !== 'number' || (privateDir.mode & 61951) !== 16832)
      throw new Error('Linux gamepad staging directory is not private');
    executable = directory + '/' + file.name;
    fs.writeFileSync(executable, bytes);
    var disk = fs.statSync(executable);
    if (
      disk.uid !== privateDir.uid ||
      (disk.mode & 61440) !== 32768 ||
      disk.size !== bytes.length ||
      sha.syncHash(fs.readFileSync(executable)).toString('hex').toLowerCase() !== file.sha256
    )
      throw new Error('Linux gamepad staged integrity check failed');
    fs.chmodSync(executable, 448);
    if ((fs.statSync(executable).mode & 511) !== 448)
      throw new Error('Linux gamepad permissions could not be restricted');
    var child = require('child_process').execFile(executable, [file.name], {});
    active = {
      id: id,
      child: child,
      pending: '',
      last: Date.now(),
      traceEvents: [],
      traceBatch: 0,
    };
    global._sharedDesktopGamepad = active;
    active.finish = function (code) {
      if (active.closed) return;
      active.closed = true;
      removeStaging();
      flushTrace();
      if (global._sharedDesktopGamepad === active) delete global._sharedDesktopGamepad;
      clearTimers(active);
      if (code !== 0 && !active.stopped && !active.failed) {
        active.failed = true;
        report({
          type: 'error',
          code: 'process_exited',
          message: 'Virtual controller process exited unexpectedly',
          exitCode: code,
        });
      }
      report({
        type: 'closed',
        exitCode: code,
        reason: active.stopReason || active.nativeReason || (code === 0 ? 'unknown' : 'process-exited'),
        idleMs: active.nativeIdleMs,
        reports: active.nativeReports,
      });
    };
    active.watchdog = setInterval(function () {
      if (Date.now() - active.last > 7000) {
        active.stopped = true;
        active.stopReason = 'agent-watchdog';
        try {
          child.kill();
        } catch (e) {}
        active.finish();
      }
    }, 1000);
    active.traceTimer = setInterval(flushTrace, 500);
    child.stdout.on('data', function (chunk) {
      active.pending += chunk.toString();
      if (active.pending.length > 262144) {
        active.pending = '';
        return;
      }
      var at;
      while ((at = active.pending.indexOf('\n')) >= 0) {
        var line = active.pending.substring(0, at);
        active.pending = active.pending.substring(at + 1);
        try {
          var value = JSON.parse(line);
          if (value.type === 'error') active.failed = true;
          if (value.type === 'trace') {
            for (var i = 0; i < value.events.length; i++) {
              if (active.traceEvents.length < 256) active.traceEvents.push(value.events[i]);
              else active.traceDropped = (active.traceDropped || 0) + 1;
            }
            continue;
          }
          if (value.type === 'closed') {
            active.nativeReason = value.reason;
            active.nativeIdleMs = value.idleMs;
            active.nativeReports = value.reports;
          } else report(value);
        } catch (e) {}
      }
      if (active.pending.length > 8192) active.pending = '';
    });
    child.stderr.on('data', function () {});
    child.on('exit', active.finish);
    child.on('error', function (e) {
      active.failed = true;
      report({ type: 'error', code: 'launch_failed', message: String(e).substring(0, 300) });
      try {
        child.kill();
      } catch (ignore) {}
      active.finish();
    });
  } catch (e) {
    if (active) {
      active.failed = true;
      try {
        active.child.kill();
      } catch (ignore) {}
      if (active.finish) active.finish();
    }
    removeStaging();
    report({ type: 'error', code: 'launch_failed', message: String(e).substring(0, 300) });
  }
});
