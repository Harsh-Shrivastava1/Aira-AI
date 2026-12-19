/**
 * Low-Latency Acoustic Echo Cancellation (AEC) & Adaptive VAD Monitor
 *
 * Acquires a single, long-lived microphone stream configured with
 * echoCancellation, noiseSuppression, and autoGainControl (where supported)
 * and analyzes voice-band energy WITHOUT routing audio to speakers
 * (zero playback latency, zero feedback).
 *
 * Responsibilities:
 * - Request and verify browser/hardware AEC, NS, and AGC settings.
 * - Continuously track ambient noise floor (while AIRA is silent).
 * - Continuously track residual speaker echo baseline (while AIRA is speaking).
 * - Detect sustained human-voice-band energy above the echo baseline for fast barge-in.
 * - Adapt cleanly when the user switches between laptop speakers and headphones.
 * - Fail and degrade gracefully on unsupported browsers or concurrent-capture drivers.
 * - Clean up all MediaStream tracks, AudioContext, timers, and listeners on stop().
 */

import { VOICE_CONFIG } from "./voiceConfig.js";

/**
 * Builds MediaTrackConstraints using { ideal: ... } so browsers/hardware
 * without a specific feature fall back gracefully instead of throwing
 * OverconstrainedError.
 */
export function buildAudioConstraints(supportedConstraints = null) {
  const cfg = VOICE_CONFIG.aec;
  const supports = (name) => !supportedConstraints || supportedConstraints[name] !== false;

  const audio = {};
  if (supports("echoCancellation")) {
    audio.echoCancellation = { ideal: Boolean(cfg.echoCancellation) };
  }
  if (supports("noiseSuppression")) {
    audio.noiseSuppression = { ideal: Boolean(cfg.noiseSuppression) };
  }
  if (supports("autoGainControl")) {
    audio.autoGainControl = { ideal: Boolean(cfg.autoGainControl) };
  }
  if (supports("channelCount")) {
    audio.channelCount = { ideal: cfg.channelCount };
  }

  return {
    audio: Object.keys(audio).length > 0 ? audio : true,
    video: false,
  };
}

/**
 * Pure frame metric computation from AnalyserNode time & frequency buffers.
 */
export function computeAudioFrameMetrics(
  timeDomainSamples,
  frequencyBins = null,
  sampleRate = 48000,
  fftSize = VOICE_CONFIG.aec.fftSize
) {
  let sumSq = 0;
  let peak = 0;
  let zeroCrossings = 0;
  const len = timeDomainSamples?.length || 0;

  if (len > 0) {
    let prev = timeDomainSamples[0];
    for (let i = 0; i < len; i++) {
      const s = timeDomainSamples[i];
      sumSq += s * s;
      const abs = s < 0 ? -s : s;
      if (abs > peak) peak = abs;
      if ((s >= 0 && prev < 0) || (s < 0 && prev >= 0)) {
        zeroCrossings++;
      }
      prev = s;
    }
  }

  const rms = len > 0 ? Math.sqrt(sumSq / len) : 0;
  const zeroCrossingRate = len > 1 ? zeroCrossings / (len - 1) : 0;

  let voiceBandEnergy = 0;
  let voiceBandRatio = 0.5; // Neutral default when frequency data is unavailable

  if (frequencyBins && frequencyBins.length > 0 && sampleRate > 0 && fftSize > 0) {
    const binHz = sampleRate / fftSize;
    const minBin = Math.max(1, Math.floor(VOICE_CONFIG.aec.voiceBandMinHz / binHz));
    const maxBin = Math.min(
      frequencyBins.length - 1,
      Math.ceil(VOICE_CONFIG.aec.voiceBandMaxHz / binHz)
    );

    let totalSum = 0;
    let voiceSum = 0;
    let voiceCount = 0;

    for (let i = 0; i < frequencyBins.length; i++) {
      const v = frequencyBins[i] / 255;
      totalSum += v;
      if (i >= minBin && i <= maxBin) {
        voiceSum += v;
        voiceCount++;
      }
    }

    voiceBandEnergy = voiceCount > 0 ? voiceSum / voiceCount : 0;
    voiceBandRatio = totalSum > 0.0001 ? voiceSum / totalSum : 0;
  }

  return {
    rms,
    peak,
    zeroCrossingRate,
    voiceBandEnergy,
    voiceBandRatio,
  };
}

/**
 * Pure adaptive VAD state initializer (makes unit testing deterministic).
 */
export function createAdaptiveVadState() {
  return {
    noiseFloor: VOICE_CONFIG.vad.minNoiseFloor,
    echoBaseline: VOICE_CONFIG.vad.minNoiseFloor,
    echoPeakRecent: 0,
    aboveEchoSinceMs: 0,
    aboveEchoDurationMs: 0,
    lastSampleAt: 0,
    rms: 0,
    peak: 0,
    voiceBandEnergy: 0,
    voiceBandRatio: 0,
    isVoiceEnergy: false,
    isAboveEchoThreshold: false,
    energyRatioOverEcho: 0,
  };
}

/**
 * Pure adaptive VAD state updater.
 *
 * Separates ambient noise floor tracking (while silent) from residual speaker
 * echo tracking (while AIRA speaks). Freezes echo baseline inflation when an
 * interruption candidate is active or energy spikes far above baseline.
 */
export function updateAdaptiveVadState(state, metrics, options = {}) {
  const {
    now = Date.now(),
    isSpeaking = false,
    aecEnabled = false,
    freezeEchoBaseline = false,
    elapsedSinceTtsStartMs = Infinity,
  } = options;

  const vad = VOICE_CONFIG.vad;
  const { rms, peak, voiceBandEnergy, voiceBandRatio } = metrics;

  const isSpeechBandLike = voiceBandRatio >= vad.minVoiceBandRatio;
  const effectiveNoise = Math.max(state.noiseFloor, vad.minNoiseFloor);

  // Silent ambient noise detection
  const isVoiceEnergy =
    isSpeechBandLike &&
    rms >= Math.max(vad.minVoiceRms, effectiveNoise * vad.noiseFloorMultiplier);

  if (!isSpeaking) {
    // Track ambient room/fan noise slowly, ignoring loud speech bursts
    const shouldUpdateNoise = rms <= effectiveNoise * 2.5 || rms < state.noiseFloor;
    if (shouldUpdateNoise) {
      const alpha = rms < state.noiseFloor ? vad.echoDecayAlpha : vad.noiseAlpha;
      state.noiseFloor = Math.max(
        vad.minNoiseFloor,
        state.noiseFloor * (1 - alpha) + rms * alpha
      );
    }
    // Decay echo state smoothly when assistant goes silent
    state.echoBaseline = Math.max(
      state.noiseFloor,
      state.echoBaseline * 0.85 + state.noiseFloor * 0.15
    );
    state.echoPeakRecent *= vad.echoPeakDecay;
    state.aboveEchoSinceMs = 0;
    state.aboveEchoDurationMs = 0;
    state.isAboveEchoThreshold = false;
    state.energyRatioOverEcho = effectiveNoise > 0 ? rms / effectiveNoise : 0;
  } else {
    const effectiveEchoFloor = Math.max(state.echoBaseline, state.noiseFloor, vad.minNoiseFloor);
    const echoMultiplier = aecEnabled
      ? vad.echoThresholdMultiplierWithAec
      : vad.echoThresholdMultiplierNoAec;
    const minBargeInRms = aecEnabled
      ? vad.minEchoBargeInRmsWithAec
      : vad.minEchoBargeInRmsNoAec;

    const bargeInThreshold = Math.max(minBargeInRms, effectiveEchoFloor * echoMultiplier);
    const energyRatioOverEcho = effectiveEchoFloor > 0 ? rms / effectiveEchoFloor : 0;
    const inStartupCalibration =
      elapsedSinceTtsStartMs < (VOICE_CONFIG.delays.ttsStartupImmunityMs || 280);

    const isAbove = !inStartupCalibration && isSpeechBandLike && rms >= bargeInThreshold;

    if (isAbove) {
      if (!state.aboveEchoSinceMs) {
        state.aboveEchoSinceMs = now;
      }
      state.aboveEchoDurationMs = now - state.aboveEchoSinceMs;
    } else {
      state.aboveEchoSinceMs = 0;
      state.aboveEchoDurationMs = 0;
    }

    // Update adaptive echo baseline:
    // - During startup calibration, learn the speaker's actual echo level quickly.
    // - During normal playback, track slowly ONLY when not spiking as a likely barge-in.
    // - When energy drops (e.g. user plugged in headphones), decay quickly.
    if (!freezeEchoBaseline) {
      if (rms < state.echoBaseline) {
        state.echoBaseline = Math.max(
          state.noiseFloor,
          state.echoBaseline * (1 - vad.echoDecayAlpha) + rms * vad.echoDecayAlpha
        );
      } else if (inStartupCalibration || !isAbove) {
        const attackAlpha = inStartupCalibration ? 0.35 : vad.echoAttackAlpha;
        // Cap single-frame jumps during non-calibration to avoid absorbing user barge-in
        const cappedRms = inStartupCalibration
          ? rms
          : Math.min(rms, effectiveEchoFloor * 1.45);
        state.echoBaseline = Math.max(
          state.noiseFloor,
          state.echoBaseline * (1 - attackAlpha) + cappedRms * attackAlpha
        );
      }
    }

    state.echoPeakRecent = Math.max(state.echoPeakRecent * vad.echoPeakDecay, rms);
    state.isAboveEchoThreshold = isAbove;
    state.energyRatioOverEcho = energyRatioOverEcho;
  }

  state.rms = rms;
  state.peak = peak;
  state.voiceBandEnergy = voiceBandEnergy;
  state.voiceBandRatio = voiceBandRatio;
  state.isVoiceEnergy = isVoiceEnergy;
  state.lastSampleAt = now;

  return state;
}

/**
 * Creates a lifecycle-managed AEC + Adaptive VAD monitor bound to the browser's
 * Web Audio & MediaDevices APIs. Safe to call in environments without AudioContext
 * or getUserMedia — degrades cleanly to an inactive monitor.
 */
export function createAudioMonitor({ onDeviceChange, debug } = {}) {
  let stream = null;
  let audioContext = null;
  let sourceNode = null;
  let analyserNode = null;
  let sampleTimer = null;
  let timeBuffer = null;
  let freqBuffer = null;

  let isActive = false;
  let isStarting = false;
  let isDisposed = false;
  let conflictDisabled = false;

  let aecEnabled = null;
  let nsEnabled = null;
  let agcEnabled = null;

  let isSpeaking = false;
  let ttsStartAtMs = 0;
  let freezeEchoBaseline = false;

  const vadState = createAdaptiveVadState();

  const log = (msg, data) => {
    if (typeof debug === "function") debug(msg, data);
  };

  const resetEchoBaseline = () => {
    vadState.echoBaseline = vadState.noiseFloor;
    vadState.echoPeakRecent = 0;
    vadState.aboveEchoSinceMs = 0;
    vadState.aboveEchoDurationMs = 0;
    vadState.isAboveEchoThreshold = false;
  };

  const releaseResources = () => {
    if (sampleTimer) {
      clearInterval(sampleTimer);
      sampleTimer = null;
    }

    if (sourceNode) {
      try {
        sourceNode.disconnect();
      } catch {
        // Node may already be disconnected during teardown
      }
      sourceNode = null;
    }

    if (analyserNode) {
      try {
        analyserNode.disconnect();
      } catch {
        // Node may already be disconnected during teardown
      }
      analyserNode = null;
    }

    if (stream) {
      for (const track of stream.getTracks()) {
        try {
          track.onended = null;
          track.stop();
        } catch {
          // Track may already be ended/released
        }
      }
      stream = null;
    }

    if (audioContext) {
      try {
        if (audioContext.state !== "closed") {
          audioContext.close().catch(() => {});
        }
      } catch {
        // AudioContext may already be closed
      }
      audioContext = null;
    }

    timeBuffer = null;
    freqBuffer = null;
    isActive = false;
    aecEnabled = null;
    nsEnabled = null;
    agcEnabled = null;
  };

  const handleTrackEnded = () => {
    log("AEC monitor audio track ended (device switch or disconnect)");
    if (isDisposed || !isActive) return;
    releaseResources();
    resetEchoBaseline();
    if (typeof onDeviceChange === "function") {
      onDeviceChange({ reason: "track_ended" });
    }
  };

  const handleMediaDeviceChange = () => {
    log("mediaDevices devicechange event (speaker/headphone switch)");
    resetEchoBaseline();

    if (stream) {
      const audioTrack = stream.getAudioTracks()[0];
      if (!audioTrack || audioTrack.readyState === "ended") {
        handleTrackEnded();
        return;
      }
      // Refresh applied AEC/NS/AGC status after device route change
      if (typeof audioTrack.getSettings === "function") {
        try {
          const settings = audioTrack.getSettings();
          aecEnabled = typeof settings.echoCancellation === "boolean" ? settings.echoCancellation : aecEnabled;
          nsEnabled = typeof settings.noiseSuppression === "boolean" ? settings.noiseSuppression : nsEnabled;
          agcEnabled = typeof settings.autoGainControl === "boolean" ? settings.autoGainControl : agcEnabled;
          log("Refreshed audio track settings after devicechange", { aecEnabled, nsEnabled, agcEnabled });
        } catch {
          // Ignore transient settings read failure during device handoff
        }
      }
    }

    if (typeof onDeviceChange === "function") {
      onDeviceChange({ reason: "devicechange" });
    }
  };

  let deviceListenerAttached = false;
  const attachDeviceListener = () => {
    if (
      deviceListenerAttached ||
      typeof navigator === "undefined" ||
      !navigator.mediaDevices?.addEventListener
    ) {
      return;
    }
    navigator.mediaDevices.addEventListener("devicechange", handleMediaDeviceChange);
    deviceListenerAttached = true;
  };

  const detachDeviceListener = () => {
    if (
      !deviceListenerAttached ||
      typeof navigator === "undefined" ||
      !navigator.mediaDevices?.removeEventListener
    ) {
      return;
    }
    navigator.mediaDevices.removeEventListener("devicechange", handleMediaDeviceChange);
    deviceListenerAttached = false;
  };

  const sampleFrame = () => {
    if (!isActive || !analyserNode || !timeBuffer) return;

    // Resume suspended AudioContext safely (e.g. after tab switch)
    if (audioContext && audioContext.state === "suspended") {
      audioContext.resume().catch(() => {});
      return;
    }

    if (typeof analyserNode.getFloatTimeDomainData === "function") {
      analyserNode.getFloatTimeDomainData(timeBuffer);
    } else if (typeof analyserNode.getByteTimeDomainData === "function") {
      const byteBuf = new Uint8Array(timeBuffer.length);
      analyserNode.getByteTimeDomainData(byteBuf);
      for (let i = 0; i < byteBuf.length; i++) {
        timeBuffer[i] = (byteBuf[i] - 128) / 128;
      }
    }

    if (freqBuffer && typeof analyserNode.getByteFrequencyData === "function") {
      analyserNode.getByteFrequencyData(freqBuffer);
    }

    const metrics = computeAudioFrameMetrics(
      timeBuffer,
      freqBuffer,
      audioContext?.sampleRate || 48000,
      analyserNode.fftSize || VOICE_CONFIG.aec.fftSize
    );

    const now = Date.now();
    const elapsedSinceTtsStartMs = isSpeaking && ttsStartAtMs > 0 ? now - ttsStartAtMs : Infinity;

    updateAdaptiveVadState(vadState, metrics, {
      now,
      isSpeaking,
      aecEnabled: aecEnabled === true,
      freezeEchoBaseline,
      elapsedSinceTtsStartMs,
    });
  };

  const start = async () => {
    if (isDisposed || isActive || isStarting || conflictDisabled) return false;
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      log("AEC monitor unavailable: getUserMedia not supported");
      return false;
    }

    isStarting = true;
    try {
      const supported =
        typeof navigator.mediaDevices.getSupportedConstraints === "function"
          ? navigator.mediaDevices.getSupportedConstraints()
          : null;
      const constraints = buildAudioConstraints(supported);
      log("Requesting AEC microphone stream", constraints);

      const acquiredStream = await navigator.mediaDevices.getUserMedia(constraints);

      if (isDisposed) {
        for (const t of acquiredStream.getTracks()) {
          try {
            t.stop();
          } catch {
            // Track already stopped
          }
        }
        return false;
      }

      stream = acquiredStream;
      const audioTrack = stream.getAudioTracks()[0];
      if (audioTrack) {
        audioTrack.onended = handleTrackEnded;
        if (typeof audioTrack.getSettings === "function") {
          const settings = audioTrack.getSettings();
          aecEnabled = typeof settings.echoCancellation === "boolean" ? settings.echoCancellation : null;
          nsEnabled = typeof settings.noiseSuppression === "boolean" ? settings.noiseSuppression : null;
          agcEnabled = typeof settings.autoGainControl === "boolean" ? settings.autoGainControl : null;
          log("AEC track settings applied", {
            aecEnabled,
            nsEnabled,
            agcEnabled,
            sampleRate: settings.sampleRate,
            channelCount: settings.channelCount,
          });
        }
      }

      const AudioCtx =
        typeof window !== "undefined"
          ? window.AudioContext || window.webkitAudioContext
          : null;

      if (AudioCtx) {
        try {
          audioContext = new AudioCtx({ latencyHint: VOICE_CONFIG.aec.latencyHint || "interactive" });
        } catch {
          audioContext = new AudioCtx();
        }
        sourceNode = audioContext.createMediaStreamSource(stream);
        analyserNode = audioContext.createAnalyser();
        analyserNode.fftSize = VOICE_CONFIG.aec.fftSize || 512;
        analyserNode.smoothingTimeConstant = 0.25;

        // Intentionally NOT connected to audioContext.destination (no playback latency, no feedback)
        sourceNode.connect(analyserNode);

        timeBuffer = new Float32Array(analyserNode.fftSize);
        freqBuffer = new Uint8Array(analyserNode.frequencyBinCount);

        sampleTimer = setInterval(sampleFrame, VOICE_CONFIG.aec.sampleIntervalMs || 30);
      }

      isActive = true;
      attachDeviceListener();
      return true;
    } catch (err) {
      log("AEC monitor failed to start (falling back gracefully)", {
        name: err?.name,
        message: err?.message,
      });
      releaseResources();
      return false;
    } finally {
      isStarting = false;
    }
  };

  const stop = () => {
    detachDeviceListener();
    releaseResources();
    isSpeaking = false;
    freezeEchoBaseline = false;
    ttsStartAtMs = 0;
  };

  const disableForConflict = () => {
    conflictDisabled = true;
    log("AEC monitor disabled due to concurrent capture conflict; falling back to software echo suppression");
    stop();
  };

  const dispose = () => {
    isDisposed = true;
    stop();
  };

  const setSpeakingState = (speaking, startAtMs = Date.now()) => {
    if (speaking && !isSpeaking) {
      ttsStartAtMs = startAtMs;
      vadState.aboveEchoSinceMs = 0;
      vadState.aboveEchoDurationMs = 0;
      vadState.isAboveEchoThreshold = false;
    } else if (!speaking && isSpeaking) {
      ttsStartAtMs = 0;
      freezeEchoBaseline = false;
    }
    isSpeaking = Boolean(speaking);
  };

  const markChunkStart = (atMs = Date.now()) => {
    if (isSpeaking && !ttsStartAtMs) {
      ttsStartAtMs = atMs;
    }
  };

  const setFreezeEchoBaseline = (freeze) => {
    freezeEchoBaseline = Boolean(freeze);
  };

  const getSnapshot = () => ({
    active: isActive,
    aecEnabled,
    nsEnabled,
    agcEnabled,
    conflictDisabled,
    rms: vadState.rms,
    peak: vadState.peak,
    voiceBandEnergy: vadState.voiceBandEnergy,
    voiceBandRatio: vadState.voiceBandRatio,
    noiseFloor: vadState.noiseFloor,
    echoBaseline: vadState.echoBaseline,
    echoPeakRecent: vadState.echoPeakRecent,
    isVoiceEnergy: vadState.isVoiceEnergy,
    isAboveEchoThreshold: vadState.isAboveEchoThreshold,
    aboveEchoDurationMs: vadState.aboveEchoDurationMs,
    energyRatioOverEcho: vadState.energyRatioOverEcho,
    lastSampleAt: vadState.lastSampleAt,
  });

  return {
    start,
    stop,
    dispose,
    disableForConflict,
    setSpeakingState,
    markChunkStart,
    setFreezeEchoBaseline,
    resetEchoBaseline,
    getSnapshot,
    isActive: () => isActive,
  };
}
