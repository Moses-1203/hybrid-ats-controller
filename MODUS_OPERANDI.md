# Modus Operandi and Backend I/O Contract

This document defines the behavior, thresholds, state transitions, and input/output contract of the Automated Hybrid Power Transfer & Load-Shedding Controller (`HybridATSController`). The frontend SCADA dashboard should mirror this contract.

## System Inputs: `SystemInputs`

Inputs are supplied once per control cycle, along with the time step `dtSec` in seconds.

| Field | Type | Range / unit | Description |
| --- | --- | --- | --- |
| `gridVoltage` | `float` | V RMS | Measured utility-grid voltage. |
| `gridFreq` | `float` | Hz | Measured utility-grid frequency. |
| `batterySoC` | `float` | $0$–$100\%$ | Inverter battery state of charge. |
| `genAvailable` | `bool` | `true` / `false` | Whether the backup generator is running and ready. |
| `genFault` | `bool` | `true` / `false` | Generator over-temperature or fail-to-start fault. |
| `loadCurrentPct` | `float` | $0$–$120\%$ | Total load demand as a percentage of active-source capacity. |

## System Outputs: `SystemOutputs`

These are the outputs produced by the backend and displayed by the frontend dashboard.

| Field | Type | Description |
| --- | --- | --- |
| `contactorGrid` | `bool` | `true` when the grid contactor is closed (energized). |
| `contactorInverter` | `bool` | `true` when the inverter/battery contactor is closed. |
| `contactorGen` | `bool` | `true` when the backup-generator contactor is closed. |
| `relayTier1` | `bool` | Critical loads (medical equipment, servers, security). |
| `relayTier2` | `bool` | Essential loads (lighting, fans, refrigeration). |
| `relayTier3` | `bool` | Non-critical loads (HVAC, water pump). |
| `activeState` | `PowerState` | One of `GRID`, `DEAD_TIME`, `INVERTER_BATTERY`, `GENERATOR`, or `FAULT_LOCKOUT`. |
| `statusMsg` | `std::string` | Human-readable telemetry status message. |

> **Safety invariant:** At no time may more than one source contactor (`contactorGrid`, `contactorInverter`, `contactorGen`) be `true` simultaneously.

## Configuration: `ControllerConfig`

### Anti-chatter hysteresis bands

Separate trip and recovery thresholds help prevent relay chatter when utility voltage or frequency approaches a fault boundary.

| Measurement | Trip band | Recovery band |
| --- | --- | --- |
| Voltage | $190.0\text{ V} \le V \le 250.0\text{ V}$ | $205.0\text{ V} \le V \le 240.0\text{ V}$ |
| Frequency | $48.0\text{ Hz} \le f \le 52.0\text{ Hz}$ | $49.0\text{ Hz} \le f \le 51.0\text{ Hz}$ |

### Battery and load thresholds

- `minBatterySoC = 20.0%`: forces a transfer away from the inverter.
- `recoverBatterySoC = 35.0%`: minimum SoC for transferring back to the inverter from the generator or lockout.
- **Inverter Tier 3 shed threshold:** SoC below $40.0\%$ sheds Tier 3 while in `INVERTER_BATTERY`.
- `overloadPct = 95.0%`: triggers step-down load shedding.

### Deterministic timers

- `gridDwellSec = 5.0 s`: the grid must remain continuously within the recovery band for $5.0\text{ s}$ before transfer back to `GRID`.
- `deadTimeSec = 2.0 s`: mandatory break-before-make delay during which all contactors and load relays are open.
- `staggerStepSec = 2.0 s`: delay between re-energizing each successive load tier (Tier 1 → Tier 2 → Tier 3) to limit inrush current.

## State Machine Transitions

```text
   +----------------------------------------------------+
   |                        GRID                        |
   |  (contactorGrid = true)                            |
   +----------------------------------------------------+
      | Grid outside trip band          ^ Grid in recovery band
      v                                 | continuously >= 5.0 s
   +----------------------------------------------------+
   |                     DEAD_TIME                      |
   |  (ALL contactors = false, ALL relays = false)      |
   |  Mandatory 2.0 s break-before-make interlock        |
   +----------------------------------------------------+
      |                        |                    |
      | SoC > 20%              | SoC <= 20% &       | No healthy
      v                        | Gen OK             v source
+------------------+           v              +---------------+
| INVERTER_BATTERY |   +---------------+      | FAULT_LOCKOUT |
| (contactorInv)   |-->|   GENERATOR   |----->| (ALL offline) |
+------------------+   | (contactorGen)|      +---------------+
                       +---------------+
```

### Transition rules

#### From `GRID`

If `!isGridHealthy(in, false)`:

- If `batterySoC > 20%`, call `beginTransfer(INVERTER_BATTERY)`.
- Else, if `genAvailable && !genFault`, call `beginTransfer(GENERATOR)`.
- Otherwise, enter `FAULT_LOCKOUT`.

#### From `DEAD_TIME`

- Keep all contactors open while `deadTimeTimer_` increments by `dtSec`.
- When `deadTimeTimer_ >= 2.0 s`, transition to `targetState_`.

#### From `INVERTER_BATTERY`

- When `gridHealthyTimer_ >= 5.0 s`, call `beginTransfer(GRID)`.
- Otherwise, if `batterySoC <= 20%`:
  - If `genAvailable && !genFault`, call `beginTransfer(GENERATOR)`.
  - Otherwise, enter `FAULT_LOCKOUT`.

#### From `GENERATOR`

- When `gridHealthyTimer_ >= 5.0 s`, call `beginTransfer(GRID)`.
- Otherwise, if `genFault || !genAvailable`:
  - If `batterySoC > 35%`, call `beginTransfer(INVERTER_BATTERY)`.
  - Otherwise, enter `FAULT_LOCKOUT`.

#### From `FAULT_LOCKOUT`

All contactors and load relays remain off until a recovery condition is met: `gridHealthyTimer_ >= 5.0 s`, `batterySoC > 35%`, or `genAvailable && !genFault`.

## Load Shedding and Staggered Reconnection

- In `DEAD_TIME` or `FAULT_LOCKOUT`, `energizedTier_` is forced to `0` (`relayTier1 = relayTier2 = relayTier3 = false`).
- In other states, `maxAllowed` defaults to `3`.
- If `activeState == INVERTER_BATTERY` and `batterySoC < 40%`, set `maxAllowed = 2` to shed Tier 3.
- If `loadCurrentPct >= 95%`, reduce `maxAllowed` to `max(1, energizedTier_ - 1)` and reset `staggerTimer_`.
- If `energizedTier_ < maxAllowed`, energize Tier 1 immediately when connected to a source (`energizedTier_ == 0`). Energize Tiers 2 and 3 in successive steps after $2.0\text{ s}$ each.
