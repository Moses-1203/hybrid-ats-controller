document.addEventListener('DOMContentLoaded', () => {
  const PowerState = Object.freeze({
    GRID: 'GRID',
    DEAD_TIME: 'DEAD_TIME',
    INVERTER_BATTERY: 'INVERTER_BATTERY',
    GENERATOR: 'GENERATOR',
    FAULT_LOCKOUT: 'FAULT_LOCKOUT',
  });

  const DEFAULT_CONFIG = Object.freeze({
    gridTripLowV: 190.0,
    gridRecoverLowV: 205.0,
    gridTripHighV: 250.0,
    gridRecoverHighV: 240.0,
    freqTripLowHz: 48.0,
    freqRecoverLowHz: 49.0,
    freqTripHighHz: 52.0,
    freqRecoverHighHz: 51.0,
    minBatterySoC: 20.0,
    recoverBatterySoC: 35.0,
    inverterShedTier3SoC: 40.0,
    overloadPct: 95.0,
    gridDwellSec: 5.0,
    deadTimeSec: 2.0,
    staggerStepSec: 2.0,
  });

  class HybridATSController {
    constructor(cfg = DEFAULT_CONFIG) {
      this.cfg = { ...cfg };
      this.reset();
    }

    reset() {
      this.state = PowerState.GRID;
      this.targetState = PowerState.GRID;
      this.deadTimeTimer = 0;
      this.gridHealthyTimer = 0;
      this.staggerTimer = 0;
      this.energizedTier = 3;
    }

    isGridHealthy(inp, usingRecoveryBand) {
      const cfg = this.cfg;
      const vLo = usingRecoveryBand ? cfg.gridRecoverLowV : cfg.gridTripLowV;
      const vHi = usingRecoveryBand ? cfg.gridRecoverHighV : cfg.gridTripHighV;
      const fLo = usingRecoveryBand ? cfg.freqRecoverLowHz : cfg.freqTripLowHz;
      const fHi = usingRecoveryBand ? cfg.freqRecoverHighHz : cfg.freqTripHighHz;
      return inp.gridVoltage >= vLo && inp.gridVoltage <= vHi &&
        inp.gridFreq >= fLo && inp.gridFreq <= fHi;
    }

    beginTransfer(next) {
      this.targetState = next;
      this.state = PowerState.DEAD_TIME;
      this.deadTimeTimer = 0;
      this.energizedTier = 0;
      this.staggerTimer = 0;
    }

    applyLoadShedding(inp, dtSec, out) {
      if (this.state === PowerState.DEAD_TIME || this.state === PowerState.FAULT_LOCKOUT) {
        this.energizedTier = 0;
        out.relayTier1 = out.relayTier2 = out.relayTier3 = false;
        return;
      }

      let maxAllowed = 3;
      if (this.state === PowerState.INVERTER_BATTERY && inp.batterySoC < this.cfg.inverterShedTier3SoC) {
        maxAllowed = 2;
      }
      if (inp.loadCurrentPct >= this.cfg.overloadPct) {
        maxAllowed = this.energizedTier > 1 ? this.energizedTier - 1 : 1;
        this.staggerTimer = 0;
      }

      if (this.energizedTier < maxAllowed) {
        this.staggerTimer += dtSec;
        if (this.energizedTier === 0 || this.staggerTimer >= this.cfg.staggerStepSec) {
          this.energizedTier++;
          this.staggerTimer = 0;
        }
      } else if (this.energizedTier > maxAllowed) {
        this.energizedTier = maxAllowed;
      }

      out.relayTier1 = this.energizedTier >= 1;
      out.relayTier2 = this.energizedTier >= 2;
      out.relayTier3 = this.energizedTier >= 3;
    }

    update(inp, dtSec) {
      const out = {
        contactorGrid: false, contactorInverter: false, contactorGen: false,
        relayTier1: false, relayTier2: false, relayTier3: false,
        activeState: this.state, statusMsg: '',
      };

      if (this.isGridHealthy(inp, true)) {
        this.gridHealthyTimer = Math.min(this.gridHealthyTimer + dtSec, this.cfg.gridDwellSec);
      } else {
        this.gridHealthyTimer = 0;
      }

      switch (this.state) {
        case PowerState.GRID:
          out.contactorGrid = true;
          out.statusMsg = 'On Grid (Nominal)';
          if (!this.isGridHealthy(inp, false)) {
            if (inp.batterySoC > this.cfg.minBatterySoC) {
              this.beginTransfer(PowerState.INVERTER_BATTERY);
              out.statusMsg = 'Grid Fault → Transferring to Inverter';
            } else if (inp.genAvailable && !inp.genFault) {
              this.beginTransfer(PowerState.GENERATOR);
              out.statusMsg = 'Grid Fault & Low SoC → Transferring to Gen';
            } else {
              this.state = PowerState.FAULT_LOCKOUT;
              out.statusMsg = 'Grid Fault — No Backup Available';
            }
          }
          break;
        case PowerState.DEAD_TIME:
          this.deadTimeTimer += dtSec;
          out.statusMsg = `Break-Before-Make Dead-Time → ${this.targetState}`;
          if (this.deadTimeTimer >= this.cfg.deadTimeSec) {
            this.state = this.targetState;
            this.staggerTimer = 0;
          }
          break;
        case PowerState.INVERTER_BATTERY:
          out.contactorInverter = true;
          out.statusMsg = 'On Inverter/Battery';
          if (this.gridHealthyTimer >= this.cfg.gridDwellSec) {
            this.beginTransfer(PowerState.GRID);
          } else if (inp.batterySoC <= this.cfg.minBatterySoC) {
            if (inp.genAvailable && !inp.genFault) this.beginTransfer(PowerState.GENERATOR);
            else this.state = PowerState.FAULT_LOCKOUT;
          }
          break;
        case PowerState.GENERATOR:
          out.contactorGen = true;
          out.statusMsg = 'On Backup Generator';
          if (this.gridHealthyTimer >= this.cfg.gridDwellSec) {
            this.beginTransfer(PowerState.GRID);
          } else if (inp.genFault || !inp.genAvailable) {
            if (inp.batterySoC > this.cfg.recoverBatterySoC) this.beginTransfer(PowerState.INVERTER_BATTERY);
            else this.state = PowerState.FAULT_LOCKOUT;
          }
          break;
        case PowerState.FAULT_LOCKOUT:
          out.statusMsg = 'FAULT LOCKOUT — All Sources Offline';
          if (this.gridHealthyTimer >= this.cfg.gridDwellSec) this.beginTransfer(PowerState.GRID);
          else if (inp.batterySoC > this.cfg.recoverBatterySoC) this.beginTransfer(PowerState.INVERTER_BATTERY);
          else if (inp.genAvailable && !inp.genFault) this.beginTransfer(PowerState.GENERATOR);
          break;
      }

      out.activeState = this.state;
      this.applyLoadShedding(inp, dtSec, out);
      return out;
    }
  }

  const ats = new HybridATSController();
  let isPaused = false;
  let simSpeed = 1;
  let lastFrameTime = performance.now();
  let prevState = ats.state;
  let prevTier = ats.energizedTier;
  let prevContactors = 'G--';
  const byId = (id) => document.getElementById(id);
  const el = {};
  [
    'statusMsgDisplay stateBadge stateDot stateText btnPausePlay pauseIcon pauseText btnSpeed btnReset btnClearLog eventLog',
    'sliderVoltage sliderFreq sliderSoC sliderLoad valVoltage valFreq valSoC valLoad toggleAutoSoC toggleGenAvailable toggleGenFault',
    'btnFaultBrownout btnFaultBlackout btnFaultSpike btnFaultOverload btnRestoreGrid',
    'dwellTimerText dwellTimerBar deadTimerText deadTimerBar staggerTimerText staggerTimerBar',
    'telTargetState telTier telGridTrip telGridRec',
    'boxGrid svgGridReadout svgGridPill svgGridPillText wireGridTop bladeGrid lblGridState wireGridBot',
    'boxInv svgInvReadout svgInvBar wireInvTop bladeInv lblInvState wireInvBot',
    'boxGen svgGenReadout svgGenPill svgGenPillText wireGenTop bladeGen lblGenState wireGenBot',
    'busbarLive busFlowLeft busFlowRight svgBusLabel interlockLine interlockBox interlockText',
  ].join(' ').split(/\s+/).forEach((id) => { el[id] = byId(id); });

  const tierEls = [1, 2, 3].map((n) => ({
    top: byId(`wireT${n}Top`), bottom: byId(`wireT${n}Bot`), blade: byId(`bladeT${n}`),
    label: byId(`lblT${n}State`), box: byId(`boxT${n}`), pill: byId(`pillT${n}`),
    pillText: byId(`pillT${n}Text`),
  }));

  function getInputs() {
    return {
      gridVoltage: parseFloat(el.sliderVoltage.value),
      gridFreq: parseFloat(el.sliderFreq.value),
      batterySoC: parseFloat(el.sliderSoC.value),
      loadCurrentPct: parseFloat(el.sliderLoad.value),
      genAvailable: el.toggleGenAvailable.checked,
      genFault: el.toggleGenFault.checked,
    };
  }

  let activeLogFilter = 'all';

  function rowMatchesFilter(row) {
    if (activeLogFilter === 'all') return true;
    const tone = row.dataset.tone || 'info';
    if (activeLogFilter === 'fault') return tone === 'fault' || tone === 'warn';
    if (activeLogFilter === 'state') return row.dataset.kind === 'state';
    return true;
  }

  function applyLogFilter() {
    Array.from(el.eventLog.children).forEach((row) => {
      row.style.display = rowMatchesFilter(row) ? '' : 'none';
    });
  }

  function appendLog(msg, tone = 'info') {
    const now = new Date();
    const ts = `${now.toTimeString().split(' ')[0]}.${String(now.getMilliseconds()).padStart(3, '0')}`;
    const colors = { grid: 'text-emerald-400', inv: 'text-cyan-400', warn: 'text-amber-400', fault: 'text-rose-400', info: 'text-slate-300' };
    const row = document.createElement('div');
    row.className = 'flex items-start gap-2 leading-tight';
    row.dataset.tone = tone;
    row.dataset.kind = /^(STATE:|CONTACTOR:|LOADS )/.test(msg) ? 'state' : 'event';
    row.innerHTML = `<span class="text-slate-500 shrink-0">[${ts}]</span><span class="${colors[tone] || colors.info}">${msg}</span>`;
    if (!rowMatchesFilter(row)) row.style.display = 'none';
    el.eventLog.prepend(row);
    while (el.eventLog.children.length > 80) el.eventLog.removeChild(el.eventLog.lastChild);
  }

  function getShedReason(tierIdx, inp, out, energized) {
    if (out.activeState === PowerState.DEAD_TIME) return 'SHED: DEAD-TIME';
    if (out.activeState === PowerState.FAULT_LOCKOUT) return 'SHED: LOCKOUT';
    if (inp.loadCurrentPct >= ats.cfg.overloadPct) return 'SHED: OVERLOAD ≥95%';
    if (out.activeState === PowerState.INVERTER_BATTERY && tierIdx === 2 && inp.batterySoC < ats.cfg.inverterShedTier3SoC) {
      return 'SHED: LOW SoC <40%';
    }
    if (energized) return 'STAGGER WAIT';
    return 'OFF / SHED';
  }

  function renderUI(inp, out) {
    const diagram = byId('sldSvg');
    el.valVoltage.textContent = `${inp.gridVoltage.toFixed(1)} V`;
    el.valFreq.textContent = `${inp.gridFreq.toFixed(1)} Hz`;
    el.valSoC.textContent = `${inp.batterySoC.toFixed(1)} %`;
    el.valLoad.textContent = `${inp.loadCurrentPct.toFixed(1)} %`;
    const tripV = inp.gridVoltage >= 190 && inp.gridVoltage <= 250;
    const tripF = inp.gridFreq >= 48 && inp.gridFreq <= 52;
    el.valVoltage.className = `text-xs font-mono font-bold tabular-nums ${tripV ? 'text-emerald-400' : 'text-rose-400'}`;
    el.valFreq.className = `text-xs font-mono font-bold tabular-nums ${tripF ? 'text-emerald-400' : 'text-rose-400'}`;
    el.valSoC.className = `text-xs font-mono font-bold tabular-nums ${inp.batterySoC <= 20 ? 'text-rose-400' : inp.batterySoC < 40 ? 'text-amber-400' : 'text-cyan-400'}`;
    el.valLoad.className = `text-xs font-mono font-bold tabular-nums ${inp.loadCurrentPct >= 95 ? 'text-rose-400' : 'text-slate-100'}`;

    const styles = {
      GRID: ['bg-emerald-500/15 text-emerald-300 border-emerald-500/40', 'bg-emerald-400 animate-pulse', 'text-emerald-400', '#10b981'],
      INVERTER_BATTERY: ['bg-cyan-500/15 text-cyan-300 border-cyan-500/40', 'bg-cyan-400 animate-pulse', 'text-cyan-400', '#22d3ee'],
      GENERATOR: ['bg-amber-500/15 text-amber-300 border-amber-500/40', 'bg-amber-400 animate-pulse', 'text-amber-400', '#f59e0b'],
      DEAD_TIME: ['bg-amber-500/20 text-amber-200 border-amber-400/60', 'bg-amber-300 animate-ping', 'text-amber-300', '#475569'],
      FAULT_LOCKOUT: ['bg-rose-500/20 text-rose-300 border-rose-500/60', 'bg-rose-500 animate-ping', 'text-rose-400', '#475569'],
    };
    const [badge, dot, msgColor, busColor] = styles[out.activeState];
    el.stateBadge.className = `px-3.5 py-1.5 rounded-full font-mono text-xs font-bold tracking-wider border flex items-center gap-2 ${badge}`;
    el.stateDot.className = `w-2 h-2 rounded-full ${dot}`;
    el.stateText.textContent = out.activeState;
    el.statusMsgDisplay.className = `text-xs font-mono font-medium mt-0.5 tracking-tight ${msgColor}`;
    el.statusMsgDisplay.textContent = out.statusMsg;

    const gridRec = ats.isGridHealthy(inp, true);
    const gridTrip = ats.isGridHealthy(inp, false);
    diagram.classList.toggle('grid-warning', gridTrip && !gridRec);
    diagram.classList.toggle('grid-trip', !gridTrip);
    diagram.classList.toggle('generator-fault', inp.genFault);
    diagram.classList.toggle('battery-low', inp.batterySoC < ats.cfg.inverterShedTier3SoC);
    el.svgGridReadout.textContent = `${inp.gridVoltage.toFixed(1)} V | ${inp.gridFreq.toFixed(1)} Hz`;
    const gridDisplay = gridRec
      ? ['#10b981', '#34d399', '#064e3b', '#34d399', 'NORMAL']
      : gridTrip ? ['#f59e0b', '#fbbf24', '#451a03', '#fbbf24', 'WARNING']
        : ['#f43f5e', '#fb7185', '#4c0519', '#fda4af', 'FAULT'];
    el.boxGrid.setAttribute('stroke', gridDisplay[0]);
    el.svgGridReadout.setAttribute('fill', gridDisplay[1]);
    el.svgGridPill.setAttribute('fill', gridDisplay[2]);
    el.svgGridPillText.setAttribute('fill', gridDisplay[3]);
    el.svgGridPillText.textContent = gridDisplay[4];
    el.wireGridTop.setAttribute('stroke', gridDisplay[0]);

    const sources = [
      { on: out.contactorGrid, blade: el.bladeGrid, label: el.lblGridState, wire: el.wireGridBot, color: '#10b981' },
      { on: out.contactorInverter, blade: el.bladeInv, label: el.lblInvState, wire: el.wireInvBot, color: '#22d3ee' },
      { on: out.contactorGen, blade: el.bladeGen, label: el.lblGenState, wire: el.wireGenBot, color: '#f59e0b' },
    ];
    el.svgInvReadout.textContent = `SoC: ${inp.batterySoC.toFixed(1)}%`;
    const invColor = inp.batterySoC <= 20 ? '#f43f5e' : inp.batterySoC < 40 ? '#f59e0b' : '#22d3ee';
    el.svgInvBar.setAttribute('width', Math.max(4, (inp.batterySoC / 100) * 160));
    el.svgInvBar.setAttribute('fill', invColor);
    el.svgInvReadout.setAttribute('fill', invColor);
    el.boxInv.setAttribute('stroke', out.contactorInverter ? '#22d3ee' : invColor);
    el.wireInvTop.setAttribute('stroke', invColor);

    const genStyle = inp.genFault
      ? ['#f43f5e', '#fb7185', 'GEN FAULT', '#4c0519', 'TRIPPED']
      : !inp.genAvailable ? ['#475569', '#94a3b8', 'OFFLINE', '#1e293b', 'UNAVAILABLE']
        : out.contactorGen ? ['#f59e0b', '#fbbf24', 'RUNNING', '#291d09', 'ONLINE']
          : ['#f59e0b', '#fbbf24', 'READY', '#291d09', 'NO FAULT'];
    byId('nodeGen').classList.toggle('gen-running', out.contactorGen);
    el.boxGen.setAttribute('stroke', genStyle[0]);
    el.svgGenReadout.setAttribute('fill', genStyle[1]);
    el.svgGenReadout.textContent = genStyle[2];
    el.svgGenPill.setAttribute('fill', genStyle[3]);
    el.svgGenPillText.setAttribute('fill', genStyle[1]);
    el.svgGenPillText.textContent = genStyle[4];
    el.wireGenTop.setAttribute('stroke', genStyle[0]);

    sources.forEach(({ on, blade, label, wire, color }) => {
      blade.style.transform = on ? 'rotate(0deg)' : 'rotate(-36deg)';
      blade.setAttribute('stroke', on ? color : '#475569');
      label.textContent = on ? 'CLOSED' : 'OPEN';
      label.setAttribute('fill', on ? color : '#64748b');
      wire.setAttribute('stroke', on ? color : '#263244');
      wire.classList.toggle('flow-active', on);
    });

    const isDeadTime = out.activeState === PowerState.DEAD_TIME;
    el.interlockLine.setAttribute('stroke', isDeadTime ? '#f59e0b' : '#334155');
    el.interlockLine.setAttribute('opacity', isDeadTime ? '0.95' : '0.7');
    el.interlockBox.setAttribute('stroke', isDeadTime ? '#f59e0b' : '#334155');
    el.interlockBox.setAttribute('fill', isDeadTime ? '#291d09' : '#090e17');
    el.interlockText.setAttribute('fill', isDeadTime ? '#fbbf24' : '#94a3b8');
    el.interlockText.textContent = isDeadTime ? 'DEAD-TIME: ALL CONTACTORS OPEN' : 'INTERLOCK: MAX 1 CLOSED';

    const energized = out.contactorGrid || out.contactorInverter || out.contactorGen;
    el.busbarLive.setAttribute('stroke', energized ? busColor : '#263244');
    el.busbarLive.classList.toggle('flow-active', energized);

    let leftDir = '';
    let rightDir = '';
    if (out.contactorGrid) {
      leftDir = (out.relayTier2 || out.relayTier3) ? 'bus-flow-fwd' : '';
      rightDir = out.relayTier3 ? 'bus-flow-fwd' : '';
    } else if (out.contactorInverter) {
      leftDir = out.relayTier1 ? 'bus-flow-rev' : '';
      rightDir = out.relayTier3 ? 'bus-flow-fwd' : '';
    } else if (out.contactorGen) {
      rightDir = (out.relayTier1 || out.relayTier2) ? 'bus-flow-rev' : '';
      leftDir = out.relayTier1 ? 'bus-flow-rev' : '';
    }
    el.busFlowLeft.setAttribute('class', `flow-overlay flow-overlay-bus ${leftDir}`.trim());
    el.busFlowRight.setAttribute('class', `flow-overlay flow-overlay-bus ${rightDir}`.trim());

    el.svgBusLabel.textContent = energized ? `MAIN AC BUS — ${out.activeState}`
      : isDeadTime ? 'MAIN AC BUS — DEAD TIME' : 'MAIN AC BUS — DE-ENERGIZED';
    el.svgBusLabel.setAttribute('fill', energized ? busColor : isDeadTime ? '#fbbf24' : '#fb7185');

    [out.relayTier1, out.relayTier2, out.relayTier3].forEach((on, i) => {
      const tier = tierEls[i];
      tier.top.setAttribute('stroke', energized ? busColor : '#263244');
      tier.top.classList.toggle('flow-active', energized);
      tier.blade.style.transform = on ? 'rotate(0deg)' : 'rotate(-36deg)';
      tier.blade.setAttribute('stroke', on ? busColor : '#475569');
      tier.label.textContent = on ? 'ON' : 'SHED';
      tier.label.setAttribute('fill', on ? busColor : '#fb7185');
      tier.bottom.setAttribute('stroke', on ? busColor : '#263244');
      tier.bottom.classList.toggle('flow-active', on);
      tier.box.setAttribute('stroke', on ? busColor : '#263244');
      const isStagger = !on && energized && inp.loadCurrentPct < ats.cfg.overloadPct &&
        !(out.activeState === PowerState.INVERTER_BATTERY && i === 2 && inp.batterySoC < ats.cfg.inverterShedTier3SoC);
      tier.pill.setAttribute('fill', on ? '#064e3b' : isStagger ? '#291d09' : '#4c0519');
      tier.pillText.setAttribute('fill', on ? '#34d399' : isStagger ? '#fbbf24' : '#fda4af');
      tier.pillText.textContent = on ? 'ENERGIZED' : getShedReason(i, inp, out, energized);
    });

    const timers = [
      [ats.gridHealthyTimer, ats.cfg.gridDwellSec, el.dwellTimerText, el.dwellTimerBar],
      [ats.deadTimeTimer, ats.cfg.deadTimeSec, el.deadTimerText, el.deadTimerBar],
      [ats.staggerTimer, ats.cfg.staggerStepSec, el.staggerTimerText, el.staggerTimerBar],
    ];
    timers.forEach(([value, max, text, bar]) => {
      text.textContent = `${value.toFixed(1)}s / ${max.toFixed(1)}s`;
      bar.style.width = `${Math.min(100, (value / max) * 100)}%`;
    });
    el.telTargetState.textContent = ats.targetState;
    el.telTier.textContent = `${ats.energizedTier} / 3`;
    el.telTier.className = `font-bold ${ats.energizedTier === 3 ? 'text-emerald-400' : ats.energizedTier === 0 ? 'text-rose-400' : 'text-amber-400'}`;
    el.telGridTrip.textContent = gridTrip ? 'YES' : 'NO';
    el.telGridTrip.className = `font-bold ${gridTrip ? 'text-emerald-400' : 'text-rose-400'}`;
    el.telGridRec.textContent = gridRec ? 'YES' : 'NO';
    el.telGridRec.className = `font-bold ${gridRec ? 'text-emerald-400' : 'text-amber-400'}`;

    if (out.activeState !== prevState) {
      const tone = out.activeState === PowerState.GRID ? 'grid'
        : out.activeState === PowerState.INVERTER_BATTERY ? 'inv'
          : out.activeState === PowerState.FAULT_LOCKOUT ? 'fault' : 'warn';
      appendLog(`STATE: ${prevState} → ${out.activeState} (${out.statusMsg})`, tone);
      prevState = out.activeState;
    }
    const contactorSig = `${out.contactorGrid ? 'G' : '-'}${out.contactorInverter ? 'I' : '-'}${out.contactorGen ? 'N' : '-'}`;
    if (contactorSig !== prevContactors) {
      const active = out.contactorGrid ? 'K_GRID CLOSED' : out.contactorInverter ? 'K_INV CLOSED' : out.contactorGen ? 'K_GEN CLOSED' : 'ALL CONTACTORS OPEN';
      appendLog(`CONTACTOR: ${active}`, 'info');
      prevContactors = contactorSig;
    }
    if (ats.energizedTier !== prevTier) {
      const action = ats.energizedTier > prevTier ? 'RECONNECTED' : 'SHED';
      appendLog(`LOADS ${action}: Energized Tier ${prevTier} → ${ats.energizedTier} / 3`, ats.energizedTier > prevTier ? 'grid' : 'warn');
      prevTier = ats.energizedTier;
    }
  }

  function stepAutoSoC(dt) {
    if (!el.toggleAutoSoC.checked || dt <= 0) return;
    let soc = parseFloat(el.sliderSoC.value);
    const loadPct = parseFloat(el.sliderLoad.value);
    if (ats.state === PowerState.INVERTER_BATTERY) {
      soc = Math.max(0, soc - (2.0 + (loadPct / 100) * 3.5) * dt);
    } else if (ats.state === PowerState.GRID && soc < 100) {
      soc = Math.min(100, soc + 2.5 * dt);
    }
    el.sliderSoC.value = soc.toFixed(1);
  }

  function tick(now) {
    const rawDt = Math.min(0.1, (now - lastFrameTime) / 1000);
    lastFrameTime = now;
    const dt = isPaused ? 0 : rawDt * simSpeed;
    stepAutoSoC(dt);
    const inputs = getInputs();
    const out = ats.update(inputs, dt);
    renderUI(inputs, out);
    requestAnimationFrame(tick);
  }

  el.btnPausePlay.addEventListener('click', () => {
    isPaused = !isPaused;
    byId('sldSvg').classList.toggle('sim-paused', isPaused);
    el.pauseIcon.className = `fa-solid ${isPaused ? 'fa-play' : 'fa-pause'} text-[11px]`;
    el.pauseText.textContent = isPaused ? 'Resume' : 'Pause';
    appendLog(isPaused ? 'Simulation paused' : 'Simulation resumed');
  });
  el.btnSpeed.addEventListener('click', () => {
    simSpeed = simSpeed === 1 ? 2 : 1;
    el.btnSpeed.textContent = `${simSpeed}x`;
    appendLog(`Simulation speed set to ${simSpeed}x`);
  });
  el.btnReset.addEventListener('click', () => {
    el.sliderVoltage.value = 230;
    el.sliderFreq.value = 50;
    el.sliderSoC.value = 85;
    el.sliderLoad.value = 55;
    el.toggleGenAvailable.checked = true;
    el.toggleGenFault.checked = false;
    ats.reset();
    prevState = ats.state;
    prevTier = ats.energizedTier;
    prevContactors = 'G--';
    appendLog('System reset to nominal GRID state', 'grid');
  });
  el.btnClearLog.addEventListener('click', () => { el.eventLog.innerHTML = ''; });
  document.querySelectorAll('.log-filter-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeLogFilter = btn.dataset.logFilter;
      document.querySelectorAll('.log-filter-btn').forEach((b) => {
        const active = b === btn;
        b.className = active
          ? 'log-filter-btn px-2 py-0.5 rounded-md bg-slate-700/80 text-slate-100 font-semibold cursor-pointer'
          : 'log-filter-btn px-2 py-0.5 rounded-md text-slate-400 hover:text-slate-200 cursor-pointer';
      });
      applyLogFilter();
    });
  });
  el.toggleAutoSoC.addEventListener('change', () => {
    appendLog(`Battery Auto Sim ${el.toggleAutoSoC.checked ? 'ENABLED (drains on Inverter, charges on Grid)' : 'DISABLED'}`, 'inv');
  });

  const setInput = (values, message, tone) => {
    Object.entries(values).forEach(([id, value]) => { el[id].value = value; });
    appendLog(message, tone);
  };
  el.btnFaultBrownout.addEventListener('click', () => setInput({ sliderVoltage: 175 }, 'INJECTED FAULT: Grid Brownout (175V RMS)', 'warn'));
  el.btnFaultBlackout.addEventListener('click', () => setInput({ sliderVoltage: 0, sliderFreq: 45 }, 'INJECTED FAULT: Grid Blackout (0V / <48Hz)', 'fault'));
  el.btnFaultSpike.addEventListener('click', () => setInput({ sliderVoltage: 260, sliderFreq: 53.0 }, 'INJECTED FAULT: Voltage/Freq Spike (260V / 53.0Hz)', 'fault'));
  el.btnFaultOverload.addEventListener('click', () => setInput({ sliderLoad: 105 }, 'INJECTED FAULT: Overload Spike (105% capacity)', 'warn'));
  el.btnRestoreGrid.addEventListener('click', () => setInput(
    { sliderVoltage: 230, sliderFreq: 50, sliderLoad: 55 },
    'ACTION: Grid restored to nominal (230V / 50.0Hz). Starting 5.0s dwell.', 'grid'
  ));

  appendLog('SCADA SLD Dashboard initialized — mirroring C++ HybridATSController', 'grid');
  requestAnimationFrame((now) => {
    lastFrameTime = now;
    tick(now);
  });
});
