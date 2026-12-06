#!/bin/sh
set -eu
ldconfig 2>/dev/null || true
export DISPLAY=:0
export XAUTHORITY=/root/.Xauthority
xauth add :0 . 11223344556677889900aabbccddeeff
Xvfb :0 -screen 0 1024x768x24 -auth /root/.Xauthority +extension RANDR &
sleep 1
xsetroot -solid '#176654'
xmessage -geometry 600x200+100+100 -buttons 'Shared desktop:0' 'Shared desktop integration test' &
# 使用显式创建的测试会话，避免接触宿主机桌面或 Agent 服务。
touch /run/utmp
sessreg -a -l "$DISPLAY" root
chmod +x /work/meshagent
exec /work/meshagent run
