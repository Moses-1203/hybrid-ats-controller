#include "controller.hpp"

#include <algorithm>
#include <cmath>
#include <utility>

namespace {
constexpr float kMinTimeStepSec = 0.0f;

bool isFinite(float value) {
    return std::isfinite(value);
}
}  // namespace

HybridATSController::HybridATSController(const ControllerConfig& config)
    : config_(config) {
    reset();
}

void HybridATSController::reset() {
    state_ = PowerState::GRID;
    targetState_ = PowerState::GRID;
    deadTimeTimer_ = 0.0f;
    gridHealthyTimer_ = 0.0f;
    staggerTimer_ = 0.0f;
    energizedTier_ = 3;
}

bool HybridATSController::isGridHealthy(
    const SystemInputs& inputs,
    bool usingRecoveryBand) const {
    const float voltageLow = usingRecoveryBand ? config_.gridRecoverLowV : config_.gridTripLowV;
    const float voltageHigh = usingRecoveryBand ? config_.gridRecoverHighV : config_.gridTripHighV;
    const float frequencyLow = usingRecoveryBand ? config_.freqRecoverLowHz : config_.freqTripLowHz;
    const float frequencyHigh = usingRecoveryBand ? config_.freqRecoverHighHz : config_.freqTripHighHz;

    return isFinite(inputs.gridVoltage) && isFinite(inputs.gridFreq) &&
           inputs.gridVoltage >= voltageLow && inputs.gridVoltage <= voltageHigh &&
           inputs.gridFreq >= frequencyLow && inputs.gridFreq <= frequencyHigh;
}

void HybridATSController::beginTransfer(PowerState next) {
    targetState_ = next;
    state_ = PowerState::DEAD_TIME;
    deadTimeTimer_ = 0.0f;
    staggerTimer_ = 0.0f;
    energizedTier_ = 0;
}

void HybridATSController::enterFaultLockout() {
    state_ = PowerState::FAULT_LOCKOUT;
    targetState_ = PowerState::FAULT_LOCKOUT;
    deadTimeTimer_ = 0.0f;
    staggerTimer_ = 0.0f;
    energizedTier_ = 0;
}

void HybridATSController::applyLoadShedding(
    const SystemInputs& inputs,
    float dtSec,
    SystemOutputs& outputs) {
    if (state_ == PowerState::DEAD_TIME || state_ == PowerState::FAULT_LOCKOUT) {
        energizedTier_ = 0;
        outputs.relayTier1 = false;
        outputs.relayTier2 = false;
        outputs.relayTier3 = false;
        return;
    }

    int maxAllowed = 3;
    if (state_ == PowerState::INVERTER_BATTERY &&
        inputs.batterySoC < config_.inverterShedTier3SoC) {
        maxAllowed = 2;
    }
    if (inputs.loadCurrentPct >= config_.overloadPct) {
        maxAllowed = energizedTier_ > 1 ? energizedTier_ - 1 : 1;
        staggerTimer_ = 0.0f;
    }

    if (energizedTier_ < maxAllowed) {
        if (energizedTier_ == 0) {
            ++energizedTier_;
            staggerTimer_ = 0.0f;
        } else {
            staggerTimer_ += dtSec;
            if (staggerTimer_ >= config_.staggerStepSec) {
                ++energizedTier_;
                staggerTimer_ = 0.0f;
            }
        }
    } else if (energizedTier_ > maxAllowed) {
        energizedTier_ = maxAllowed;
        staggerTimer_ = 0.0f;
    }

    outputs.relayTier1 = energizedTier_ >= 1;
    outputs.relayTier2 = energizedTier_ >= 2;
    outputs.relayTier3 = energizedTier_ >= 3;
}

SystemOutputs HybridATSController::update(const SystemInputs& inputs, float dtSec) {
    SystemOutputs outputs;
    const float safeDtSec = isFinite(dtSec) ? std::max(dtSec, kMinTimeStepSec) : 0.0f;

    if (isGridHealthy(inputs, true)) {
        gridHealthyTimer_ = std::min(gridHealthyTimer_ + safeDtSec, config_.gridDwellSec);
    } else {
        gridHealthyTimer_ = 0.0f;
    }

    switch (state_) {
        case PowerState::GRID:
            outputs.contactorGrid = true;
            outputs.statusMsg = "On Grid (Nominal)";
            if (!isGridHealthy(inputs, false)) {
                if (isFinite(inputs.batterySoC) && inputs.batterySoC > config_.minBatterySoC) {
                    beginTransfer(PowerState::INVERTER_BATTERY);
                    outputs.statusMsg = "Grid Fault - Transferring to Inverter";
                } else if (inputs.genAvailable && !inputs.genFault) {
                    beginTransfer(PowerState::GENERATOR);
                    outputs.statusMsg = "Grid Fault and Low SoC - Transferring to Generator";
                } else {
                    enterFaultLockout();
                    outputs.statusMsg = "Grid Fault - No Backup Available";
                }
            }
            break;

        case PowerState::DEAD_TIME:
            deadTimeTimer_ += safeDtSec;
            outputs.statusMsg = std::string("Break-Before-Make Dead-Time -> ") +
                                powerStateName(targetState_);
            if (deadTimeTimer_ >= config_.deadTimeSec) {
                state_ = targetState_;
                deadTimeTimer_ = config_.deadTimeSec;
                staggerTimer_ = 0.0f;
            }
            break;

        case PowerState::INVERTER_BATTERY:
            outputs.contactorInverter = true;
            outputs.statusMsg = "On Inverter/Battery";
            if (gridHealthyTimer_ >= config_.gridDwellSec) {
                beginTransfer(PowerState::GRID);
            } else if (!isFinite(inputs.batterySoC) || inputs.batterySoC <= config_.minBatterySoC) {
                if (inputs.genAvailable && !inputs.genFault) {
                    beginTransfer(PowerState::GENERATOR);
                } else {
                    enterFaultLockout();
                }
            }
            break;

        case PowerState::GENERATOR:
            outputs.contactorGen = true;
            outputs.statusMsg = "On Backup Generator";
            if (gridHealthyTimer_ >= config_.gridDwellSec) {
                beginTransfer(PowerState::GRID);
            } else if (inputs.genFault || !inputs.genAvailable) {
                if (isFinite(inputs.batterySoC) &&
                    inputs.batterySoC > config_.recoverBatterySoC) {
                    beginTransfer(PowerState::INVERTER_BATTERY);
                } else {
                    enterFaultLockout();
                }
            }
            break;

        case PowerState::FAULT_LOCKOUT:
            outputs.statusMsg = "FAULT LOCKOUT - All Sources Offline";
            if (gridHealthyTimer_ >= config_.gridDwellSec) {
                beginTransfer(PowerState::GRID);
            } else if (isFinite(inputs.batterySoC) &&
                       inputs.batterySoC > config_.recoverBatterySoC) {
                beginTransfer(PowerState::INVERTER_BATTERY);
            } else if (inputs.genAvailable && !inputs.genFault) {
                beginTransfer(PowerState::GENERATOR);
            }
            break;
    }

    outputs.activeState = state_;
    applyLoadShedding(inputs, safeDtSec, outputs);
    return outputs;
}

const char* powerStateName(PowerState state) {
    switch (state) {
        case PowerState::GRID: return "GRID";
        case PowerState::DEAD_TIME: return "DEAD_TIME";
        case PowerState::INVERTER_BATTERY: return "INVERTER_BATTERY";
        case PowerState::GENERATOR: return "GENERATOR";
        case PowerState::FAULT_LOCKOUT: return "FAULT_LOCKOUT";
    }
    return "UNKNOWN";
}
