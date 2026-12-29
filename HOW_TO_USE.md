# How to Use the System

This guide explains how to operate the Automated Hybrid Power Transfer & Load-Shedding Controller through its C++ backend and the planned frontend SCADA dashboard.

## Use the C++ Backend

Instantiate `HybridATSController` with the default or custom thresholds, then call `update()` on each fixed simulation or real-time tick:

```cpp
#include "controller.hpp"
#include <iostream>

int main() {
  HybridATSController ats; // Uses the default ControllerConfig

  SystemInputs in{};
  in.gridVoltage    = 230.0f;
  in.gridFreq       = 50.0f;
  in.batterySoC     = 85.0f;
  in.genAvailable   = true;
  in.genFault       = false;
  in.loadCurrentPct = 60.0f;

  // Run one tick with dt = 0.1 s (10 Hz loop).
  SystemOutputs out = ats.update(in, 0.1f);

  std::cout << "Status: " << out.statusMsg << "\n"
        << "Contactors [G/I/Gen]: "
        << out.contactorGrid << "/"
        << out.contactorInverter << "/"
        << out.contactorGen << "\n"
        << "Load tiers [1/2/3]: "
        << out.relayTier1 << "/"
        << out.relayTier2 << "/"
        << out.relayTier3 << "\n";
  return 0;
}
```

## Interactive SLD Dashboard (Planned Frontend)

When `dashboard/index.html` is implemented, the dashboard is intended to provide:

- **Live single-line diagram (SLD):** Color-coded power paths showing which source contactor (`GRID`, `INVERTER`, `GEN`) is closed and which load buses (Tiers 1–3) are energized.
- **Telemetry readouts:** Active FSM state, `statusMsg`, `gridHealthyTimer_` (progress toward the $5.0\text{ s}$ dwell), and `deadTimeTimer_` (progress toward the $2.0\text{ s}$ interlock).
- **Manual input controls:**
  - Grid voltage: $0$–$280\text{ V}$.
  - Grid frequency: $45$–$55\text{ Hz}$.
  - Battery SoC: $0$–$100\%$.
  - Load current: $0$–$120\%$.
  - Toggle switches for `genAvailable` and `genFault`.
- **One-click fault-injection controls:**
  - **Brownout:** Set grid voltage to $175\text{ V}$ to trigger transfer to the inverter or generator.
  - **Blackout:** Set grid voltage and frequency to $0$.
  - **Voltage/frequency spike:** Set grid voltage to $265\text{ V}$ and frequency to $53.5\text{ Hz}$.
  - **Restore grid:** Return to nominal $230\text{ V}$ and $50.0\text{ Hz}$ to start the $5.0\text{ s}$ dwell timer.

## Suggested Portfolio Demo Flow

1. Start on nominal grid ($230\text{ V}$, $50\text{ Hz}$) with all three tiers energized.
2. Trigger **Brownout** to show the immediate break-before-make `DEAD_TIME` ($2.0\text{ s}$ with all outputs open), followed by staggered load reconnection on `INVERTER_BATTERY`.
3. Lower battery SoC below $40\%$ to demonstrate automatic Tier 3 shedding (HVAC and water pump off while critical and essential loads remain on).
4. Lower battery SoC below $20\%$ to demonstrate automatic transfer to `GENERATOR`.
5. Trigger **Restore grid** and observe the $5.0\text{ s}$ anti-chatter dwell before transfer back to `GRID`.
