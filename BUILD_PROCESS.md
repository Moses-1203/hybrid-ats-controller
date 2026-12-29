# Build Process and Environment Setup

This guide covers setup, compilation, testing, and integration of the Automated Hybrid Power Transfer & Load-Shedding Controller (`hybrid-ats-controller`).

## Repository Structure

```text
hybrid-ats-controller/
├── src/
│   ├── controller.hpp      # Public API, structs, config defaults, and FSM declaration
│   └── controller.cpp      # Deterministic FSM and load-shedding implementation
├── tests/                  # Optional, recommended unit-test harness and scenario runner
│   └── test_runner.cpp
├── dashboard/
│   └── index.html          # Self-contained interactive SLD/SCADA dashboard (frontend)
├── docs/
│   ├── BUILD_PROCESS.md    # This guide
│   ├── MODUS_OPERANDI.md   # Backend architecture, state transitions, and I/O contract
│   └── HOW_TO_USE.md       # Operations, fault injection, and integration
└── README.md               # Project overview and quick start
```

## Prerequisites

- **C++ compiler:** GCC 9+ (`g++`) or Clang 10+ (`clang++`), with C++17 support.
- **Build tool (optional):** Make or CMake 3.16+.
- **Python 3.9+ (optional):** For automated fault-injection scripts or serving the dashboard locally.
- **Browser:** A modern browser such as Chrome, Edge, or Firefox to use the `dashboard/index.html` SCADA interface.

## Compile the Backend

The core controller is written in dependency-free C++ and uses only `<cstdint>` and `<string>`. It can be compiled as a standalone object file, linked into a test harness, or adapted for an embedded target such as an ESP32 or STM32 using PlatformIO or the Arduino IDE.

### Option A: Compile with `g++` (Linux, macOS, WSL, or MinGW)

Create the build directory, then compile the controller into an object file:

```sh
mkdir -p build
g++ -std=c++17 -Wall -Wextra -Wpedantic -O2 -c src/controller.cpp -o build/controller.o
```

To compile and run the test harness (`tests/test_runner.cpp`):

```sh
g++ -std=c++17 -Wall -Wextra -O2 src/controller.cpp tests/test_runner.cpp -o build/ats_test
./build/ats_test
```

### Option B: Embed on an ESP32 (Wokwi HIL proof)

1. Copy `src/controller.hpp` and `src/controller.cpp` into your PlatformIO or Arduino sketch folder.
2. In `loop()`, sample voltage, frequency, and state-of-charge (SoC) sensors—or Wokwi potentiometers—and map the readings to `SystemInputs`.
3. Calculate the elapsed time in seconds: `dtSec = (millis() - lastTickMs) / 1000.0f`.
4. Call `SystemOutputs out = controller.update(inputs, dtSec);`.
5. Drive the relay-module GPIO pins from `out.contactor*` and `out.relayTier*`.

## Verification Scenarios

Before integrating the frontend dashboard, verify that the compiled backend passes these deterministic scenarios:

- **Nominal grid:** Set $V = 230\text{ V}$, $f = 50\text{ Hz}$, and $\text{SoC} = 80\%$. Verify `activeState == GRID`, `contactorGrid == true`, and that all three tiers energize sequentially.
- **Grid brownout to inverter:** Drop $V$ to $180\text{ V}$, below the $190\text{ V}$ trip threshold. Verify an immediate transition to `DEAD_TIME` (all contactors and tiers off), followed by `INVERTER_BATTERY` after $2.0\text{ s}$.
- **Hysteresis and anti-chatter dwell:** Raise $V$ to $200\text{ V}$—above the $190\text{ V}$ trip threshold but below the $205\text{ V}$ recovery threshold. Verify that the controller remains on `INVERTER_BATTERY`. Then raise $V$ to $220\text{ V}$ and verify that it remains in the recovery band for a continuous $5.0\text{ s}$ before transferring through `DEAD_TIME` to `GRID`.
- **Low battery to generator:** While on `INVERTER_BATTERY`, lower `batterySoC` to $19\%$. When `genAvailable == true` and `genFault == false`, verify transfer through `DEAD_TIME` to `GENERATOR`.
- **SoC-based load shedding:** While on `INVERTER_BATTERY`, lower `batterySoC` to $35\%$. Verify that Tier 3 (`relayTier3`) is shed (`false`) while Tiers 1 and 2 remain energized.
- **Overload shedding:** Set `loadCurrentPct` to $98\%$. Verify that the highest active tier is shed one level at a time, down to the Tier 1 minimum.
- **Blackout and fault lockout:** Fail the grid, set `batterySoC` to $10\%$, and set `genFault` to `true`. Verify a transition to `FAULT_LOCKOUT` with all contactors and relays off.
