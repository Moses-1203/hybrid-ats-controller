#pragma once

#include <string>

// Reference/simulation controller only. This code is not a certified protection
// relay or a substitute for a reviewed, fail-safe electrical protection system.
enum class PowerState {
    GRID,
    DEAD_TIME,
    INVERTER_BATTERY,
    GENERATOR,
    FAULT_LOCKOUT,
};

struct SystemInputs {
    float gridVoltage = 230.0f;
    float gridFreq = 50.0f;
    float batterySoC = 85.0f;
    bool genAvailable = true;
    bool genFault = false;
    float loadCurrentPct = 55.0f;
};

struct SystemOutputs {
    bool contactorGrid = false;
    bool contactorInverter = false;
    bool contactorGen = false;
    bool relayTier1 = false;
    bool relayTier2 = false;
    bool relayTier3 = false;
    PowerState activeState = PowerState::GRID;
    std::string statusMsg;
};

struct ControllerConfig {
    float gridTripLowV = 190.0f;
    float gridRecoverLowV = 205.0f;
    float gridTripHighV = 250.0f;
    float gridRecoverHighV = 240.0f;
    float freqTripLowHz = 48.0f;
    float freqRecoverLowHz = 49.0f;
    float freqTripHighHz = 52.0f;
    float freqRecoverHighHz = 51.0f;

    float minBatterySoC = 20.0f;
    float recoverBatterySoC = 35.0f;
    float inverterShedTier3SoC = 40.0f;
    float overloadPct = 95.0f;

    float gridDwellSec = 5.0f;
    float deadTimeSec = 2.0f;
    float staggerStepSec = 2.0f;
};

class HybridATSController {
public:
    explicit HybridATSController(const ControllerConfig& config = ControllerConfig{});

    // Advances the deterministic simulation by dtSec and returns the resulting
    // contactor, load-shed, state, and status outputs.
    SystemOutputs update(const SystemInputs& inputs, float dtSec);

    void reset();

    bool isGridHealthy(const SystemInputs& inputs, bool usingRecoveryBand) const;

    PowerState state() const { return state_; }
    PowerState targetState() const { return targetState_; }
    float deadTimeTimer() const { return deadTimeTimer_; }
    float gridHealthyTimer() const { return gridHealthyTimer_; }
    float staggerTimer() const { return staggerTimer_; }
    int energizedTier() const { return energizedTier_; }
    const ControllerConfig& config() const { return config_; }

private:
    void beginTransfer(PowerState next);
    void enterFaultLockout();
    void applyLoadShedding(const SystemInputs& inputs, float dtSec, SystemOutputs& outputs);

    ControllerConfig config_;
    PowerState state_ = PowerState::GRID;
    PowerState targetState_ = PowerState::GRID;
    float deadTimeTimer_ = 0.0f;
    float gridHealthyTimer_ = 0.0f;
    float staggerTimer_ = 0.0f;
    int energizedTier_ = 3;
};

const char* powerStateName(PowerState state);
