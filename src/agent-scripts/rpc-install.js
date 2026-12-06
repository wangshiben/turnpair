// 在 MeshAgent 的 ES5 环境中执行。业务函数使用独立作用域，以免覆盖回包标识。
(function installRPC(sourceKey, requestId, runScript) {
  var agent = require('MeshAgent');
  if (!global._sharedDesktopRPC2) {
    global._sharedDesktopRPC2 = {};
    agent.AddCommandHandler(function (command) {
      if (
        !command ||
        command.action !== 'msg' ||
        command.type !== 'shared-desktop-rpc' ||
        typeof command.rights !== 'number' ||
        (command.rights & 24) !== 24
      )
        return;
      var run = global._sharedDesktopRPC2[command.key];
      if (run) run(command.args, command.sessionid, command.id);
    });
  }
  global._sharedDesktopRPC2[sourceKey] = function (args, sessionId, id) {
    var finished = false;
    function done(value, error) {
      if (finished) return;
      finished = true;
      agent.SendCommand({
        action: 'msg',
        type: 'shared-desktop-rpc',
        sessionid: sessionId,
        id: id,
        value: value,
        error: error,
      });
    }
    try {
      runScript(args, done);
    } catch (error) {
      done(null, String(error));
    }
  };
  agent.SendCommand({
    action: 'msg',
    type: 'console',
    value: 'SHARED_DESKTOP_RPC ' + JSON.stringify({ id: requestId, ready: true }),
  });
});
