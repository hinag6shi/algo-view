# algo-view

An offline desktop visualizer for real Python execution. It records source lines, variables, structures, calls and program output so you can replay execution on a timeline. C++ support is available on Linux; the Windows build currently supports Python only.

## Run on Linux

Requires Rust, GTK/WebKit2GTK 4.1, Node.js and Python 3. Run `npm ci` once, then `npm run dev`. The app uses bundled frontend assets and does not start a local web server.

## Download a release

Download Windows and Linux x64 packages from the [GitHub Releases](https://github.com/hinag6shi/algo-view/releases) page. Linux releases include an AppImage and a Debian package. Windows releases include an NSIS installer. These are alpha builds; expect missing features and report problems through GitHub Issues. The Windows installer embeds WebView2 for offline installation, adding about 127 MB.

## Build on Linux

Install the Linux build dependencies listed in [Tauri's Linux prerequisites](https://v2.tauri.app/start/prerequisites/#linux), then run:

```bash
npm ci
npm run tauri -- build --bundles deb,appimage
```

The AppImage and `.deb` files are written under `target/release/bundle/`.

## Build the Windows installer

The Windows x64 NSIS installer is built by `.github/workflows/release-build.yml` on pushes to `main`, and both platform packages are attached to `v*` releases. Download the expiring `algo-view-windows-x64` artifact from a workflow run if you need a branch build.

For a native Windows build, install Node.js 22, Rust with the MSVC toolchain, and Visual Studio C++ Build Tools with **Desktop development with C++** selected. Copy or clone the project to Windows, open PowerShell in its directory, and run:

```powershell
npm ci
npm run build:windows
```

The installer is written under `target\x86_64-pc-windows-msvc\release\bundle\nsis`. Python 3 must be installed and available on `PATH` on the computer that runs Python code.

To cross-compile from Arch Linux, install `llvm`, `lld`, `nsis`, the Rust MSVC target and `cargo-xwin`, then run `pnpm run build:windows:cross`. Native Windows or GitHub Actions builds are more reliable.
