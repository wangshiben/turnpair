// SPDX-License-Identifier: MIT
import fs from 'node:fs';
import { buildClipboard } from '../native/desktop/scripts/build-clipboard.mjs';
if (process.platform !== 'linux' || process.getuid() !== 0) throw new Error('Install the X11 helper as root on the controlled Linux host');
const build = buildClipboard(); const directory = '/usr/local/libexec';
fs.mkdirSync(directory, { recursive: true });
fs.copyFileSync(build.output, directory + '/shared-desktop-clipboard.next');
fs.chownSync(directory + '/shared-desktop-clipboard.next', 0, 0); fs.chmodSync(directory + '/shared-desktop-clipboard.next', 0o755);
fs.renameSync(directory + '/shared-desktop-clipboard.next', directory + '/shared-desktop-clipboard');
console.log(JSON.stringify({ installed: true, bytes: build.bytes, sha256: build.sha256 }));
