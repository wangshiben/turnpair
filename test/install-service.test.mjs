import test from 'node:test';
import assert from 'node:assert/strict';
import { isUnprivilegedLinux, renderUserUnit } from '../scripts/install-service.mjs';

test('systemd installation requires a normal, unelevated Linux identity', () => {
  assert.equal(isUnprivilegedLinux('linux', 1000, 1000), true);
  for (const identity of [[0, 0], [1000, 0], [0, 1000], [1000, 1001], [undefined, undefined]])
    assert.equal(isUnprivilegedLinux('linux', ...identity), false);
  assert.equal(isUnprivilegedLinux('win32', 1000, 1000), false);
});

test('rendered unit is a non-elevating user unit with literal ExecStart paths', () => {
  const unit = renderUserUnit({ root: '/opt/desktop $name %q/', node: '/opt/node bin/node' });
  assert.match(unit, /^WantedBy=default\.target$/m);
  assert.match(unit, /^NoNewPrivileges=yes$/m);
  assert.match(unit, /^PrivateTmp=yes$/m);
  assert.doesNotMatch(unit, /^User=|^Group=|^AmbientCapabilities=/m);
  assert.ok(unit.includes('ExecStart=:"/opt/node bin/node" "/opt/desktop $name %%q/scripts/start.mjs"'));
  assert.throws(() => renderUserUnit({ root: '/opt/bad\npath', node: '/usr/bin/node' }), /control characters/);
  assert.throws(() => renderUserUnit({ root: '/opt/desk', node: 'node' }), /absolute Linux path/);
});
