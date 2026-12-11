# algo-view

An offline desktop visualizer for real Python execution. It records source lines, variables, structures, calls and program output so you can replay execution on a timeline. C++ support is available on Linux; the Windows build currently supports Python only.

Recorded numeric arrays are shown as bars with changed-cell and likely index-variable hints; numeric matrices, categorical sequences and dictionaries have dedicated views. Common adjacency maps, edge lists, endpoint records and references between Python objects are shown as graphs. Object references can form tree or linked-list layouts, heap-like arrays can be shown by their array indices, and recorded function frames form a call tree. Graph values may highlight matching traversal variables and distances. These are labeled heuristics based on captured values and names; they do not prove algorithm intent. The regular inspector remains available, and truncated snapshots are marked.

## Run on Linux

Requires Rust, GTK/WebKit2GTK 4.1, Node.js and Python 3. Run `npm ci` once, then `npm run dev`. The app uses bundled frontend assets and does not start a local web server.

## Точки останова

Щёлкните в поле слева от номера строки, чтобы добавить или убрать точку останова. В панели под кнопками запуска можно задать условие, выключить или удалить её; условие оставьте пустым для обычной остановки. Поддерживаются несколько точек останова на разных строках. Python принимает выражения Python (например, `index == 5`), C++ — выражения GDB (например, `i == 5`). C++ останавливается отладчиком на этих строках. Python работает офлайн и записывает снимки только в совпавших точках, после чего их можно просмотреть на шкале истории; процесс не приостанавливается вживую.

## Download a release

Download Windows and Linux x64 packages from the [GitHub Releases](https://github.com/hinag6shi/algo-view/releases) page. Linux releases include an AppImage and a Debian package. Windows releases include an NSIS installer. These are alpha builds; expect missing features and report problems through GitHub Issues. The Windows installer embeds WebView2 for offline installation, adding about 127 MB.

## Build on Linux

Install the Linux build dependencies listed in [Tauri's Linux prerequisites](https://v2.tauri.app/start/prerequisites/#linux), then run:

```bash
npm ci
npm run tauri -- build --bundles deb,appimage
```

The AppImage and `.deb` files are written under `target/release/bundle/`.

## Arch Linux

An Arch `PKGBUILD` is provided under `packaging/arch/`. Build and install it with:

```bash
cd packaging/arch
makepkg -si
```

The package uses system GTK/WebKit and Python dependencies. `clang` and `gdb` are optional for C++ execution; Python 3 is required for Python programs.

If the language selector looks pale or unreadable, update to the latest Arch package. To enable C++ mode, install its optional tools:

```bash
sudo pacman -S clang gdb
```

Those are substantial system packages, so algo-view does not force-install them for Python users. The current Windows build supports Python only; installing Clang/GDB there does not add C++ support.

## Build the Windows installer

The Windows x64 NSIS installer is built by `.github/workflows/release-build.yml` on pushes to `main`, and both platform packages are attached to `v*` releases. Download the expiring `algo-view-windows-x64` artifact from a workflow run if you need a branch build.

For a native Windows build, install Node.js 22, Rust with the MSVC toolchain, and Visual Studio C++ Build Tools with **Desktop development with C++** selected. Copy or clone the project to Windows, open PowerShell in its directory, and run:

```powershell
npm ci
npm run build:windows
```

The installer is written under `target\x86_64-pc-windows-msvc\release\bundle\nsis`. Python 3 must be installed and available on `PATH` on the computer that runs Python code.

To cross-compile from Arch Linux, install `llvm`, `lld`, `nsis`, the Rust MSVC target and `cargo-xwin`, then run `pnpm run build:windows:cross`. Native Windows or GitHub Actions builds are more reliable.
