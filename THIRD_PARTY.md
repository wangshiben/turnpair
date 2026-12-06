# Third-party components

Original gateway source now has an Apache-2.0 default license; existing MIT files and independent components retain their licenses. See [LICENSE_SCOPE.md](LICENSE_SCOPE.md) and [NOTICE](NOTICE). These files do not assign a single license to the installation package.

The distribution target allows proprietary business code. GPL itself allows commercial use; this profile avoids GPL/AGPL obligations in the core runtime. The full development checkout is not the distribution artifact. Build an isolated candidate with `npm run build:commercial`; inspect its `license-audit.json` and `third-party-notices/` before release. A successful build is not a completed release review.

| Component | Version | Terms / distribution treatment | Purpose |
| --- | --- | --- | --- |
| [MeshCentral](https://github.com/Ylianst/MeshCentral) | 1.3.2 | Apache-2.0 top level; optional GPL RDP and MPL noVNC directories and their view includes removed from candidate | Agent enrollment, authentication and relay |
| [MeshAgent](https://github.com/Ylianst/MeshAgent) | legacy-1.2.6 pinned assets | Apache-2.0; upstream notices retained | Compatible desktop capture, input and tool channels |
| [@napi-rs/canvas](https://github.com/Brooooooklyn/canvas) | 1.1.0 | MIT wrapper; native SBOM includes MPL-2.0 dependencies and Skia/font/codec notices requiring separate review | Image decoding and framebuffer |
| [ws](https://github.com/websockets/ws) | 8.23.1 | MIT | WebSocket transport |
| [node-forge](https://github.com/digitalbazaar/forge) | See lockfile | Select BSD-3-Clause from its BSD-3-Clause OR GPL-2.0 choice | Upstream certificate utilities |
| node-windows / loadavg-windows | 1.0.0-beta.8 / 1.1.1 | MIT module notices. Inspect the bundled WinSW and Sudowin utilities separately (MIT and BSD per upstream). | Preinstalled for MeshCentral on Windows |
| [libX11](https://gitlab.freedesktop.org/xorg/lib/libx11) | Host system library | MIT/X11; dynamically linked, not bundled | Original Linux X11 clipboard helper |
| [ViGEmClient](https://github.com/nefarius/ViGEmClient) | x64 DLL pinned by SHA256 | MIT | Native virtual Xbox controller client |
| [ViGEmBus](https://github.com/nefarius/ViGEmBus) | 1.22.0 installer | BSD-3-Clause; optional separate installation | Signed Windows virtual gamepad driver |
| GCC / MinGW-w64 runtime | Build-host toolchain | GCC Runtime Library Exception 3.1 and MinGW notices; see `licenses/` | Statically linked Windows helper runtimes |

Original Windows capture, WSS media bridge/browser receiver, Linux clipboard and distribution-profile files explicitly marked `SPDX-License-Identifier: MIT` use [licenses/ORIGINAL-COMPONENTS-MIT.txt](licenses/ORIGINAL-COMPONENTS-MIT.txt). This does not relicense other repository files, upstream code or entire statically linked binaries. The Windows helper calls system DXGI, Media Foundation, WASAPI and WinHTTP; Windows system libraries are not redistributed. System API availability does not settle every product-specific codec or patent condition.

MeshCentral's top-level Apache label does not cover all of its bundled source. `rdp/` (node-rdpjs) and `public/mstsc/` carry GPL-3.0; `public/novnc/` carries MPL-2.0. The candidate excludes these trees, standalone RDP/VNC views and script references in all view translations, disables RDP feature detection and records modifications in `node_modules/meshcentral/SHARED-DESKTOP-MODIFICATIONS.json`. Source `node_modules` remains intact. Do not run `npm ci` inside the candidate: it restores the complete upstream package.

`scripts/license-audit.mjs` records production package terms, explicit license choices, copied license/notice texts, excluded-module checks and native Canvas SBOM data. It does not treat missing license metadata as permission. The `@seald-io/binary-search-tree` MIT selection is evidenced by its installed `LICENSE.md`. The four Canvas MPL crate source archives are now included under `licenses/source/canvas-mpl/` and checked against the SBOM hashes; runtime/build correspondence, complete Skia/font/codec notices and bundled MeshCentral browser-asset notices remain release-review items. The current candidate therefore has `releaseEligible: false`.

The ViGEmClient DLL comes from vgamepad repository commit `74318af82918336f8c8f311f4cfb26cdda0dccab`, path `vgamepad/win/vigem/client/x64/ViGEmClient.dll`. SHA256: `2bf0cb1d809039573c922737d298a1653d4dbc61408060ff45a9bcfde82e97d2`. The build verifies this fixed blob. `packaging/windows/LICENSE-ViGEmClient.txt` accompanies Windows packages; vgamepad Python code is not used. ViGEmBus is archived upstream and is not bundled in the lightweight Agent ZIP.

The release gate is maintained in [the standalone license review checklist](docs/license-review-checklist.md). The current evidence snapshot records Canvas SBOM/native hashes, matching MPL source archives, DOMPurify's Apache notice and the actual MinGW toolchain; it does not close the remaining manual reviews.

The MeshCentral bundled xterm image addon is hash-matched to the published MIT `@xterm/addon-image@0.9.0` bundle. That upstream bundle references an omitted `.LICENSE.txt`; the isolated commercial build restores a notice in the expected asset directory and fails closed if the pinned browser asset changes. Its embedded WASM build inputs remain under review.

The MeshCentral KVM adapter was written for this project's protocol and ownership model. The upstream browser desktop and relay modules were consulted, without vendoring their implementation. Development/test tools, OS packages and container images have their own notices and are not included by the commercial candidate builder.

## Historical migration components

The development checkout retains these for rollback and historical diagnosis; they are excluded from the candidate distribution and are not needed by the new native Windows video route:

| Component | Version | Terms |
| --- | --- | --- |
| [Sunshine](https://github.com/SunshineStream/Sunshine) | v2026.914.233613 Windows AMD64 lite | GPL-3.0 and upstream dependency notices |
| [Moonlight Web](https://github.com/MrCreativ3001/moonlight-web-stream) | v3.0.1 Linux x64 musl | GPL-3.0 and upstream dependency notices |
| [xclip](https://github.com/astrand/xclip) | Previously tested system package 0.13-3 | GPL-2.0-or-later; no longer invoked by current clipboard code |

The old video downloaders pin official archive hashes. `patches/moonlight-web/latest-frame.patch`, against upstream snapshot `922c2e1`, modifies GPL-3.0 code and retains that license with a copy of its text. It remains outside the candidate. The new components do not change the licensing of old installations or these historical sources.

### Optional WebRTC media relay

`native/rtc` uses Pion WebRTC and its Go dependencies. Distribute the matching module versions, licenses and notices with the `media-rtc` executable. The gateway launches the installed relay for a video lease. The npm installation uses the existing WSS path by default.

The relay's `go run ./cmd/release` command produces a binary archive with notices derived from that binary's build information. See its `LICENSE_SCOPE.md` and `THIRD_PARTY.md`. Source archives and candidate packages omit the historical patch and legacy installer paths using `scripts/source-profile.mjs`; the public source tree does not include that material.
