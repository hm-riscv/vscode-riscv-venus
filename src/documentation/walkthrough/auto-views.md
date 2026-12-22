## Views open on their own

The LED Matrix, Robot and Seven Segment Board views open automatically on the first ecall that uses them.
This is controlled by the setting `riscv-venus.openViewsOnEcall`.

To open a fixed list of views at every start, use `openViews` in your `launch.json`.
