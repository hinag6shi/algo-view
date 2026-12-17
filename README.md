# algo-view

**See what your program does when it runs.** algo-view is an offline desktop app that records real execution of your code and connects each captured state to its source line. Inspect variables, calls, and program output, then replay the recorded states on a timeline.

The app runs programs on your computer. It does not need a web server or a remote service.

## Features

- Record real Python execution and inspect C++ and Rust programs through GDB.
- Follow source lines, call frames, local values, and program output.
- Replay captured states with timeline controls. Replay browses recorded snapshots; it does not rewind or rerun the program.
- Inspect nested values and collections, with visual views for numeric arrays, matrices, maps, common graph shapes, and call trees.
- See a source activity profile built from captured execution events.
- Set ordinary or conditional breakpoints. Python records matching trace snapshots while the program runs to completion; C++ and Rust use debugger stops.
- Provide prefilled standard input, choose a working directory, and load a UTF-8 input file from that directory.
- Use a built-in local shell terminal alongside the program output. Close individual inspector panels or restore them from **Окна**; resize the editor and bottom dock, and keep the layout between launches.
- Stay offline at runtime, with the compiler, interpreter, and debugger installed on your system.

Visual views are inferred from captured runtime values. They are useful ways to inspect data, not proof of what algorithm the program implements. Values that do not fit a visual view remain available in the regular inspector.

## Supported platforms

| Language | Windows | Linux | Requirements |
| --- | --- | --- | --- |
| Python | Yes | Yes | Python 3 |
| C++ | — | Yes | `clang++` and GDB with DAP support |
| Rust | — | Yes | `rustc` and `rust-gdb` |

The app checks for the required tools and reports when one is missing. It does not install compilers, interpreters, or debuggers for you. Programs run locally with your operating-system account permissions; the selected working directory is not a security sandbox.

## Download and install

Download the package for your platform from [GitHub Releases](https://github.com/hinag6shi/algo-view/releases):

- **Windows x64:** NSIS installer (`*-setup.exe`). Install Python 3 separately to run Python programs.
- **Debian or Ubuntu:** `.deb` package.
- **Linux:** AppImage.
- **Arch Linux x86_64:** `.pkg.tar.zst` package.

Linux C++ and Rust support requires the optional tools in the table above. For Arch Linux, install them with:

```bash
sudo pacman -S clang gdb   # C++
sudo pacman -S rust gdb    # Rust
```

## Use algo-view

1. Choose Python, C++, or Rust from the language menu.
2. Write or paste a program into the editor. Add standard input or choose a working directory if your program needs them.
3. Start the run to record execution. The source, captured values, call frames, and output appear in the workspace.
4. Use the timeline to review recorded states and compare values as they change.
5. Switch the inspector tabs to focus on structures, variables, or call frames. Close tabs with **×** and restore them from **Окна**. Open the bottom terminal tab for a local shell, or resize, collapse, and close the dock as needed.

Python records line events while the program runs to completion. C++ and Rust use GDB and stop at debugger events.

## Run from source

### Linux

Install [Tauri's Linux prerequisites](https://v2.tauri.app/start/prerequisites/#linux), Rust, Node.js, npm, and Python 3. Then run:

```bash
npm ci
npm run dev
```

`npm run dev` builds the frontend and launches the Tauri desktop app. The frontend is served from bundled assets; the app does not start a local web server.

To create Linux packages:

```bash
npm run tauri -- build --bundles deb,appimage
```

Packages are written under `target/release/bundle/`.

### Windows

Install Node.js 22, Rust with the MSVC toolchain, and Visual Studio C++ Build Tools with **Desktop development with C++**. From PowerShell in the repository, run:

```powershell
npm ci
npm run build:windows
```

The NSIS installer is written to `target\x86_64-pc-windows-msvc\release\bundle\nsis\`. Python 3 must be installed separately on the computer that runs Python programs.

## Current limitations

- Windows currently supports Python only; C++ and Rust execution are available on Linux.
- Standard input is provided before a run. The built-in terminal is a separate local shell; programs cannot request live interactive input from the app.
- Python breakpoint conditions select which trace states are recorded, but do not pause the running Python process. C++ and Rust breakpoints stop in GDB.
- Timeline navigation replays saved states; it does not provide reverse execution.
- Source editing is available in the app, but opening and saving source files or projects is not implemented yet.
- Large or deeply nested values are bounded during capture and marked when truncated.

## Project documentation

The [product direction](docs/PRODUCT_DIRECTION.md) describes the product goals and implementation status. The original brief is preserved in [docs/PROJECT.md](docs/PROJECT.md).

## License

algo-view is distributed under the [MIT License](LICENSE).
