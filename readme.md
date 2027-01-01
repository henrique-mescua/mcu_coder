# MCU Coder

Block diagram editor for microcontroller software. Each Task at the root of the model becomes a pair of C
functions, `<name>_init()` and `<name>_step()`, called by your code on each event (no fixed period).

The generated C is for 32-bit microcontrollers (`int` of 32 bits), of any architecture. It is not meant for 8-bit or
16-bit processors (`int` of 16 bits): the integer promotions of C are different there, and the C code is not
tested on them; there the generated C stops the compilation with an `#error`.

## Use

Open `mcu_coder.html` (in the project folder) in Edge or Chrome with a double click. Nothing to install and no
server needed. The other folders and files are the source code (`src/`) and the build configuration; you do not
need to open them.

- Start with **New** or **Open**; **Close** closes the model (asking first if it has unsaved changes,
  never saving by itself).
- Drag a block from the palette (left) onto the diagram.
- Connect by dragging from an output (right of the block) to an input (left).
- Branch lines, as in Simulink: right-drag (or Ctrl+drag) from a point of a line to an input, or drag from an input
  to a line. The links leaving one output are a single line: a trunk, and branches that leave it at a branch point.
- Double-click a subsystem to open it; the In and Out blocks inside it are its ports.
- Drag on the empty background to select several blocks; middle or right button, or the scroll bars, to pan;
  wheel to zoom.
- Ctrl+Z / Ctrl+Y undo and redo, Ctrl+C / Ctrl+V copy and paste blocks (Diagram tab; each paste in a row is
  offset a little more), Delete removes, Ctrl+S saves, Ctrl+O opens.
- The root accepts only Tasks, In and Out blocks, Goto and From blocks, Data Store Memory blocks and notes.
  A **Task** (Ports & Subsystems) is a pair of C functions, called by your code from a task of the RTOS, an
  interrupt or the main loop; it goes only at the root, and inside it the blocks are grouped with **Subsystems**,
  which go only inside. The palette shows the other one disabled. The Enable, Trigger, Action Port, For Each and
  Variant blocks go in a subsystem inside the Task, not directly in it. A file of an older version, with
  subsystems at the root, opens with Tasks in their place.
- At the root, In and Out blocks are the inputs and outputs of the functions: each input of a Task
  comes from a root In (one root In may feed several functions) and each output goes to one root Out. They give
  the names of the fields of `<name>_in_t` / `<name>_out_t` and their types, so the In and Out blocks inside the
  function may be `inherit`. A line from one function to another is an error: functions share values through
  Data Stores of the root.
- Goto and From replace long lines at the root: a root In (or an output of a function) goes to a Goto, and the
  From blocks of its tag go to the inputs of the functions (or to a root Out). They count as the line itself.
- A function without an Out is allowed when it writes a data store (e.g. a timer read by another function):
  `<name>_out_t` is then not generated and `<name>_step()` has no `out` argument.
- The Calibrations tab holds the calibrations, the Variants tab the variant controls (see Variant Subsystem).

The model is saved as JSON (`*.mcu.json`). In Edge and Chrome, "Save" writes back to the same file.

## Data types

| Type | Example |
|---|---|
| integers | `u8 s8 u16 s16 u32 s32` |
| fixed point | `fix(u16, 0.1, -40)`: physical value = 0.1 × integer − 40; the slope can be a fraction, `fix(u16, 1/204.6)`, for scales without an exact decimal (kept exact; RAT_FUNC in the A2L) |
| boolean | `bool` |
| float | `f32`: allowed in every block and in calibrations. The C code has `float` only where you chose f32 (or a type inherits it from an f32 input); a model without f32 never gets float math. On a microcontroller without an FPU, float math is done by the compiler (slow) |
| vector | `u16[3]`, `fix(u16, 0.1)[4]`: elements of the same type (an array in C); shown this way on wires and inside a bus; in the In, Out and Goto blocks the size goes in Port dimensions |
| bus | `bus(rpm: u16, map: fix(u16, 0.1), v: s8[2])`: elements with their own names and types (a struct in C) |

There is no `f64`. Each type is written in the block or is `inherit` (taken from the inputs, like the "Inherit"
types of Simulink):

- **Change Type** is the block that changes the type of a signal (output type, rounding and overflow chosen in it).
- Operation blocks accept inputs of any numeric type, as in Simulink:
  - **Multiply, Divide, Add, Abs, Blend** compute the exact result and round once to the output type (the
    block's Rounding and Overflow). With an f32 input and an integer output, the math is done in float and the
    result is rounded once to the output, saturating.
  - **Compare** compares the exact real values of both inputs, even with different types; it has no type.
  - **Hysteresis** tests the input against On and Off exactly.
  - **Min/Max, Limit, Switch, If Value, Rate Limiter** convert inputs of another type to the output type (floor,
    saturation). **Filter** and the **LUT**s convert with the block's Rounding, saturating; in LUTs, to the
    X type / Y type (the type of the axes).
- Blocks that only store or pass the signal require their inputs exactly in the block's type (base, factor and
  offset): Delay, Merge, Out and Goto. And, Or, Xor, Not and the cond input of the Switch require `bool`, and a
  `bool` input does not go into a numeric block. A wrong type is an error: red block, red line and the message
  in the panel.

**`inherit`** (pick it in the type list; the block shows the type it took with ↑, e.g. `↑s16 S0.1`):

- **Out, Goto**: the type of the arriving signal. **In of an inner subsystem**: the type of the signal connected
  to it outside (in a For Each, the type of the partition element). With Port dimensions `-1`, the size also
  comes from the signal.
- **In of a function** (directly inside a Task): the type of the root In connected to it.
- **In and Out of the root**: do not accept `inherit` or `-1`, because they define the fields of `<name>_in_t` /
  `<name>_out_t`; the option is not even in the list.
- **Blocks that require their inputs in their type** (Add, Abs, Min/Max, Compare, Limit, Hysteresis, Rate
  Limiter, Filter, Delay, Switch, Merge, If Value): the type of the first connected input; the others still have
  to arrive in it. **Blend**: the type of input a. **Integrator, Derivative**: the type of input u. **LUT**: the
  output takes the type of the table, and X / Y type the type of the inputs.
- **Multiply, Divide**: internal rule, as in Simulink. Multiply multiplies the factors and adds the bits
  (`u8 × u8 → u16`, `fix(s16, 0.1) × u16 → fix(s32, 0.1)`), up to 32 bits; Divide divides the factors and keeps
  the bits of the widest input (`fix(u16, 0.1) / fix(u16, 0.01) → fix(u16, 10)`). It is signed if an input is
  signed, and `f32` if an input is `f32`. With a `bool` input or one with an offset (bias): choose the output type.
- No `inherit` in: Constant, Counter and Change Type (there is nothing to inherit from, or the block exists to
  choose the type), nor in parameter types (Step type, Factor type, the Sample time type).

Lines show the type (Show types) and are colored by family: integer (gray), fixed point (blue), bool (purple),
float (orange), bus (green), If action (red), function call (red, dash-dot, `fcn_call`). Vectors and buses are drawn with a thicker line.

## Vectors and buses

As in Simulink:

- **Mux**: joins the inputs (values or vectors of the same type) into a vector; or function calls, for the trigger
  port of a chart.
- **Demux**: splits a vector. Number of outputs `3` (equal parts) or the widths `[1 2]`.
- **Selector**: picks elements by index, starting at 1: `2`, `[1 3]`, `2:4`.
- **Bus Creator**: joins inputs of different types into a bus; Element names separated by commas
  (empty: signal1, signal2, …). A bus can hold vectors and other buses.
- **Bus Selector**: Output signals by name (`map`, `rpm, on`, `inner.y` for a bus inside the bus), one output
  per name.
- **Constant**: accepts a vector `[1 2.5 3]`; in C it becomes a `static const` array with the values, and the
  block shows the size above it (`u16[3]`).
- In, Out and Goto/From have **Type** (the type of each element, or a `bus(...)`) and **Port dimensions**, as in
  Simulink: `1` a single value, `3` a vector of 3 elements, `-1` the size of the arriving signal (default of Out
  and Goto; In needs the size). The signal must arrive exactly in that type and size. The root In and Out blocks
  become arrays and structs inside `<name>_in_t` / `<name>_out_t`. Old files with `u16[3]` in the type are converted
  automatically when opened (Type `u16`, Port dimensions `3`).
- Computing blocks (Add, Multiply, Divide, Abs, Blend, Min/Max, Compare, logic, Switch, If Value, Limit,
  Hysteresis, Rate Limiter, Filter, Counter, Delay, Change Type, LUT, Integrator, Derivative, Merge) work element
  by element: the inputs have the same size or are a single value (used for every element). The block's type is
  the type of each element. A bus does not go into math: split it with a Bus Selector.
- Mux, Demux, Selector, Bus Creator and Bus Selector generate no code: they only rearrange elements.
- Vector size: 1 to 65535 elements.
- In C, vector math is emitted as a `for` loop (from 2 elements on).

## Enabled Subsystem, If Value, If and Merge

- **Enable** (Ports & Subsystems): a Subsystem with an Enable block inside is an **Enabled Subsystem**, as in
  Simulink. It gets an `enable` input and runs only in the steps in which it is greater than zero (`bool`,
  integer, fixed point or f32; for a vector, any element). In C it becomes `if (…) { … }`. Enable parameters:
  - **States when enabling**: `held` (the states stay as they were) or `reset` (Delay, Integrator, Counter,
    filters etc. return to their initial values when the subsystem runs again after a step in which it did not run);
  - **Show output port**: `on` shows an output with the enable signal.
- It cannot be an If Action or For Each Subsystem at the same time (one can be inside the other).

- **If Value** (Signal Routing): chooses a value. Inputs u1 … un for the conditions and one value input for the
  if, for each elseif and for the else. All inputs are always computed; only the output is chosen.
- **If** (Ports & Subsystems): as in Simulink. Number of inputs, If expression, Elseif expressions (separated by
  commas) and Show else condition. Each output activates an **If Action Subsystem**: a Subsystem with an
  **Action Port** block inside, which gets the `action` input. Only the active subsystem runs (`if (…) { … }` in
  C); the others are paused. **States when execution is resumed** of the Action Port: `held` (they keep their
  states) or `reset` (they return to their initial values when the subsystem runs again).
- Each Out of an Enabled or If Action Subsystem has **Output when disabled**: `held` (keeps the last value) or
  `reset` (returns to the **Initial output**), chosen Out by Out.
- **Merge**: joins the outputs of Enabled, If Action or Function-Call Subsystems; the output is that of the subsystem that ran in
  this step, and when none ran it keeps its value (Initial output at the start). Each input must come from one
  of these subsystems.
- Expressions (If and If Value): `u1 > 3000 && ~u2`, with `< <= > >= == ~=` (or `!=`), `&& || ~` (or `!`),
  parentheses, physical numbers and true / false. The u inputs are values (not vectors). A number is converted to
  the type of the input it is compared with, and comparisons the type already decides become constants. Two
  inputs compared with each other must have the same type.

## Function-Call and Triggered Subsystems

- **Trigger** (Ports & Subsystems), Trigger type `function-call`: a Subsystem with a Trigger block inside is a
  **Function-Call Subsystem**, as in Simulink. It gets a `function()` input and runs only when it is called; its
  Delays and other states change only in the calls. Each Out keeps its value between calls (Initial output before
  the first one).
- **Function-Call Generator** (Ports & Subsystems): calls the Function-Call Subsystem connected to its output
  **Number of iterations** times in each step in which its diagram runs (inside an Enabled Subsystem, only while it
  is enabled). In C, the subsystem becomes `{ … }`, or a `for` loop with more than one iteration. One generator calls
  one subsystem.
- **Output event of a Chart**: calls the Function-Call Subsystem connected to it each time the chart sends the event
  (see Chart).
- A function call (the `fcn_call` line) goes only to a `function()` input (a Function-Call Subsystem, or a chart with
  function-call input events). A Mux joins function calls for the trigger port of a chart. A Function-Call Subsystem
  cannot be an Enabled, If Action or For Each Subsystem at the same time (one can be inside the other).
- **Triggered Subsystem**: Trigger type `rising`, `falling` or `either`. The subsystem gets a `trigger` input and runs
  in the steps in which that signal has an edge of that type, as in Simulink: rising from negative or zero to
  positive (or from negative to zero), falling the reverse; after an edge to zero, leaving zero in the same direction
  gives no second edge. The first step gives no edge. With a vector, each element has its own detection and the subsystem
  runs when any of them has an edge. Its Outs keep their value between runs (Initial output before the first one).
  The same restrictions as a Function-Call Subsystem apply.

## Chart (Stateflow)

- **Chart** (Stateflow): a state machine, as a Stateflow chart. Double-click it (or Open chart) to edit its states
  and transitions; the breadcrumb goes back to the diagram.
- **Data** (panel on the right when nothing is selected): each data has a name, a scope, a type and an initial
  value. Inputs are the input ports of the chart and outputs its output ports, in the order of the list; an input
  can inherit the type of its line. Outputs and local data keep their value between steps. Scalar calibrations are
  read by name.
- **Events** (data with scope `event`): each one is an output, input or local event, as in Stateflow.
- **Output events**: each is an output port, after the data outputs. Trigger `function call`: connect it to the
  `function()` input of a Function-Call Subsystem (or of a chart with function-call input events) in the same
  diagram. `send(e);` or `e;` in an action runs the subsystem at once: it reads the values the chart has written, and
  the chart reads its outputs right after (an output of the subsystem can go back to a chart input, directly). In C,
  the subsystem (or the chart called) is a `static` function, called where the event is sent (see C code). An event
  without a line does nothing.
  Trigger `either edge`: the port is a bool that changes value for each event sent; when several are sent in one
  execution, the first changes the port at once and the others wait, one per execution (at most 255).
- **Input events**: the chart gets one `trigger` input (after the data inputs) and runs only when an input event
  occurs, once per event, in the order of the list; the first event enters the chart. Trigger `rising`, `falling` or
  `either` edge: the trigger port is a value or a vector with one element per input event (a Mux joins them), with
  the edge detection of a Triggered Subsystem. Trigger `function call`: the trigger port is a `function()` input,
  called by a Function-Call Generator (one per event through a Mux) or by the output events of another chart. All
  input events of a chart have the same kind (edges or function calls).
- **Local events**: `send(e);` (or `e;`) runs the chart at once with event `e`, from its active states, and then the
  action that sent it goes on, only while its state is still active (as in Stateflow). `send(e, S);` runs only state
  `S` (if active) with the event. An event sent again while it is being processed (a recursion) is a compile error.
  In C, the processing of the event is a `static` function, called where it is sent (see C code).
- **Events in labels**: a transition `e[condition]`, or `e1 | e2[condition]`, is taken only when one of these events
  is the one being processed; a transition without events is taken on any event (and in each step of a chart without
  input events). A state action `on e:` runs when the state is active and `e` occurs, after its during action.
  Default transitions have no events.
- **States**: drag a State from the left. The first line of its label is its name, then its actions: `en:` (entry),
  `du:` (during), `ex:` (exit), or several at once (`en, du:`); statements without a keyword are entry actions.
  A state drawn inside another is its child. "States inside" (panel of a state, or of the chart for the top level)
  sets the decomposition: exclusive (OR, one child active at a time) or parallel (AND, all children active; dashed,
  with their execution order, given by their position: top to bottom, then left to right).
- **Box** (square corners): groups states and junctions; it is not a state, it only has a name. The states inside it
  belong to the state around the box; moving the box moves them. Transitions cannot start or end on a box.
- **Junctions** (small circles): a transition can end on a junction and go on with the transitions out of it
  (drag from the ring of the junction), checked in their execution order: decisions (`if` / `else`), shared paths.
  When no transition out of a junction is true the evaluation goes back and tries the next transition before it
  (the condition actions already run stay done). A junction without transitions out ends the path: the transition
  is taken (its transition actions run) and no state is left nor entered. A chart without states is a flow chart:
  its default transition runs every step.
- **History junction** (H, inside a state): when the state is entered by its default (not by a transition to one
  of its children), it enters again the child that was active the last time (the first time: the default).
- **Transitions**: drag from the border of a state to another state or junction (or back to the same state). Label
  `[condition]{condition action}/transition action`. A transition to a state (or junction) inside its source is an
  inner transition; a transition can also go to the state around its source, or to any state of another level. A selected transition shows its ends: drag them to move them,
  also to another state; drag its label to move it. The transitions leaving a state are checked in their execution
  order (the number before the label; changed in the panel), and the first one whose condition is true is taken.
- **Default transition** (a dot and an arrow): each exclusive level with states has one; it gives the state entered
  first, directly or through junctions (a default path must always reach a state). The first state dropped in a
  level gets it; "Default state" in the panel of a state (or junction) moves it there.
- Execution, as in Stateflow: the first step (or the first input event) only enters the chart (default transitions and entry actions). Then,
  in each step, the transitions of the active state are checked: the first one taken runs its condition action,
  the exit actions (the deepest state first), its transition action and the entry actions of the states it enters
  (with their default transitions). If none is taken, the during action of the state runs, then its inner
  transitions, then the same for its active child (parallel children: all, in their execution order; they are
  exited in the reverse order). A chart inside an Enabled Subsystem with States `reset` starts again when enabled; inside a For
  Each, each iteration has its own chart.
- **Actions in C**: `=`, `+= -= *= /= %= &= |= ^= <<= >>=`, `++`, `--`, the C operators and parentheses, numbers
  (`10`, `10u`, `0x1F`, `2.5`), `true` / `false`, comments `//` and `/* */`. The arithmetic is that of C on a 32 bit
  MCU (`int` is 32 bits): integer promotions and the usual arithmetic conversions; the generated C has the casts
  that make them explicit.
- **Saturate on integer overflow** (parameter of the Chart, on by default): an operation that can overflow its
  type saturates (saturating helpers, only where the range of the values says that an overflow is possible). Off:
  unsigned operations wrap as in C, and a signed overflow, a division by zero or a bad shift (undefined in C) stops
  the simulation with an error.
- **Fixed point data**: a statement with fixed point data (or with a real number such as `2.5`) computes one sum
  (`a + b - 2.5`), one product (`k * a * b`) or one quotient (`a / b`), directly in the type of the data written,
  with the Rounding of the Chart: split longer expressions with local data. Fixed point data compared with a number
  are compared in their stored integers (the number is converted); two fixed point data compared must have the
  same type.
- **f32 data**: a statement with f32 data is computed in `float`; written to an integer it rounds toward zero and
  saturates.
- **Temporal logic**: `after(n, tick)`, `before(n, tick)`, `at(n, tick)` in conditions and `temporalCount(tick)`
  count the executions of the chart (steps, or input events) since the state was entered (of the state of the
  action, or the source state of the transition); with an input or local event, `after(n, e)` and the others count
  the events `e`. `n` is an integer number. The counter is the smallest unsigned type for the largest `n` and stops
  at its limit.
- Not supported yet: `sec` / `msec` / `usec` (write `tick`), `every`, loops through junctions, transitions between
  parallel states, functions, a chart called by Function-Call Generators and by a chart at the same time, charts
  that call each other. Data cannot be named `is`, `is_…`, `was_…`, `tc_…`, `ec_…`, `zc_…` or `t<number>` (internal
  names).

## For Each

A Subsystem with a **For Each** block inside becomes a For Each Subsystem, as in Simulink:

- The blocks inside run once for each partition of the partitioned inputs (Partitioned inputs: `all` or the port
  numbers, e.g. `1 3`).
- The type of an In inside is the type of one partition: In `u16` with input `u16[6]` gives 6 iterations; In
  `u16` with Port dimensions `2` and the same input gives 3. With two or more partitioned inputs, all must give
  the same number of iterations.
- Inputs that are not partitioned arrive whole in every iteration.
- The outputs of the iterations are concatenated: an Out `u16` inside comes out as `u16[n]`.
- Each iteration has its own states.
- In C a For Each is always a `for` loop (with any number of iterations): values used only inside the iteration
  are local variables of the loop, states become arrays (one element per iteration) and the outputs are arrays.
- A measured line cannot be inside a For Each (it would be one variable per iteration): take the signal out
  through an Out and measure it outside.

## Develop

```bash
npm install
npm run dev      # development server
npm run build    # builds mcu_coder.html (single file) at the root
npm test         # checks the C code of the examples (needs gcc; cppcheck for MISRA C)
```

`npm test` generates the C code of each example, compiles it with gcc (no warning allowed, no 64-bit type, no
`float` in a model without f32), runs it on random inputs with the undefined behavior sanitizer and compares its
outputs with the simulator. `engine_control` also runs a drive cycle (start, warm-up, tip-in, cruise with the lambda
closed loop, idle, sensor faults and a stop), so that most of its blocks run, and prints the coverage of its C code
(gcov); `supervisor` runs a scenario through the states of its charts (faults, history, temporal logic), with the
coverage of its C code. It also checks that `type_errors.mcu.json` gives an error in each function, that no two C
helpers have the same body and, with cppcheck installed, MISRA C on `engine_control`, `supervisor` and the random
models below with a short C code. It also builds 20 random block diagrams (math, logic, limit, discrete and lookup
table blocks with their calibrations, Enabled, Triggered and If Action Subsystems, with random types, rounding and
overflow, `tests/block_fuzz.ts`) and compares their C code with the simulator, and 20 models with random charts
(states, junctions, history, parallel states, temporal logic, events), comparing the C code, the simulator and an
independent interpreter of the chart semantics (`tests/chart_fuzz.ts`). GitHub runs it on each push.

## Calibrations

**Calibrations** tab, next to **Diagram**. They are stored in the model file (`*.mcu.json`).

- **Scalar** (one value), **Array** (a vector of values without an axis, at least 1 element), **Axis** (strictly
  increasing, at least 2 points, also checked after rounding to the type), **Curve** (names its axis), **Map**
  (names its X axis = columns and Y axis = rows).
- Each one has a name, an explicit type, a unit and a description; values are physical. Cell with an orange
  border: the value is not exact in the type (hover to see the stored value). Red: out of the type's range.
- Paste from Excel: copy the cells and press Ctrl+V on a cell of the grid.
- Changing the size of an axis adjusts the curves and maps that use it. Renaming a calibration renames it in
  the blocks and in the curves/maps.
- LUT 1D picks a curve and LUT 2D a map (the axes come from the calibration). The axis type must equal the
  block's X type / Y type and the type of the curve or map must equal the Output type. Value fields (Constant,
  Limit, Delay, Hysteresis, Rate Limiter, Filter) accept the name of a scalar calibration, which must have the
  block's type (the Filter's Factor accepts any integer/fixed point type).
- A Constant can also name an array calibration: its output is the vector (same type as the Constant's Output
  type), read by the blocks that work element by element. In C it is a `const` array in `<model>_cal.c`; in the
  A2L file, a `VAL_BLK` characteristic with `MATRIX_DIM`.

## Goto / From

Goto sends the signal to the From blocks with the same tag, in the same diagram, without a line. Each tag has
a single Goto, with an explicit type; the From picks the tag from a list and outputs the Goto's type. Renaming
the Goto's tag renames it in the From blocks. At the root, a Goto takes a root In or an output of a function,
and its From blocks go to inputs of functions or to a root Out.

## Data stores

As in Simulink, a **Data Store Memory** declares a variable that the **Data Store Read** and **Data Store Write**
blocks use without a line:

- The Data Store Memory has the name of the store (the name of the variable in C), its Type, Dimensions (1:
  a value, n: a vector) and its Initial value. The store is seen in its diagram and in every diagram inside it:
  one at the root is shared by all the functions (a global variable of `<model>.c`, declared `extern` in
  `<model>.h`: your code may also set it before calling a function), one inside a function is a state of that
  function. A name is declared once on a path: the same name in a diagram above is an error.
- Data Store Read outputs the value of the store; Data Store Write takes its input, which must have the type
  and size of the store. Both pick the store from a list.
- A store is set to its initial value by the `<name>_init()` of each function that reads or writes it. With
  **Initialize in init()** off (the block shows "no init"), `_init()` does not set it: it takes the initial
  value only at startup (the initializer of the C variable, so the initial value is a number), then only its
  Data Store Writes change it, e.g. a counter that a normal initialization keeps and another function clears.
  Such a store needs at least one Data Store Write.
- In a Task, a Write and the Reads or Writes of the same store run in the order of the lines between them
  (Read → Add → Write is an increment). Without a line, as the block Priority in Simulink, the order comes from
  the **Priority** of the subsystems that hold them (parameter of the Subsystem: an integer, the lower uses the
  store first): the two subsystems of one diagram that hold the Write and the other access need different
  Priorities. Otherwise it is an error that names the two subsystems and what each does (e.g. `set_a and get_a
  have no order (set_a writes it, get_a reads it)`): a read before a write, a write after a read or two writes
  without an order, found when the C code is generated (C code tab or simulation), and the two subsystems are
  marked red in the diagram. A Read or Write directly in the diagram, not in a
  subsystem, is ordered by a line only. Two Reads need no order. The Priority orders only the data store
  accesses; files of older versions had it on the Data Store Read and Write blocks and lose it when opened.
- A store of the root is written by one Task only (any number of Tasks may read it): with two writers its value
  would depend on the order your code calls them, so it is an error (the Tasks and the Data Store Memory are marked
  red).
- **Preemption level** (parameter of the Task): the level of the task or interrupt that calls it; a Task of a
  higher level can interrupt one of a lower level, the same level never.
- **Protected** (a store of the root): each Task that uses it works on its own copy (a `static` variable
  `<task>_<store>`), taken at the start of `_step()` and written back at its end (if the Task writes it), each
  time inside `MCU_ENTER_CRITICAL()` / `MCU_EXIT_CRITICAL()`. All the Protected stores of a Task are copied
  together, so a Task interrupted by another one never sees some stores new and others old (e.g. a sensor
  position and its voltage), nor two values of one store in the same step. **auto** (default): Protected when
  Tasks of different Preemption levels use the store; **on**: always; **off**: never (whether a single value is
  read or written in one access depends on the processor and the compiler; a vector never is, so a vector used
  by Tasks of different levels with off is an error). The names of the two macros are set in the Project panel
  (shown when nothing is selected); define them when compiling, with the functions of your MCU or RTOS that
  disable and enable the interrupts (or enter and exit a critical section). Without a definition the C code
  defines them empty, and the copies are not protected. The simulation runs one Task at a time and gives the
  same results.
- **Measure (A2L)** on (the block shows ◉ before the name): a data store of the root goes to `<model>.a2l` as a
  MEASUREMENT with the data store name, with its **Unit** and **Description** (see Measured signals and A2L file).
  A data store inside a function is a `static` variable: to measure it, move it to the root.
- A subsystem or a Task may have no Out when it writes a data store (a Task: a function without outputs).
- Not supported inside a For Each Subsystem.
- The simulation runs one function: a store of the root keeps the values of that function only.

## Variant Subsystem

A subsystem with a **Variant** block inside is a Variant Subsystem, as in Simulink: it holds several versions of
the same function (the choices) and the C code keeps only one of them when it is compiled, chosen by macros
(`#if`). For example a choice for the engines with variable valve lift and another for the others.

- Inside: its In and Out blocks, the Variant block and the choices (one subsystem each), without lines. Each
  choice takes the In blocks of the Variant Subsystem that have the names of its In blocks (it may use only some
  of them) and gives every Out, with the same names and types.
- Each choice has a **Variant control** (in its properties, shown on the block): a condition on the variant
  controls, with integers, `==` `!=` `<` `<=` `>` `>=`, `&&` `||` `!` and parentheses (e.g.
  `BUILD_TRANS == 2 && BUILD_MULTIAIR`), or `(default)`: the choice when no other condition holds. The first
  choice whose condition holds is the one compiled.
- The **Variants** tab lists the variant controls: name, integer value and description. In C they are macros
  defined by the project when the code is compiled (e.g. `-DBUILD_TRANS=2`); the values in the tab choose the
  choices in the simulation. They are not calibrations and are not in the A2L file.
- The C code has every choice inside `#if` / `#elif` / `#else` / `#endif`. A variant control not defined when
  compiling stops the compilation (`#error`), and so does a configuration where no condition holds and there is
  no `(default)` choice (the simulation stops with an error too). The states, constant arrays, data stores and
  helper functions that only some choices use are declared under the same conditions, so every configuration
  compiles without unused variables.
- A choice is a plain subsystem: Enabled, If Action, Triggered, For Each or other Variant Subsystems go inside it.
  A Variant Subsystem cannot be inside a For Each Subsystem. Data store blocks in two
  choices of one Variant Subsystem need no Priority between them (only one of them is in the code).
- A measured signal name is used once in the model, also in different choices.

## LUT with f32 or bool

- **f32 table**: X (and Y) type also f32, axes and table in f32. Search and interpolation are in float, each
  operation rounded to float (identical in simulation and in C). Result rounding does not apply.
- **bool table**: never interpolates. The axis modes are only floor, ceil or nearest (when choosing bool, a
  linear mode becomes nearest). The axes can be integer, fixed point or f32.
- There is no bool axis (it would have only two points): neither the LUT's X/Y type nor an axis calibration
  offers or accepts bool. f32 axes require an f32 or bool table; an integer table with an f32 axis, or an f32
  table with an integer axis, goes through a Change Type first.
- An f32 input outside the axis (or NaN) stays at the edge, as with integers.

## Blocks with state (per event)

They do not use time: each call of `<name>_step()` is one step.

- **Hysteresis** (Limits): bool output; true when the input ≥ On, false when ≤ Off; in between it keeps the
  previous value. Off must be less than On. Selectable initial value.
- **Rate Limiter** (Limits): the output follows the input, but rises at most Rise and falls at most Fall per
  step (physical values ≥ 0, or calibrations of the block's type).
- **Filter** (Discrete): first-order filter, y = y_previous + Factor × (input − y_previous). Factor from 0
  (frozen output) to 1 (output = input), a number or a scalar calibration of any integer/fixed point type. With a
  small factor and a coarse type the step rounds to 0 and the output stops short of the input: use a finer type.
- **Counter** (Discrete): counts the steps with *enable* true; *reset* (priority) clears it; it stops at the
  type's maximum. Integer types only (u8 … s32). Serves as a timer by counting events.

## Integrator and Derivative

As in Simulink, with the time between calls given by **Sample time T** (seconds): a number, a scalar
calibration, or an input (Source = input port, in Sample time type) when calls are not regular (per event).

- **Discrete-Time Integrator**: Integrator method Forward Euler y(k) = y(k−1) + K·T·u(k−1), Backward Euler
  y(k) = y(k−1) + K·T·u(k) or Trapezoidal y(k) = y(k−1) + K·T·(u(k) + u(k−1))/2; Gain value K, Initial
  condition, External reset (none, rising, falling, either, level, with a bool `reset` input), Limit output with
  Upper / Lower saturation limit. The state is kept in the output type: choose a resolution fine enough for the
  smallest step K·T·u. In Forward Euler the output does not depend on the input in the same step, so the
  integrator can close a feedback loop (like a Delay).
- **Discrete Derivative**: y(k) = K·(u(k) − u(k−1)) / T, with Initial condition for the previous input. With the
  Sample time in an input or a calibration, input u must have 8 or 16 bits.

## Parameter or port (Source)

In Limit (Lower, Upper), Hysteresis (On, Off), Rate Limiter (Rise, Fall) and Filter (Factor), each parameter has
a **Source**: *parameter* (a number or calibration in the panel) or *input port* (the block gets an input named
after the parameter, for example the output of a LUT). When switching, existing links follow their ports.

- Limit and Hysteresis: the port arrives in the block's type. If Lower > Upper, Upper applies; if Off ≥ On, On
  applies.
- Rate Limiter: the rise/fall ports arrive in **Step type** (preferably without offset, e.g. `fix(u16, 0.1)`),
  converted to steps of the block's type rounding to nearest; a negative value counts as 0.
- Filter: the factor port arrives in **Factor type** (e.g. `fix(u16, 1/1024)`); outside
  0 … 1 it is limited.
- Initial values remain parameters: they are used only in `_init()`, before any signal exists.

A block whose output is not connected (or feeds only such blocks) runs in the simulation but is left out of the C
code, as the block reduction of Embedded Coder. A value known when the C code is generated (a Constant, or a block
whose inputs are all known, of any type, f32 included) is used as a literal and the block computing it is left out: its
value is computed as the simulator does. A selection whose condition is known (Switch, If) keeps only the value
selected. Each value also has a range (its type, or what a Sum, Gain or conversion can give from the ranges of its
inputs): a test whose result the ranges decide is left out, such as a division by a divisor never or always 0, a
limit the value never reaches or a comparison always true, and so is a condition already known where it is checked
(a chart state checked again after actions that send no event, a transition condition opposite to the one just
taken) (MISRA C rule 14.3: no invariant condition).

There is no Gain block: multiplying by a constant is a Multiply with a Constant (number or calibration)
connected. An old file with Gain does not open and says so.

## Checks

Errors (red block; the C generator does not run while there is any): type different from the required one,
unconnected input, In/Out with a repeated port number, root In not connected, output of a function not
connected to a root Out (or to more than one), line between two functions, Goto/From at the root not between a root port and a function, Task inside a
subsystem or Subsystem at the root, Enable/Trigger/Action Port/For Each/Variant directly in a Task, empty Task or
subsystem or one without an Out (and without a Data Store Write), missing
calibration, one of the wrong type or with an error, inconsistent Goto/From, data store not declared or
declared twice on a path, Reads and Writes of a store without an order (see Data stores), store of the root
written by two Tasks, vector store used by Tasks of different Preemption levels with Protected off, choice of a Variant Subsystem with a
wrong Variant control or without an output of the Variant Subsystem, loop without a Delay (the signal depends on
itself; also the enable or trigger input of a subsystem that comes from its own output).

Warning (block with an orange border): Multiply whose result can exceed the range of the output type,
computed from the ranges of the input types (the block saturates or wraps, according to Overflow). Divide is
not evaluated: with the divisor near zero the result can always exceed it.

## C code (C code tab)

Shows the files and saves them to a folder (**Save files…**):

- `<model>.h` / `<model>.c`: for each Task, `<name>_init()` and
  `<name>_step(const <name>_in_t *in, <name>_out_t *out)` (without `in` or `out` when the function has no inputs or
  no outputs); the fields of the structs have the names of the root
  In and Out blocks connected to the function. Inner subsystems and Goto/From are expanded inside
  `_step`; Delays and the LUT search positions are `static` variables. A Function-Call Subsystem or a chart called by
  output events from more than one place, and the processing of a local event sent from more than one place, are
  `static` functions defined before `_step` (with the values of `_step` they read as parameters); called from one
  place, or very short, their code goes there. Inside a For Each Subsystem their code goes at each place.
- `<model>_cal.h` / `<model>_cal.c`: calibrations as `const`, with the stored integers (rounded to nearest) and
  the physical values in comments.
- `<model>.a2l`: calibrations and measurement variables for the calibration tool (see below).

`for` loops: the generator replaces with a `for` loop each stretch that repeats changing only array indexes in
progression (the elements of a vector, the iterations of a For Each), and checks each repetition. The code has
the same size with 10 or 5000 elements. Consecutive loops of the same size become one when each array used in
both is always read or written at the same index (for example, computing and then writing the output); each
block keeps its own saturation and rounding. Large local arrays (64 elements or more) used outside the loop are
`static`, so they do not take stack space.

Order inside `_step`: the blocks, then the outputs (`out->…`) and the measured signals, and last the Delays
store their input for the next call. So an Out connected directly to a Delay gives the previous value (and a
Delay connected to another Delay reads that one's previous value). Inside an Enabled or If Action Subsystem,
outputs, measured signals and Delays are updated at the end of its `if` block.

Math rules (the same in simulation):

- Fixed point V = S·Q + B. Every scale change uses exact fractions of the typed factors and offsets
  (0.1 = 1/10): Q = round((k·Q₁ + … + c) / d), then the block's Overflow (saturate or wrap).
- The C code uses only integers of up to 32 bits (`int32_t`, `uint32_t`), never `int64_t`, `uint64_t` or
  `double`. For each operation the generator looks, from the type ranges, for an exact 32-bit form (direct
  math, modulo 2³², division in parts, overflow test before multiplying). Only when none fits is the value kept
  in two 32-bit words (`mcu_w_t`), which is slower: this happens with 32-bit types and very different scales
  (for example u32 × a factor with 1e-6 resolution). An operation whose exact result exceeds 64 bits is a model
  error (use smaller types).
- Rounding: floor, ceil, zero, nearest (tie: away from zero).
- Divide: a zero divisor gives the limit of the output type, with the sign of u1.
- Blend: y = a + k·(b − a) in a single operation (k = 0 gives a, k = 1 gives b; outside 0 … 1 it extrapolates).
- Multiply with more than 2 inputs: multiplies two at a time, keeping each partial product in the output type.
- LUT: prelookup (u16 index and fraction, search from the previous segment, edges saturate; linear, floor, ceil,
  nearest modes) and interpolation on the integers, with one function for each type combination used. Maps
  interpolate in X and then in Y, like Simulink (two roundings).
- f32: each operation is rounded to float; compile without fused multiply-add (GCC: `-ffp-contract=off`).

The `examples/type_combinations` folder has a model with every type combination of each block
(`type_combinations.mcu.json`: rounding and overflow alternate, each result is a measured signal whose
description names the combination) and one with the combinations that must give an error
(`type_errors.mcu.json`, one subsystem for each, all listed in the C code tab).

The `examples/stateflow_stress` folder has the charts of the Stateflow stress test. `supervisor.mcu.json` uses
the chart features together: parallel (AND) states, a Box, history and connective junctions, entry, during, exit
and `on e:` actions, condition and transition actions, input events (rising, falling and either edge), local
events sent to a state, an edge output event driving a Triggered Subsystem, output events calling a
Function-Call Subsystem and a chart, temporal logic, a calibration read by name and a flow chart without
states. `large_chart.mcu.json` is a chart made by the random test generator (131 states, 236 transitions, local
events and a chart called by an event); its transitions connect random states, so they cross.

### MISRA C

The generated C code is written to follow MISRA C:2012 (C99). The code generator is checked with the MISRA
addon of cppcheck on the examples and on random models: no violations. Names that break rules 5.1 and 5.2 stop the
generation (see Measured signals and A2L file).

This is not a certification. cppcheck checks only part of the rules. To claim compliance in a project, check the
code with a qualified tool (e.g. Polyspace, Helix QAC, PC-lint Plus or LDRA). Document any deviation in a MISRA
Compliance:2020 record, e.g. the use of `float` in f32 models.

## Measured signals and A2L file

Like Simulink's signal properties: click a line and the panel shows **Signal name**, written on the line, and
**Measure (A2L)**. A measured line (◉ before the name) becomes a global variable with that name, in the signal's
type, updated on each `_step()` (and cleared in `_init()`), with unit and description. The properties belong to
the block's output: they apply to every branch of the line and are removed when the last link of that output is
deleted. The name of a measured line is unique in the whole model and cannot repeat that of a calibration, a
generated function or a signal inside `_step`. The C names seen from other files (measured signals,
calibrations, data stores, functions) differ in their first 31 characters, the other names outside the functions
in their first 63 (MISRA C, rules 5.1 and 5.2): the C code tab lists the names to change. The `extern`
declaration is in `<model>.h`. A measured vector signal becomes an array; a bus, a struct `<name>_t` declared in
`<model>.h`. Inside an Enabled or If Action Subsystem the variable changes only when the subsystem runs. A data
store of the root is measured from its Data Store Memory (see Data stores).

`<model>.a2l` is an ASAP2 fragment to go into the `MODULE` of the project's A2L with `/include "<model>.a2l"`.
It has only what is needed to interpret calibrations and measurements:

- `CHARACTERISTIC` (VALUE, CURVE, MAP), `AXIS_PTS` (axes, used as `COM_AXIS`) and `MEASUREMENT` (measured
  signals and data stores; vector: `MATRIX_DIM`; bus elements: `var.element`);
- `COMPU_METHOD`: fixed point → `LINEAR` (V = S·Q + B), integer and f32 → `IDENTICAL`, bool → `TAB_VERB`
  (`COMPU_VTAB` false/true);
- `RECORD_LAYOUT` per data type; maps are `[y][x]` in C, X varies fastest (`ROW_DIR`);
- limits = the type's range; `PHYS_UNIT` with the unit.

It has no `PROJECT`, `MODULE`, `MOD_COMMON` (byte order), `MOD_PAR` or `IF_DATA`: they come from the project's
A2L. Addresses are `0x0`; an A2L update tool fills them in from the `.elf` by name, which are the C variable
names. Auxiliary names (`COMPU_METHOD`, `RECORD_LAYOUT`) start with the model name, so they do not collide with
those of the project's A2L.

## Simulation (▶ Simulate)

Panel on the right: choose the function, type the inputs as physical values (it shows the stored integer; bool
inputs accept true/false or 1/0), and use Init, Step or Run N. Moving blocks does not restart the simulation;
changing the model does. The diagram lines show the physical value and, in parentheses, the stored integer.
The simulation runs the same operations as the C code with the same integer rules: the results are identical to
those of the generated C (tested by comparing thousands of steps with the C compiled by GCC).

## Lines

As in Simulink, the drawing of each line is saved in the model and the editor does not route lines continuously:

- A new line is routed once, at right angles around the blocks (and their names and types).
- Moving a block moves only the segments at its ports; moving a group of blocks moves the lines between them.
- Drag a segment to move it, or a corner to move its two segments; drag the first segment of a branch to slide its
  branch point along the line.
- Auto route draws again the lines of the selected blocks and lines.
- Removing a line keeps the drawing of the branches that leave it.
- Files saved before this are routed once when opened; save to keep the drawing.

## Issues and license

Issues are reported in [Issues](https://github.com/henrique-mescua/mcu_coder/issues) (the "Bug report" form);
attach the `.mcu.json` that shows the problem. The code is under the MIT license (`LICENSE` file).
