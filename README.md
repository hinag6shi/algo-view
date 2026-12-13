# algo-view

An offline desktop visualizer for real program execution. It records source lines, variables, structures, calls and program output so you can replay execution on a timeline. Python is supported on Windows and Linux; C++ and Rust are supported on Linux when their compiler and GDB adapters are installed.

Programs can read prefilled standard input from the **Стандартный ввод** field (`input()` in Python, `std::cin` in C++, `read_line()` in Rust). Select a working folder to let programs read relative files from it; a UTF-8 input file inside that folder can also be loaded into stdin. Input is supplied before execution starts, so this is not a live interactive terminal. The selected folder is a working directory, not a filesystem sandbox.

Recorded numeric arrays are shown as bars with changed-cell and likely index-variable hints; numeric matrices, categorical sequences and maps have dedicated views. Common adjacency maps (including Rust `HashMap<String, Vec<_>>` shapes), edge lists, endpoint records and references between Python objects are shown as graphs. Object references can form tree or linked-list layouts, heap-like arrays can be shown by their array indices, and function frames form a call tree. A source activity map shows how often captured execution stopped on each line and how many values changed between snapshots. These are views of recorded runtime data; inferred structure is not treated as proof of algorithm intent. The regular inspector remains available, and truncated snapshots are marked.

## Run on Linux

Requires Rust, GTK/WebKit2GTK 4.1, Node.js and Python 3. Run `npm ci` once, then `npm run dev`. The app uses bundled frontend assets and does not start a local web server.

## Точки останова

Щёлкните в поле слева от номера строки, чтобы добавить или убрать точку останова. В панели под кнопками запуска можно задать условие, выключить или удалить её; условие оставьте пустым для обычной остановки. Поддерживаются несколько точек останова на разных строках. Python принимает выражения Python (например, `index == 5`), C++ — выражения GDB (например, `i == 5`). C++ останавливается отладчиком на этих строках. Python работает офлайн и записывает снимки только в совпавших точках, после чего их можно просмотреть на шкале истории; процесс не приостанавливается вживую.

## Download a release

Download packages from the [GitHub Releases](https://github.com/hinag6shi/algo-view/releases) page. Release packages are built by GitHub Actions. The `v0.2.0-alpha.5` GitHub Actions prerelease contains an Arch Linux x86_64 package and a Windows x64 NSIS installer. These are alpha builds; expect missing features and report problems through GitHub Issues.

## Windows

Download the `*-setup.exe` installer from the `v0.2.0-alpha.5` GitHub Release and run it. Python 3 is installed separately for Python execution.

## Build on Linux

Install the Linux build dependencies listed in [Tauri's Linux prerequisites](https://v2.tauri.app/start/prerequisites/#linux), then run:

```bash
npm ci
npm run tauri -- build --bundles deb,appimage
```

The AppImage and `.deb` files are written under `target/release/bundle/`.

## Arch Linux

The Arch package for `v0.2.0-alpha.5` is built by GitHub Actions. Download its `.pkg.tar.zst` asset from Releases, then install it with:

```bash
sudo pacman -U algo-view-0.2.0.alpha.5-1-x86_64.pkg.tar.zst
```

The corresponding `PKGBUILD` is under `packaging/arch/` for reproducible local builds.

The package uses system GTK/WebKit and Python dependencies. `clang` and `gdb` are optional for C++; `rust` and `gdb` are optional for Rust; Python 3 is required for Python programs.

If the language selector looks pale or unreadable, update to the latest Arch package. To enable C++ mode, install its optional tools:

```bash
sudo pacman -S clang gdb
# or, for Rust only:
sudo pacman -S rust gdb
```

Choose `clang gdb` for C++ or `rust gdb` for Rust. These are optional system packages; algo-view does not install them automatically. The Windows build supports Python only; installing these tools there does not add native debugging support.

## Build the Windows installer

The Windows x64 NSIS installer is built by `.github/workflows/release-build.yml` on pushes to `main`. For this alpha release, `.github/workflows/arch-release.yml` builds only the Arch package. Download the expiring `algo-view-windows-x64` artifact from a workflow run if you need a branch build.

For a native Windows build, install Node.js 22, Rust with the MSVC toolchain, and Visual Studio C++ Build Tools with **Desktop development with C++** selected. Copy or clone the project to Windows, open PowerShell in its directory, and run:

```powershell
npm ci
npm run build:windows
```

The installer is written under `target\x86_64-pc-windows-msvc\release\bundle\nsis`. Python 3 must be installed and available on `PATH` on the computer that runs Python code.

To cross-compile from Arch Linux, install `llvm`, `lld`, `nsis`, the Rust MSVC target and `cargo-xwin`, then run `pnpm run build:windows:cross`. Native Windows or GitHub Actions builds are more reliable.
