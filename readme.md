# RISC-V Venus Simulator embedded in VS Code

This Visual Studio Code extension embeds the popular
[Venus RISC-V simulator](https://venus.cs61c.org/). It provides a standalone
learning environment as no other tools are needed. It runs RISC-V assembly code
with the standard debugging capabilities of VS Code.

To use it as educational tool, further views are added as described below.

## Installation

You can easily install the extension via the marketplace by searching for
"riscv":

![Installation](docs/install.gif "Installation")

Alternatively, you can install it via VS Code Quick Open (`CTRL+P`):

    ext install hm.riscv-venus

## Getting Started

Open a RISC-V file (`.s` or `.S`) and click the play button in the editor title,
or run "Venus: Run Current File". The program starts in the debugger and stops
at its first instruction.

![Run Button](docs/run.png "Run Button")

A short tour of the extension is available via "Help: Get Started" > "Get
started with RISC-V Venus".

Syntax highlighting is provided by the separate extension
[RISC-V](https://open-vsx.org/extension/sunshaoce/RISC-V) by sunshaoce, which is
installed automatically together with Venus. You can uninstall it; debugging
works without it.

### Debugging

You can also start debugging with "Run and Debug" to debug the current file:

![Quick Start](docs/quickstart.gif "Quick Start")

You can step through the code and pseudo-operations are expanded automatically.
The instructions that actually run are shown in an assembly view, which opens
on its own if you enable it in the settings. Breakpoints are supported too.

While debugging, the status bar shows the register format and a "Memory"
button that opens the Memory view.

![Status Bar](docs/statusbar.png "Status Bar")

The basic [Venus environmental
calls](https://github.com/ThaumicMekanism/venus/wiki/Environmental-Calls) are
supported. Further environment calls for educational toy examples are described
below.

### Error checking

While you type, Venus assembles the open RISC-V file and marks assembler errors
in the editor and in the Problems view: unknown instructions, wrong operands,
invalid registers, immediates out of range and undefined labels, including the
targets of `jal` and `la`. Instructions outside RV32IM (floating point,
compressed, atomic, RV64-only, CSR and privileged instructions) are marked as
"Not supported by Venus (RV32IM)". Files that use `.import` skip
the label check, since their labels may come from other files. No checks run
while a Venus debug session is active; they run again when it ends. Files with
more than 5000 lines are checked only when opened or saved. Turn the checks off
with the setting `riscv-venus.diagnostics.enabled`.

![Error Checking](docs/diagnostics.png "Error Checking")

## UI and launch parameters

From the debugger you can open the "Venus Options". From there you can open
settings, views, documentation and more. All these actions are also commands:
press `CTRL+P` and type "Venus: ...".

![Venus Options](docs/VenusOptions.gif "Venus Options")

The extension also supports VS Code's
[launch.json](https://go.microsoft.com/fwlink/?linkid=830387). Pre-made
configurations are available when you type "Venus...". A full launch.json looks
like this:
```
{
    // Use IntelliSense to learn about possible attributes.
    // Hover to view descriptions of existing attributes.
    // For more information, visit: https://go.microsoft.com/fwlink/?linkid=830387
    "version": "0.2.0",
    "configurations": [
        {
            "type": "venus",
            "request": "launch",
            "name": "Launch current file with all options",
            "program": "${file}",
            "stopOnEntry": true,
            "stopAtBreakpoints": true,
            "openViews": [
                "Robot",
                "LED Matrix",
                "Seven Segment Board"
            ],
            "ledMatrixSize": {
                "x": 10,
                "y": 10
            }
        }
    ]
}
```

![Venus Launch](docs/VenusLaunch.gif "Venus Launch")

### Settings

Besides the simulator options (aligned addressing, mutable text, register
initialisation and more), these settings control the extension:

- `riscv-venus.maxInstructionsPerSecond`: programs run as fast as possible by
  default; set a limit to slow them down, for example to watch the views.
- `riscv-venus.openViewsOnEcall`: opens the LED Matrix, Robot and Seven Segment
  Board views on their first ecall.
- `riscv-venus.closeTerminalOnEdit`: closes the Venus Terminal when you edit a
  RISC-V file while no program runs.
- `riscv-venus.diagnostics.enabled`: turns error checking on or off.
- `riscv-venus.memoryView.layout`: `new` or `classic` Memory view.
- `riscv-venus.variableFormat`: the register format (Hex, Dec, UDec, Bin, ASCII).

## Memory view

You can view the memory contents by opening the memory view with `CTRL+P` and
"Venus: Open Memory", or with the "Memory" button in the status bar while
debugging.

![Memory View](docs/memory.png "Memory View")

The Memory view lists the memory from high addresses at the top down to 0x0:
stack, heap, data and text, each under its own heading. Every row shows the
address, the bytes in memory order, their value as an unsigned number, and an
ASCII column like `hexdump -C` (the instruction replaces both in the text
segment). The row containing `sp` carries an `sp` tag; words changed since the
last stop are highlighted. Runs of free or zero memory fold into one row. A run
of fewer than 100 bytes shows its rows when you click "show"; "hide" on its
first row folds it again.

Type an address and press Enter to jump there: hex (`0x10000000`), decimal, a
register (`sp`, `a0`, `x2`), a label (`msg`), each optionally with `+` or `-` a
number (`sp+8`, `msg-4`). The target row scrolls to the middle; inside folded
memory, 50 rows around it unfold. "Byte", "Halfword" and "Word" set the row
width to 1, 2 or 4 bytes. "Labels" shows the Label column, and "Follow sp"
scrolls to `sp` at every stop.

The button "Classic view" at the top switches to the old layout, "New view"
switches back. The button changes only the open view; the setting
`riscv-venus.memoryView.layout` (`new` or `classic`) picks the layout when the
view opens.

### Edit memory

While the program is paused, double-click a Value or Bytes cell to edit the
memory of that row; Enter writes, Esc or clicking elsewhere cancels. A Value
takes a decimal number (`65`, or `-1` as two's complement), hex (`0x41`) or a
character in single quotes (`'A'`), and must fit the row width. Bytes takes
exactly as many hex bytes as the row has, in memory order, with or without
spaces (`48 69 21 0A` or `4869210A`). A character in quotes is written as its
code point, which must fit the row width (up to 0xFF at Byte width). The text
segment is read-only, and so are addresses from 0x80000000 up. The debugger's
"View Binary Data" on a register works too.

![Edit Memory](docs/memoryedit.png "Edit Memory")

## Registers

You can change the registers by clicking on their value, update the value and
press enter.

![Register Changing](docs/registerchange.gif "Register Changing")

To change the format of the registers (Hex, Dec, UDec, Bin, ASCII), click the
format in the status bar while debugging, right-click a register and pick
"Venus: Register Format", click on "Venus Options", or press `CTRL+P` and enter
"Venus: Set Variable Format". Changing the format does not pause the program.
When you edit a register, the value is read in the current format: in Hex,
`41` means 0x41. `0x...` works in every format.

![Register Format](docs/registerformat.png "Register Format")

## LED Matrix

The LED matrix is by default a 10x10 RGB LED matrix which size can be changed with launch parameters. Each LED is set individually by the
environment call `0x100`.

![LED Matrix](docs/ledmatrix.gif "LED Matrix")

### Ecall `0x100`: Set Pixel

This sets the pixel at position `(x,y)` to an RGB color `(r,g,b)`:

- `a1` contains `x` in bits 31-16 and `y` in bits 15-0`
- `a2` contains `r` in bits 23-16, `g` in bits 15-8 and `b` in bits 7-0

For example to set a red pixel at position (2,4):

    li a0, 0x100
    li a1, 0x00020004
    li a2, 0x00FF0000
    ecall

### Ecall `0x101`: Set All Pixels

This sets all pixels to an RGB color `(r,g,b)`:

- `a1` contains `r` in bits 23-16, `g` in bits 15-8 and `b` in bits 7-0

For example to set all pixels to red:

    li a0, 0x101
    li a1, 0x00FF0000
    ecall

### Using the LED matrix view

You can open the board view by pressing `CTRL+P` and then select/enter "Venus:
Open LED Matrix".

It also opens on its first ecall (setting `riscv-venus.openViewsOnEcall`), or
you can have it open at the start by adding
[`.vscode/launch.json`](https://github.com/hm-riscv/vscode-riscv-venus/blob/master/examples/ledmatrix/.vscode/launch.json) in your project:

    {
        "version": "0.2.0",
        "configurations": [
            {
                "type": "venus",
                "request": "launch",
                "name": "Debug current file",
                "program": "${file}",
                "stopOnEntry": true,
                "openViews": [ "LED Matrix" ]
            }
        ]
    }

You find an example that draws the RISC-V logo
[here](https://github.com/hm-riscv/vscode-riscv-venus/tree/master/examples/ledmatrix).

## Toy Robot LED Matrix

The toy robot example is a variation of the LED matrix, but with a different
style and way of setting the LEDs: The LEDs are all green and are set by a
single bitmask per row. It has 12 rows of each 16 LEDs.

![Toy Robot](docs/robot.gif "Toy Robot")

### Ecall `0x110`: Set LED row

Update a single row:

- `a1` sets the row, where 0 is the bottom row
- `a2` contains the LEDs on/off (1/0) status in bits 15-0 where bit 15 is the
   leftmost LED

### Using the robot view

You can open the robot view by pressing `CTRL+P` and then select/enter "Venus:
Open Robot UI".

It also opens on its first ecall (setting `riscv-venus.openViewsOnEcall`), or
you can have it open at the start by adding
[`.vscode/launch.json`](https://github.com/hm-riscv/vscode-riscv-venus/blob/master/examples/robot/.vscode/launch.json) in your project:

    {
        "version": "0.2.0",
        "configurations": [
            {
                "type": "venus",
                "request": "launch",
                "name": "Debug current file",
                "program": "${file}",
                "stopOnEntry": true,
                "openViews": [ "Robot" ]
            }
        ]
    }

You find an example that draws the RISC-V logo
[here](https://github.com/hm-riscv/vscode-riscv-venus/tree/master/examples/robot).

## Seven Segment Board

The seven segment is a more complex example. It has two push buttons as input
devices and two LEDs and seven segment displays as output.

![Seven Segment Board](docs/sevensegboard.gif "Seven Segment Board")

### Ecall `0x120`: Set seven segment display

This ecall updates the seven segment display. The segments can be driven
individually. The environment call expects the values and a mask of valid
updates in two registers.

The segments are mapped to the bits in the two registers (value and mask) as
follows:

![Seven Segment Mapping](docs/sevensegmapping.png "Seven Segment Mapping")

Register `a1` contains the values and register `a2` contains the mask of the
updates.

The following code will show "42" in the segments:

    li a0, 0x120
    li a1, 0b0110011001011011
    li a2, 0b1111111111111111
    ecall

Update only two segments:

    li a0, 0x120
    li a1, 0b0000000000000100
    li a2, 0b0000000000010100
    ecall

What will the segments display now?

### Ecall `0x121`: Set LEDs

This environment call sets the LEDs as defined in the two lowest bits of `a1`.
Bit 0 sets LED 0 (green) and bit 1 sets LED 1 (red). The LEDs are on when the
bit is 1 and off when the bit is 0. The LEDs preserve their state until they are
changed by calling this ecall again.

The following code lets the LEDs blink alternating:

    loop:
    li a0, 0x121
    li a1, 0b01
    ecall
    li a0, 0x121
    li a1, 0b10
    ecall
    j loop

### Ecall `0x122`: Read push buttons

This reads whether the push buttons have been pressed. Once the push buttons are
pressed they will visually be highlighted as the environment will buffer this
press. The ecall returns whether the two buttons were pressed in the lowest two bits of
`a0` and resets the buffers.

The following code reads whether buttons have been pressed and set the LEDs
accordingly.

    loop:
    li a0, 0x122
    ecall
    mv a1, a0
    li a0, 0x121
    ecall
    j loop

### Using the board view

You can open the board view by pressing `CTRL+P` and then select/enter "Venus:
Open Seven Segment Board UI".

It also opens on its first ecall (setting `riscv-venus.openViewsOnEcall`), or
you can have it open at the start by adding
[`.vscode/launch.json`](https://github.com/hm-riscv/vscode-riscv-venus/blob/master/examples/sevensegboard/.vscode/launch.json) in your project:

    {
        "version": "0.2.0",
        "configurations": [
            {
                "type": "venus",
                "request": "launch",
                "name": "Debug current file",
                "program": "${file}",
                "stopOnEntry": true,
                "openViews": [ "Seven Segment Board" ]
            }
        ]
    }

You can find an example [here](https://github.com/hm-riscv/vscode-riscv-venus/blob/master/examples/sevensegboard/).

### Terminal: Ecall `0x130` and `0x131`
The Venus Terminal supports the standard Venus ecalls for printing integers,
strings and error output. Input is supported too, currently only by polling.

To activate input, call ecall `0x130`. After that, ecall `0x131` reads the
input: what you type and send with Enter is buffered and read one character at
a time. Ecall `0x131` returns one of three states:
- a0 == 0x00000001: Still waiting for input.
- a0 == 0x00000000: All Input has been read. Buffer is empty.
- a0 == 0x00000002: Input has been detected and one character has been read. a1 == input in UTF-16 code.

For an example see terminal.s in examples in the repository.

![Venus Terminal](docs/VenusTerminal.gif "Venus Terminal")

### Example assignment

Implement a counter with the seven segment board. Count up when button 1 is
pressed and count down when button 0 is pressed. Display the current counter
value in the seven segment display. Let the red LED blink when the counter
overflows.
