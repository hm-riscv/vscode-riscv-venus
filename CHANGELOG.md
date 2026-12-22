## Unreleased
* Venus Options: clearer icons (list-tree, lightbulb, database, circuit-board, robot, output)
* Fix activation for workspaces containing only .S files
* Remove unused AppVeyor configuration
* Stop ignoring the committed package-lock.json
* CI: run lint and tests on Linux and Windows, cache npm and Gradle
## 1.9.3
* Publish to Open VSX via trusted publishing
* Ship ThirdPartyNotices.txt in the extension package
* Set Variable Format: ignore cancel, work without an open folder
* Group commands under the Venus category, remove template "Activate Extension" command
* Venus Options: add Terminal, icons, expand Views by default
* Throttle LED matrix, 7-segment and robot view updates to reduce UI freezes (#107)
* Run programs much faster by default; new setting riscv-venus.maxInstructionsPerSecond restores the old pacing
* Add unit and end-to-end tests for runtime, views, commands and debugging
* Run button in the editor title for RISC-V files (`Venus: Run Current File`).
* LED Matrix, Robot and Seven Segment Board open on their first ecall (`riscv-venus.openViewsOnEcall`).
* The Venus Terminal closes when you edit a RISC-V file while no program runs (`riscv-venus.closeTerminalOnEdit`).
* Walkthrough "Get started with RISC-V Venus".
* LED Matrix, Robot and Seven Segment Board share one webview base class and use a Content Security Policy.
* Views follow the VS Code color theme; switched-off LEDs are visible in dark themes.
* Install the RISC-V syntax highlighting extension (sunshaoce.RISC-V) together with Venus via extensionPack
* Diagnostics: report every assembler error and undefined label, not just the first
* Show Venus assembler errors in the editor while you type (setting riscv-venus.diagnostics.enabled)
* Status bar: a Memory button opens the Memory view while debugging; the register format uses the symbol-keyword icon
* Register format: ASCII shows bytes outside 0x20..0x7E as `.`
* Register format: new Unsigned format, switch it in the status bar or the Variables context menu; changing it no longer pauses the program. Editing a register reads the input in the current format: in Hex `41` is 0x41 (enter `-1` as `-0x1` or switch to Dec); `0x…` works in every format
* Memory view: edit memory by double-clicking a Value or Bytes cell while paused (text segment read-only); the debugger supports readMemory/writeMemory, registers open in "View Binary Data"
* Memory view: hexdump-style Value (right-aligned unsigned number) and ASCII columns instead of Content
* New Memory view: one scrolling list from the stack down to 0x0 with segment headings, an `sp` tag and changed words; free and zero memory folds, gaps under 100 bytes open with a click; row width Byte/Halfword/Word, optional Label column, Follow sp; the address field takes hex, decimal, registers, labels and `sp+8`.
* The classic Memory view stays available: switch with the button in the view, set the default with `riscv-venus.memoryView.layout`.

## 1.9.2
* Normalize all newlines in terminal output (#131)
* Fix build/release pipeline (Java 8 for Gradle, drop unavailable kotlinx-nodejs)

## 1.9.1
* Add binary format to memory view
* Add option for selecting number of columns in memory

## 1.9.0
* Better align controls in memory view
* Simplify CSS of memory view using flex layout

## 1.8.1
* Fix and improve settings descriptions
* Reduce number of linter warnings

## 1.8.0
* Allow MemoryUI to be opened using launch.json
* Jump to address also when user confirms his entry by pressing return key

## 1.7.3
* Debugger now also uses breakpoints on labels

## 1.7.1
* Fixes a bug on Windows where the debugger does not stop at breakpoints

## 0.0.1-alpha
* Very early preview, basic debugging and register view
