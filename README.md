# algo-view

An offline desktop visualizer for real Python execution. It records source lines, variables, structures, calls and program output so you can replay execution on a timeline. C++ support is available on Linux; the Windows build currently supports Python only.

## Run on Linux

Requires Rust, GTK/WebKit2GTK 4.1, Node.js and Python 3. Run `npm ci` once, then `npm run dev`. The app uses bundled frontend assets and does not start a local web server.

## Build the Windows installer

The Windows x64 NSIS installer is built by `.github/workflows/windows-build.yml`. Push to `main` or run **Windows build** manually from GitHub Actions. Download the `algo-view-windows-x64` artifact from that workflow run. The installer embeds WebView2 for offline installation, adding about 127 MB.

For a native Windows build, install Node.js 22, Rust with the MSVC toolchain, and Visual Studio C++ Build Tools with **Desktop development with C++** selected. Copy or clone the project to Windows, open PowerShell in its directory, and run:

```powershell
npm ci
npm run build:windows
```

The installer is written under `target\x86_64-pc-windows-msvc\release\bundle\nsis`. Python 3 must be installed and available on `PATH` on the computer that runs Python code.

To cross-compile from Arch Linux, install `llvm`, `lld`, `nsis`, the Rust MSVC target and `cargo-xwin`, then run `pnpm run build:windows:cross`. Native Windows or GitHub Actions builds are more reliable.
