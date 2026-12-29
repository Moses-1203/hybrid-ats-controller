# Automated Hybrid Power Transfer & Load-Shedding Controller

A deterministic C++17 Finite State Machine (FSM) and interactive HTML/SVG SCADA dashboard that safely manages power transfer across **Utility Grid**, **Inverter / Battery Bank**, and **Backup Generator** sources while enforcing break-before-make safety interlocks, anti-chatter hysteresis, and tiered load shedding.

---

## Overview

In facilities with unstable utility power—such as clinics, labs, telecom cabinets, and hybrid microgrids—conventional relay-based Automatic Transfer Switches (ATS) suffer from four structural failure modes:

| Risk | Root Cause | Controller Mitigation |
| :--- | :--- | :--- |
| **Contactor chatter & surges** | Single-threshold switching near nominal voltage | Dual trip/recovery **hysteresis** + **5.0s** continuous dwell timer |
| **Cross-connection / backfeeding** | Switching unsynchronized AC sources without a gap | Mandatory **2.0s `DEAD_TIME`** break-before-make interlock |
| **Inrush current overload** | Reconnecting all building loads simultaneously | **2.0s staggered** sequential reconnect (`Tier 1 → Tier 2 → Tier 3`) |
| **Premature battery depletion** | Treating critical and non-critical loads as one block | Priority **load shedding** on low SoC (`< 40%`) or overload (`≥ 95%`) |

---

## State Machine (`PowerState`)

```mermaid
stateDiagram-v2
    [*] --> GRID
    GRID --> DEAD_TIME: Grid fault (V/Hz out of trip band)
    INVERTER_BATTERY --> DEAD_TIME: Grid recovered (5.0s dwell) or SoC <= 20%
    GENERATOR --> DEAD_TIME: Grid recovered (5.0s dwell) or Gen fault
    FAULT_LOCKOUT --> DEAD_TIME: Any source healthy
    DEAD_TIME --> GRID: After 2.0s (all contactors open)
    DEAD_TIME --> INVERTER_BATTERY: After 2.0s (all contactors open)
    DEAD_TIME --> GENERATOR: After 2.0s (all contactors open)
```

* **`GRID`** — Primary utility supply active (`K_GRID` closed).
* **`DEAD_TIME`** — Mandatory **2.0s break-before-make interlock** forcing all contactors (`K_GRID`, `K_INV`, `K_GEN`) and load relays open before any incoming source closes.
* **`INVERTER_BATTERY`** — Secondary backup supply active (`K_INV` closed), governed by battery State of Charge (SoC) thresholds.
* **`GENERATOR`** — Tertiary backup supply active (`K_GEN` closed), monitored for availability and fault trips.
* **`FAULT_LOCKOUT`** — Safe de-energized state when no healthy source is available; continuously monitors for recovery.

---

## Safety & Control Parameters

| Parameter | Threshold / Value | Purpose |
| :--- | :--- | :--- |
| **Grid Trip Band (Voltage)** | `< 190V` or `> 250V` | Immediate disconnect on severe under/over-voltage |
| **Grid Recovery Band (Voltage)** | `205V – 240V` | Hysteresis band preventing borderline chatter |
| **Grid Trip Band (Frequency)** | `< 48 Hz` or `> 52 Hz` | Disconnect on unstable utility frequency |
| **Grid Recovery Band (Frequency)** | `49 Hz – 51 Hz` | Hysteresis band for frequency stabilization |
| **Grid Dwell Timer** | `5.0 s` | Continuous healthy duration required before returning to Grid |
| **Dead-Time Interlock** | `2.0 s` | Break-before-make gap preventing cross-connection |
| **Staggered Load Delay** | `2.0 s` per tier | Sequential `Tier 1 → Tier 2 → Tier 3` reconnect to limit inrush |
| **Battery SoC Thresholds** | `20%` min / `35%` recover / `40%` shed T3 | Protects battery health and preserves critical runtime |
| **Overload Shed Threshold** | `≥ 95%` load current | Automatic tier step-down under overload |

### Priority Load Tiers
* **Tier 1 (Critical):** Medical equipment, servers, security — energized first, shed last.
* **Tier 2 (Essential):** Lighting, fans, refrigeration — energized `2.0s` after Tier 1.
* **Tier 3 (Non-Critical):** HVAC, water pumps — energized `2.0s` after Tier 2; automatically shed below `40%` SoC on inverter or during overload.

---

## Interactive SCADA Dashboard

The browser-based dashboard (`dashboard/`) mirrors the C++ `HybridATSController` state machine in real time:

* **Single-Line Diagram (SLD):** Live SVG topology with hinged contactor blades (`K_GRID`, `K_INV`, `K_GEN`, `R_T1–R_T3`), source-aware directional current-flow animations, spinning generator rotor indicator, and an active `DEAD-TIME` interlock banner.
* **Load-Shedding Diagnostics:** Tier cards display live status and shed reasons (`ENERGIZED`, `SHED: DEAD-TIME`, `SHED: OVERLOAD ≥95%`, `SHED: LOW SoC <40%`, `STAGGER WAIT`).
* **Fault Injection & Sensor Controls:** One-click fault scenarios (**Brownout 175V**, **Blackout 0V**, **Volt/Freq Spike 260V**, **Overload 105%**, **Restore Nominal**), manual sensor sliders with hysteresis band indicators, and an **Auto Sim** toggle for hands-free battery discharge/recharge testing.
* **Simulation & Event Log:** Pause/Resume (which freezes diagram flow animations), `1x`/`2x` speed toggle, deterministic timer progress bars, and a filterable (`All` / `State` / `Faults`) timestamped event log.

---

## Repository Structure

```text
hybrid-ats-controller/
├── src/
│   ├── controller.hpp      # Public API, structs, thresholds & FSM declaration
│   └── controller.cpp      # Deterministic C++17 state machine & load-shedding logic
├── dashboard/
│   ├── index.html          # SCADA SLD layout & control deck
│   ├── styles.css          # Dark control-room theme & SVG flow/rotor animations
│   └── script.js           # JS mirror of HybridATSController & live UI bindings
├── BUILD_PROCESS.md        # Compilation & HIL deployment instructions
├── MODUS_OPERANDI.md       # Full I/O contract & state transition specification
├── HOW_TO_USE.md           # Integration guide & demo walkthrough
└── README.md               # Project overview & quick start
```

---

## Quick Start

### Launch the SCADA Dashboard
Open [dashboard/index.html](dashboard/index.html) directly in any modern browser, or serve the `dashboard/` directory locally:

```bash
python -m http.server 8080 --directory dashboard
```

### Compile the C++17 Core
The C++ core in `src/` has zero external runtime dependencies (`<cstdint>`, `<string>`) and targets both desktop toolchains and microcontrollers (e.g., ESP32 / STM32). See [BUILD_PROCESS.md](BUILD_PROCESS.md) for compilation and Hardware-in-the-Loop (HIL) deployment steps, and [MODUS_OPERANDI.md](MODUS_OPERANDI.md) for the full I/O contract.

---

## Future Improvements

* **Hardware-in-the-Loop (HIL) Verification:** Deploy `src/controller.cpp` to an ESP32 with voltage/current sensors (`ZMPT101B`, `ACS712`), contactor auxiliary feedback, and opto-isolated relay boards.
* **Three-Phase Monitoring:** Extend `SystemInputs` to monitor `L1/L2/L3` voltages, phase sequence, and phase imbalance.
* **Generator Auto-Start & Cool-Down:** Add `GEN_CRANKING` and `GEN_WARMUP` sub-states with crank-retry limits and cool-down timers.
* **Telemetry & Watchdog:** Stream state transitions over MQTT / Modbus RTU and integrate a hardware watchdog (IWDT) that forces all contactors open on firmware hang.
