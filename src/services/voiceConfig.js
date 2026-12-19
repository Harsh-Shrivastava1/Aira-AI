/**
 * Centralized Voice & Speech Configuration for AIRA
 * All timing, rate, pitch, silence thresholds, and voice selection preferences
 * live here to avoid scattered magic numbers.
 */

export const VOICE_CONFIG = {
  // Speaking rates
  rates: {
    default: 1.00,      // Natural, brisk, responsive conversational speed
    slow: 0.78,         // Slower for clarity or when requested
    fast: 1.08,         // Slightly faster when requested
    complex: 0.88,      // Slightly slowed down for dense technical explanations
    min: 0.65,          // Minimum allowed rate
    max: 1.35,          // Maximum allowed rate
    step: 0.12,         // Incremental step for "faster" / "slower"
  },

  // Pitch settings
  pitch: {
    default: 1.05,      // Warm, natural tone without sounding high-pitched or childlike
    min: 0.9,
    max: 1.2,
  },

  // Volume
  volume: {
    default: 1.0,
  },

  // Silence handling & speech recognition timing (in ms)
  silence: {
    interimGraceMs: 750,     // Grace period to allow natural mid-sentence pauses
    finalGraceMs: 450,       // Snappy turn finalization after user finishes sentence
    maxContinuousListenMs: 15000, // Safety boundary for continuous speech listening
  },

  // Pacing & transitions (in ms)
  delays: {
    preSpeakMs: 0,           // Immediate speech start without artificial waiting
    postSpeakListenDelayMs: 200, // Small gap after speech ends before auto-opening mic
    recoveryBackoffMs: 600,  // Wait time before retrying a recoverable speech/network failure
    networkBackoffMs: 1000,  // Backoff for network/service recognition errors
    ttsStartupImmunityMs: 280, // Startup immunity measured from actual utterance.onstart
    trailingEchoImmunityMs: 1500, // Trailing post-TTS echo suppression window
    duplicateTurnWindowMs: 1500, // Idempotency turn deduplication window
    interruptionWindowMs: 3000, // Grace window protecting an active user interruption utterance
  },

  // Acoustic Echo Cancellation & Microphone Capture constraints
  // Passed with { ideal: ... } so browsers/hardware without a capability fall back gracefully.
  aec: {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    channelCount: 1,
    latencyHint: "interactive",
    sampleIntervalMs: 30,    // Low-CPU polling interval for AnalyserNode energy frames
    fftSize: 512,            // Small FFT (~10ms @ 48kHz) for low latency & voice-band slicing
    voiceBandMinHz: 250,     // Lower bound of human speech band (filters fan hum)
    voiceBandMaxHz: 3400,    // Upper bound of human speech band (filters hiss/clicks)
  },

  // Adaptive Voice Activity Detection (VAD) & residual echo suppression thresholds
  vad: {
    minNoiseFloor: 0.004,         // Minimum ambient floor baseline (prevents division spikes)
    minVoiceRms: 0.014,           // Minimum RMS energy considered possible speech
    noiseFloorMultiplier: 2.2,    // RMS must exceed noiseFloor * multiplier when silent
    minVoiceBandRatio: 0.30,      // Fraction of FFT energy expected in 250–3400 Hz speech band
    echoThresholdMultiplierWithAec: 1.75,   // Barge-in energy ratio over echo baseline when AEC is active
    echoThresholdMultiplierNoAec: 2.35,     // Stricter ratio when hardware/browser AEC is unavailable
    minEchoBargeInRmsWithAec: 0.028,        // Minimum RMS for acoustic barge-in with AEC
    minEchoBargeInRmsNoAec: 0.055,          // Minimum RMS for acoustic barge-in without AEC
    sustainedVoiceMs: 120,        // Continuous above-echo energy required to avoid transient pops/coughs
    noiseAlpha: 0.08,             // Smoothing for ambient noise floor while silent
    echoAttackAlpha: 0.09,        // Slow attack so loud user barge-in doesn't inflate echo floor
    echoDecayAlpha: 0.25,         // Faster decay so speaker -> headphone switches adapt quickly
    echoPeakDecay: 0.94,          // Per-sample decay factor for recent echo peak tracking
  },

  // Multi-stage interruption confirmation (prevents flaky single-word ASR mishears)
  interruption: {
    confirmDurationWithAecMs: 220,  // Interim confirmation window when AEC is active
    confirmDurationNoAecMs: 360,    // Stricter confirmation window without AEC
    minStableHitsWithAec: 2,        // Consecutive non-echo interim hits to confirm
    minStableHitsNoAec: 3,          // Consecutive non-echo interim hits without AEC
    minDistinctWordsNoAec: 2,       // Minimum non-echo words when AEC is unavailable & no energy spike
    candidateStaleMs: 900,          // Reset unconfirmed candidate after inactivity
    echoBufferMaxChunks: 8,         // Recent spoken chunks retained for echo correlation
    echoBufferMaxAgeMs: 12000,      // Max age of chunks retained for echo matching
  },

  // Voice synthesis chunking for long responses
  chunking: {
    enabled: true,
    maxChunkLength: 250,     // Target character count per sentence chunk
    maxUtteranceQueue: 8,    // Maximum chunks queued simultaneously
  },

  // Minimum transcript length for non-command noise filtering
  noiseFilter: {
    minNonCommandLength: 2,  // Discard 1-character clicks/fragments unless matched to a command
    ignoredFragments: ["uh", "um", "ah", "eh", "mm"],
  },

  // Priority ordered voice preferences across operating systems (Edge neural, Chrome, macOS, iOS, Android, Windows)
  preferredVoices: [
    // High-quality neural / natural voices (Edge & Chrome)
    "Microsoft Jenny Online (Natural) - English (United States)",
    "Microsoft Aria Online (Natural) - English (United States)",
    "Microsoft Guy Online (Natural) - English (United States)",
    "Google US English",
    "Google UK English Female",
    // macOS / iOS natural voices
    "Samantha",
    "Victoria",
    "Karen",
    "Siri",
    "Moira",
    // Windows desktop voices
    "Microsoft Zira - English (United States)",
    "Microsoft David - English (United States)",
    "Microsoft Mark - English (United States)",
  ],

  // Excluded robotic / legacy voice identifiers if better alternatives exist
  excludedVoices: [
    "eSpeak",
    "Albert",
    "Bad News",
    "Bahh",
    "Bells",
    "Boing",
    "Bubbles",
    "Cellos",
    "Deranged",
    "Good News",
    "Hysterical",
    "Pipe Organ",
    "Trinoids",
    "Whisper",
    "Wobble",
    "Zarvox",
  ],
};

/**
 * Standard voice commands recognized across conversation turns
 */
export const VOICE_COMMANDS = {
  STOP: ["stop", "shut up", "quiet", "be quiet", "silence", "stop talking", "hold on", "pause", "stop please", "cancel"],
  WAIT: ["wait", "hang on", "one second", "give me a second", "just a moment", "wait a moment", "wait a sec", "wait a second", "wait a minute", "give me a moment", "hold on a second", "hold on a moment", "no wait"],
  REPEAT: ["repeat that", "say that again", "repeat", "say again", "what did you say", "come again", "pardon"],
  SLOWER: ["slow down", "speak slower", "talk slower", "too fast", "speak slowly", "talk slowly"],
  FASTER: ["speak faster", "talk faster", "speed up", "too slow", "faster"],
  SHORTER: ["shorter", "summarize that", "make it shorter", "be more concise", "keep it brief", "too long"],
  DEEPER: ["go deeper", "explain that", "tell me more", "elaborate", "give more detail"],
  STOP_INTERVIEW: ["stop the interview", "end the interview", "stop interview", "exit interview", "end interview"],
};

/**
 * Key phrases that signal immediate user interruption even when part of a longer sentence
 */
export const INTERRUPTION_PHRASES = [
  "stop",
  "wait",
  "hold on",
  "hang on",
  "actually",
  "cancel",
  "listen",
  "no wait",
  "change that",
  "shut up",
];

const POLITE_PREFIXES = /^(?:please|can you|could you|would you|aira|hey aira|ok aira|okay aira)\s+/i;
const POLITE_SUFFIXES = /\s+(?:please|aira|now|thanks|thank you)$/i;

/**
 * Context-Aware Voice Command Matcher
 * 
 * Accurately detects standalone voice commands while avoiding false positives
 * on ordinary speech (e.g. "Wait, I have a question about Java" or "I don't want to stop").
 * 
 * @param {string} transcript 
 * @returns {string|null} command type or null
 */
export function matchVoiceCommand(transcript) {
  if (!transcript) return null;

  let cleaned = transcript
    .trim()
    .toLowerCase()
    .replace(/[.,/#!$%^&*;:{}=\-_`~()?]/g, "")
    .replace(/\s+/g, " ");

  // Strip polite prefixes & suffixes (e.g. "Please stop", "Can you slow down", "Stop please")
  cleaned = cleaned.replace(POLITE_PREFIXES, "").replace(POLITE_SUFFIXES, "").trim();

  // 1. Exact match against known command patterns
  for (const [commandType, patterns] of Object.entries(VOICE_COMMANDS)) {
    for (const pattern of patterns) {
      if (cleaned === pattern) {
        return commandType;
      }
    }
  }

  // 2. Specific multi-word commands with natural minor variations
  if (/^(?:stop the interview|end the interview|exit the interview)$/.test(cleaned)) return "STOP_INTERVIEW";
  if (/^(?:say that again|repeat that again|repeat what you said)$/.test(cleaned)) return "REPEAT";
  if (/^(?:slow down a bit|speak a bit slower|talk a bit slower)$/.test(cleaned)) return "SLOWER";
  if (/^(?:speed up a bit|speak a bit faster|talk a bit faster)$/.test(cleaned)) return "FASTER";

  return null;
}
