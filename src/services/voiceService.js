/**
 * Modular Voice Service for AIRA
 * Encapsulates voice selection, text sanitization, sentence chunking,
 * and speech synthesis orchestration.
 * 
 * Provides an isolated interface so alternative TTS engines (e.g., ElevenLabs,
 * Google Cloud TTS, Azure Neural) can be integrated in the future without
 * modifying the conversation or React hook layers.
 */

import { VOICE_CONFIG, matchVoiceCommand, INTERRUPTION_PHRASES } from "./voiceConfig.js";

/**
 * Normalizes text for voice matching and comparison:
 * Lowercases, strips punctuation (including apostrophes), normalizes whitespace.
 */
export function normalizeTranscript(text) {
  if (!text || typeof text !== "string") return "";
  return text
    .trim()
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[.,/#!$%^&*;:{}=\-_`~()?"<>|[\]\\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const CONTRACTION_MAP = new Map([
  ["heres", "here is"],
  ["theres", "there is"],
  ["thats", "that is"],
  ["whats", "what is"],
  ["whos", "who is"],
  ["wheres", "where is"],
  ["its", "it is"],
  ["im", "i am"],
  ["ive", "i have"],
  ["ill", "i will"],
  ["id", "i would"],
  ["youre", "you are"],
  ["youve", "you have"],
  ["youll", "you will"],
  ["were", "we are"],
  ["weve", "we have"],
  ["well", "we will"],
  ["theyre", "they are"],
  ["theyve", "they have"],
  ["theyll", "they will"],
  ["dont", "do not"],
  ["doesnt", "does not"],
  ["didnt", "did not"],
  ["isnt", "is not"],
  ["arent", "are not"],
  ["wasnt", "was not"],
  ["werent", "were not"],
  ["cant", "cannot"],
  ["cannot", "can not"],
  ["wont", "will not"],
  ["wouldnt", "would not"],
  ["shouldnt", "should not"],
  ["couldnt", "could not"],
  ["lets", "let us"],
  ["aint", "is not"],
]);

const AIRA_ECHO_ALIASES = new Set(["ira", "era", "eyra", "ayra", "aera", "area"]);

/**
 * Expands common contractions & normalizes known ASR variants for echo comparison
 * so "here's how" matches "here is how" and "AIRA" matches "ira"/"era".
 */
function normalizeForEchoComparison(text) {
  const norm = normalizeTranscript(text);
  if (!norm) return "";
  const expanded = [];
  for (const w of norm.split(" ")) {
    if (!w) continue;
    if (AIRA_ECHO_ALIASES.has(w)) {
      expanded.push("aira");
      continue;
    }
    const mapped = CONTRACTION_MAP.get(w);
    if (mapped) {
      for (const part of mapped.split(" ")) expanded.push(part);
    } else {
      expanded.push(w);
    }
  }
  return expanded.join(" ");
}

/**
 * Bounded Levenshtein edit distance check for short ASR echo typos
 * (e.g. "hairs" <-> "heres", "recursions" <-> "recursion", "clozure" <-> "closure").
 */
function isFuzzyWordMatch(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  const maxLen = Math.max(a.length, b.length);
  if (maxLen < 4) return false;
  const maxDist = maxLen >= 8 ? 2 : 1;
  if (Math.abs(a.length - b.length) > maxDist) return false;

  // Quick prefix/suffix bailout for common short non-matching words
  if (maxDist === 1 && a[0] !== b[0] && a[a.length - 1] !== b[b.length - 1]) {
    return false;
  }

  let prev = new Array(b.length + 1);
  let curr = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;

  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    let rowMin = curr[0];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const val = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return false;
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[b.length] <= maxDist;
}

/**
 * Character trigram helper to evaluate phonetic/ASR similarity
 */
function getTrigrams(str) {
  const s = ` ${str} `;
  const trigrams = new Set();
  for (let i = 0; i <= s.length - 3; i++) {
    trigrams.add(s.slice(i, i + 3));
  }
  return trigrams;
}

function calculateTrigramMetrics(heard, target) {
  if (!heard || !target) return { jaccard: 0, containment: 0 };
  const t1 = getTrigrams(heard);
  const t2 = getTrigrams(target);
  if (t1.size === 0 || t2.size === 0) return { jaccard: 0, containment: 0 };
  let intersect = 0;
  for (const tri of t1) {
    if (t2.has(tri)) intersect++;
  }
  const union = t1.size + t2.size - intersect;
  return {
    jaccard: union > 0 ? intersect / union : 0,
    containment: intersect / t1.size,
  };
}

/**
 * Computes best sliding-window trigram similarity so a short echo snippet
 * inside a long 240-char spoken chunk is NOT penalized by the chunk length.
 */
function calculateBestWindowTrigramSim(heard, target) {
  if (!heard || !target) return { jaccard: 0, containment: 0 };
  const heardWords = heard.split(" ").filter(Boolean);
  const targetWords = target.split(" ").filter(Boolean);
  if (heardWords.length === 0 || targetWords.length === 0) {
    return { jaccard: 0, containment: 0 };
  }

  // Overall containment is unaffected by target length
  const overall = calculateTrigramMetrics(heard, target);
  if (targetWords.length <= heardWords.length + 2) {
    return overall;
  }

  let bestJaccard = overall.jaccard;
  let bestContainment = overall.containment;
  const windowSize = heardWords.length + 1;

  for (let i = 0; i <= targetWords.length - Math.min(windowSize, targetWords.length); i++) {
    const win = targetWords.slice(i, i + windowSize).join(" ");
    const m = calculateTrigramMetrics(heard, win);
    if (m.jaccard > bestJaccard) bestJaccard = m.jaccard;
    if (m.containment > bestContainment) bestContainment = m.containment;
  }

  return { jaccard: bestJaccard, containment: bestContainment };
}

/**
 * Checks if a normalized phrase appears as a continuous or near-continuous
 * subphrase inside any spoken text (active chunk, recent chunks, or full text).
 */
function matchesSpokenSubphrase(cleanedHeard, cleanFull, cleanChunks) {
  if (!cleanedHeard) return false;
  if (cleanChunks.some((chunk) => chunk.includes(cleanedHeard))) return true;
  if (cleanFull && cleanFull.includes(cleanedHeard)) return true;
  return false;
}

/**
 * Reusable Acoustic Echo Evaluator
 *
 * Safely evaluates whether a heard transcript matches text recently spoken by AIRA.
 * Uses contraction expansion, fuzzy edit-distance word matching, and sliding-window
 * trigram similarity/containment.
 *
 * @param {string} transcript
 * @param {string} lastSpokenText
 * @param {string[]|string} spokenChunks
 * @param {object} [options]
 * @param {boolean} [options.strictSingleWord=false] - When true (active TTS), also matches fuzzy single-word echo mishears
 * @param {boolean} [options.skipCommandFastPath=false] - When true, checks spoken text overlap even for command/interruption words
 * @returns {boolean}
 */
export function isEchoTranscript(transcript, lastSpokenText = "", spokenChunks = [], options = {}) {
  if (!transcript || typeof transcript !== "string") return false;

  const { strictSingleWord = false, skipCommandFastPath = false } = options;

  const cleanedHeard = normalizeTranscript(transcript);
  if (!cleanedHeard || cleanedHeard.length < VOICE_CONFIG.noiseFilter.minNonCommandLength) {
    return true; // Noise click or empty fragment
  }

  // Fast-path: Explicit standalone voice command is NEVER echo (unless verifying active-chunk self-echo)
  if (!skipCommandFastPath && matchVoiceCommand(cleanedHeard)) {
    return false;
  }

  // Fast-path: Known interruption phrase or prefix is NEVER echo (unless verifying active-chunk self-echo)
  if (!skipCommandFastPath) {
    const isInterruption = (INTERRUPTION_PHRASES || []).some(
      (phrase) => cleanedHeard === phrase || cleanedHeard.startsWith(phrase + " ") || cleanedHeard.startsWith(phrase + ",")
    );
    if (isInterruption) {
      return false;
    }
  }

  const expandedHeard = normalizeForEchoComparison(cleanedHeard);
  const rawFull = normalizeTranscript(lastSpokenText);
  const expandedFull = normalizeForEchoComparison(lastSpokenText);

  const rawChunks = (Array.isArray(spokenChunks) ? spokenChunks : [spokenChunks])
    .filter(Boolean)
    .map(normalizeTranscript)
    .filter(Boolean);
  const expandedChunks = rawChunks.map(normalizeForEchoComparison).filter(Boolean);

  if (!rawFull && rawChunks.length === 0) {
    return false;
  }

  const heardWords = expandedHeard.split(" ").filter(Boolean);
  if (heardWords.length === 0) return true;

  // Build vocabulary from raw + expanded spoken text (deduped)
  const spokenWordList = Array.from(
    new Set(
      rawFull
        .split(" ")
        .concat(expandedFull.split(" "))
        .concat(rawChunks.flatMap((c) => c.split(" ")))
        .concat(expandedChunks.flatMap((c) => c.split(" ")))
        .filter(Boolean)
    )
  );
  const allSpokenWords = new Set(spokenWordList);

  const wordMatchesSpoken = (word) => {
    if (allSpokenWords.has(word)) return true;
    if (word.length >= 4 && spokenWordList.some((sw) => isFuzzyWordMatch(word, sw))) {
      return true;
    }
    return false;
  };

  // Single-word transcript
  if (heardWords.length === 1) {
    const singleRaw = cleanedHeard;
    const singleExp = heardWords[0];
    if (
      rawChunks.some((chunk) => chunk === singleRaw) ||
      rawFull === singleRaw ||
      expandedChunks.some((chunk) => chunk === singleExp)
    ) {
      return true;
    }
    if (allSpokenWords.has(singleRaw) || allSpokenWords.has(singleExp)) {
      return true;
    }
    if (singleRaw.length >= 4 && rawFull.includes(singleRaw)) {
      return true;
    }
    // During active TTS only, suppress single-word fuzzy ASR mishears (e.g. "hairs" for "heres")
    if (strictSingleWord && (wordMatchesSpoken(singleRaw) || wordMatchesSpoken(singleExp))) {
      return true;
    }
    return false;
  }

  // Exact or contraction-expanded subphrase match (works for 2+ words)
  if (
    matchesSpokenSubphrase(cleanedHeard, rawFull, rawChunks) ||
    matchesSpokenSubphrase(expandedHeard, expandedFull, expandedChunks)
  ) {
    return true;
  }

  // Exact & fuzzy token overlap calculation
  let exactMatches = 0;
  let fuzzyMatches = 0;
  for (const word of heardWords) {
    if (allSpokenWords.has(word)) {
      exactMatches++;
      fuzzyMatches++;
    } else if (wordMatchesSpoken(word)) {
      fuzzyMatches++;
    }
  }
  const exactOverlap = exactMatches / heardWords.length;
  const fuzzyOverlap = fuzzyMatches / heardWords.length;

  // Best sliding-window trigram metrics across recent chunks & full text
  let maxJaccard = 0;
  let maxContainment = 0;
  for (const chunk of expandedChunks) {
    const m = calculateBestWindowTrigramSim(expandedHeard, chunk);
    if (m.jaccard > maxJaccard) maxJaccard = m.jaccard;
    if (m.containment > maxContainment) maxContainment = m.containment;
  }
  if (expandedFull) {
    const m = calculateBestWindowTrigramSim(expandedHeard, expandedFull);
    if (m.jaccard > maxJaccard) maxJaccard = m.jaccard;
    if (m.containment > maxContainment) maxContainment = m.containment;
  }

  // Two-word phrase:
  if (heardWords.length === 2) {
    if (fuzzyOverlap === 1.0 && (exactOverlap >= 0.5 || maxContainment >= 0.65)) {
      return true;
    }
    if (maxJaccard >= 0.58 || (exactOverlap >= 0.5 && maxContainment >= 0.72)) {
      return true;
    }
    return false;
  }

  // Three or more words (heardWords.length >= 3):
  // A. High exact token overlap (>= 65%) or very high fuzzy overlap (>= 75%)
  if (exactOverlap >= 0.65 || fuzzyOverlap >= 0.75) {
    return true;
  }

  // B. Sliding-window trigram containment / similarity (handles ASR distortion & room reverb)
  if (maxContainment >= 0.68 && fuzzyOverlap >= 0.34) {
    return true;
  }
  if (maxJaccard >= 0.50) {
    return true;
  }
  if (fuzzyOverlap >= 0.45 && maxJaccard >= 0.35) {
    return true;
  }

  return false;
}

/**
 * Checks whether an interruption phrase/command appears verbatim inside what
 * AIRA herself is actively saying (prevents AIRA from interrupting herself
 * when saying "Actually, ...", "Wait until...", "Stop and think...", etc.).
 */
function isPhraseEchoedFromAssistant(cleanedHeard, activeSpokenChunk, recentSpokenChunks, lastSpokenText) {
  if (!cleanedHeard) return false;
  const activeNorm = normalizeTranscript(activeSpokenChunk);
  const activeExp = normalizeForEchoComparison(activeSpokenChunk);
  const heardExp = normalizeForEchoComparison(cleanedHeard);
  const heardWords = cleanedHeard.split(" ").filter(Boolean);

  // If the user says a multi-word sentence starting with "actually"/"wait"/"stop"/"listen",
  // verify it isn't literally a subphrase of AIRA's active or recent speech.
  if (heardWords.length >= 2) {
    return isEchoTranscript(cleanedHeard, lastSpokenText, [activeSpokenChunk, ...(recentSpokenChunks || [])], {
      strictSingleWord: true,
      skipCommandFastPath: true,
    });
  }

  // Single-word command (e.g. "wait", "stop"):
  // Only treat as echo if AIRA's active chunk literally contains that exact word right now.
  if (heardWords.length === 1 && (activeNorm || activeExp)) {
    const activeWords = new Set(
      (activeNorm + " " + activeExp).split(" ").filter(Boolean)
    );
    if (activeWords.has(cleanedHeard) || activeWords.has(heardExp)) {
      return true;
    }
  }

  return false;
}

/**
 * Multi-layer Acoustic Echo vs User Interruption Classifier
 *
 * Prevents AIRA from interpreting her own speaker audio as user speech
 * while ensuring instant, sensitive detection when the user actually speaks or commands.
 * Optionally incorporates live AEC / adaptive-VAD snapshot from audioMonitor.
 */
export function classifyMicrophoneInput({
  heardText,
  activeSpokenChunk,
  recentSpokenChunks = [],
  lastSpokenText,
  isSpeaking,
  elapsedSinceChunkStartMs,
  acousticSnapshot = null,
}) {
  if (!isSpeaking) {
    return {
      isEcho: false,
      isInterruption: false,
      priority: "none",
      reason: "assistant_silent",
    };
  }

  const cleanedHeard = normalizeTranscript(heardText);
  if (!cleanedHeard || cleanedHeard.length < VOICE_CONFIG.noiseFilter.minNonCommandLength) {
    return {
      isEcho: true,
      isInterruption: false,
      priority: "none",
      reason: "noise_or_too_short",
    };
  }

  const chunksToCheck = [
    activeSpokenChunk,
    ...(Array.isArray(recentSpokenChunks) ? recentSpokenChunks : []),
  ].filter(Boolean);

  const hasStrongAcousticBargeIn = Boolean(
    acousticSnapshot?.active &&
      acousticSnapshot.isAboveEchoThreshold &&
      (acousticSnapshot.aboveEchoDurationMs || 0) >= (VOICE_CONFIG.vad.sustainedVoiceMs || 120)
  );

  // 1. Audio startup immunity window (measured from actual utterance.onstart)
  const startupImmunityMs = VOICE_CONFIG.delays.ttsStartupImmunityMs || 280;
  if (
    elapsedSinceChunkStartMs !== undefined &&
    elapsedSinceChunkStartMs < startupImmunityMs &&
    !hasStrongAcousticBargeIn
  ) {
    // Allow explicit standalone stop/wait only if NOT echoed from AIRA's active chunk
    const earlyCmd = matchVoiceCommand(cleanedHeard);
    if (
      earlyCmd &&
      !isPhraseEchoedFromAssistant(cleanedHeard, activeSpokenChunk, recentSpokenChunks, lastSpokenText)
    ) {
      return {
        isEcho: false,
        isInterruption: true,
        priority: "command",
        reason: `voice_command_${earlyCmd}`,
        command: earlyCmd,
      };
    }
    return {
      isEcho: true,
      isInterruption: false,
      priority: "none",
      reason: "tts_startup_immunity",
    };
  }

  // 2. High-priority standalone voice command match (e.g. "stop", "wait", "repeat that")
  // Guarded against AIRA echoing her own sentence containing that word unless energy proves barge-in.
  const matchedCmd = matchVoiceCommand(cleanedHeard);
  if (matchedCmd) {
    const cmdEchoed = isPhraseEchoedFromAssistant(
      cleanedHeard,
      activeSpokenChunk,
      recentSpokenChunks,
      lastSpokenText
    );
    if (!cmdEchoed || hasStrongAcousticBargeIn) {
      return {
        isEcho: false,
        isInterruption: true,
        priority: "command",
        reason: `voice_command_${matchedCmd}`,
        command: matchedCmd,
      };
    }
    return {
      isEcho: true,
      isInterruption: false,
      priority: "none",
      reason: "command_word_echoed_from_assistant",
    };
  }

  // 3. Interruption phrase prefix (e.g. "wait explain in Java", "actually I meant Python")
  // Guarded so AIRA saying "Actually, in JavaScript..." does NOT interrupt herself!
  const isInterruptionPhrase = (INTERRUPTION_PHRASES || []).some(
    (phrase) =>
      cleanedHeard === phrase ||
      cleanedHeard.startsWith(phrase + " ") ||
      cleanedHeard.startsWith(phrase + ",")
  );
  if (isInterruptionPhrase) {
    const phraseEchoed = isPhraseEchoedFromAssistant(
      cleanedHeard,
      activeSpokenChunk,
      recentSpokenChunks,
      lastSpokenText
    );
    if (!phraseEchoed || hasStrongAcousticBargeIn) {
      return {
        isEcho: false,
        isInterruption: true,
        priority: hasStrongAcousticBargeIn ? "high" : "keyword",
        reason: "interruption_keyword",
      };
    }
    return {
      isEcho: true,
      isInterruption: false,
      priority: "none",
      reason: "interruption_phrase_echoed_from_assistant",
    };
  }

  // 4. Multi-layer acoustic/linguistic echo detection
  const isEcho = isEchoTranscript(cleanedHeard, lastSpokenText, chunksToCheck, {
    strictSingleWord: true,
  });

  if (isEcho) {
    // Allow genuine user talking over AIRA with identical words ONLY with very strong sustained barge-in
    if (
      hasStrongAcousticBargeIn &&
      acousticSnapshot.energyRatioOverEcho >=
        (acousticSnapshot.aecEnabled ? 2.6 : 3.2) &&
      cleanedHeard.split(" ").filter(Boolean).length >= 2
    ) {
      return {
        isEcho: false,
        isInterruption: true,
        priority: "high",
        reason: "strong_acoustic_barge_in",
      };
    }
    return {
      isEcho: true,
      isInterruption: false,
      priority: "none",
      reason: "acoustic_echo_detected",
    };
  }

  // 5. Distinct non-echo speech candidate (subject to confirmation gate in evaluateInterruptionCandidate)
  return {
    isEcho: false,
    isInterruption: true,
    priority: hasStrongAcousticBargeIn ? "high" : "normal",
    reason: hasStrongAcousticBargeIn
      ? "distinct_user_speech_with_acoustic_barge_in"
      : "distinct_user_speech",
  };
}

/**
 * Pure initializer for multi-stage interruption confirmation state.
 */
export function createInterruptionCandidateState() {
  return {
    firstSeenAt: 0,
    lastSeenAt: 0,
    firstText: "",
    lastText: "",
    hitCount: 0,
  };
}

/**
 * Multi-Stage Interruption Confirmation Gate
 *
 * Prevents a single flaky interim ASR guess (e.g. Chrome briefly hearing "hairs"
 * before correcting to "here's") from prematurely cancelling AIRA's TTS, while
 * keeping genuine user interruptions fast and natural.
 *
 * Mutates and returns decision: { confirm: boolean, reason: string }
 */
export function evaluateInterruptionCandidate({
  candidateState,
  classification,
  heardText,
  isFinal = false,
  now = Date.now(),
  acousticSnapshot = null,
}) {
  if (!classification || classification.isEcho || !classification.isInterruption) {
    // Reset candidate whenever ASR stabilizes back to echo or noise
    candidateState.firstSeenAt = 0;
    candidateState.lastSeenAt = 0;
    candidateState.firstText = "";
    candidateState.lastText = "";
    candidateState.hitCount = 0;
    return { confirm: false, reason: classification?.reason || "not_interruption" };
  }

  const cfg = VOICE_CONFIG.interruption;
  const cleaned = normalizeTranscript(heardText);
  const words = cleaned.split(" ").filter(Boolean);
  const wordCount = words.length;
  const aecActive = Boolean(acousticSnapshot?.active && acousticSnapshot.aecEnabled === true);
  const monitorActive = Boolean(acousticSnapshot?.active);

  // Reset stale candidate
  if (
    candidateState.lastSeenAt > 0 &&
    now - candidateState.lastSeenAt > (cfg.candidateStaleMs || 900)
  ) {
    candidateState.firstSeenAt = 0;
    candidateState.lastSeenAt = 0;
    candidateState.firstText = "";
    candidateState.lastText = "";
    candidateState.hitCount = 0;
  }

  if (candidateState.firstSeenAt === 0) {
    candidateState.firstSeenAt = now;
    candidateState.firstText = cleaned;
    candidateState.hitCount = 1;
  } else if (cleaned !== candidateState.lastText || now - candidateState.lastSeenAt >= 80) {
    candidateState.hitCount += 1;
  }
  candidateState.lastSeenAt = now;
  candidateState.lastText = cleaned;

  const elapsedMs = now - candidateState.firstSeenAt;
  const confirmDurationMs = aecActive
    ? cfg.confirmDurationWithAecMs || 220
    : cfg.confirmDurationNoAecMs || 360;
  const minStableHits = aecActive
    ? cfg.minStableHitsWithAec || 2
    : cfg.minStableHitsNoAec || 3;

  // Tier 1: High-priority explicit standalone voice command (not echoed from AIRA)
  if (classification.priority === "command") {
    // If monitor is active and shows virtually no voice-band energy at all, require a quick confirmation
    if (monitorActive && !aecActive && !acousticSnapshot.isVoiceEnergy && !isFinal) {
      if (elapsedMs >= 160 || candidateState.hitCount >= 2) {
        return { confirm: true, reason: "command_confirmed_after_brief_check" };
      }
      return { confirm: false, reason: "command_awaiting_voice_energy" };
    }
    return { confirm: true, reason: classification.reason };
  }

  // Tier 1b: Strong sustained acoustic barge-in + distinct speech
  if (classification.priority === "high") {
    if (wordCount >= 2 || isFinal || elapsedMs >= 120) {
      return { confirm: true, reason: "confirmed_acoustic_barge_in" };
    }
    return { confirm: false, reason: "awaiting_second_word_or_duration" };
  }

  // Tier 1c: Interruption keyword prefix ("wait ...", "actually ...", "hold on ...")
  if (classification.priority === "keyword") {
    if (isFinal) {
      return { confirm: true, reason: "keyword_final_confirmed" };
    }
    if (wordCount >= 2 && (aecActive || elapsedMs >= 150 || candidateState.hitCount >= 2)) {
      return { confirm: true, reason: "keyword_phrase_confirmed" };
    }
    if (elapsedMs >= confirmDurationMs) {
      return { confirm: true, reason: "keyword_duration_confirmed" };
    }
    return { confirm: false, reason: "keyword_awaiting_confirmation" };
  }

  // Tier 2: Finalized distinct utterance
  if (isFinal) {
    // A single non-command final word without AEC/energy confirmation is often a speaker echo typo
    if (wordCount === 1 && monitorActive && !acousticSnapshot.isAboveEchoThreshold && !aecActive) {
      return { confirm: false, reason: "single_final_word_below_echo_threshold" };
    }
    if (wordCount >= 2 || aecActive || !monitorActive) {
      return { confirm: true, reason: "final_distinct_utterance_confirmed" };
    }
    return { confirm: false, reason: "final_utterance_needs_more_evidence" };
  }

  // Tier 2b: Interim distinct speech — require stability (duration + words / hits)
  // Without AEC and without an acoustic spike, require >= 2 distinct words so a single misheard
  // syllable from laptop speakers can never kill AIRA's sentence.
  if (!aecActive && !acousticSnapshot?.isAboveEchoThreshold && wordCount < (cfg.minDistinctWordsNoAec || 2)) {
    return { confirm: false, reason: "interim_single_word_unconfirmed_no_aec" };
  }

  // If acoustic monitor is active and shows energy is NOT even voice-band-like, wait longer
  if (monitorActive && !acousticSnapshot.isVoiceEnergy && !acousticSnapshot.isAboveEchoThreshold) {
    if (wordCount >= 3 && candidateState.hitCount >= minStableHits && elapsedMs >= confirmDurationMs) {
      return { confirm: true, reason: "interim_linguistic_override_confirmed" };
    }
    return { confirm: false, reason: "interim_awaiting_voice_energy" };
  }

  if (
    wordCount >= 2 &&
    (candidateState.hitCount >= minStableHits || elapsedMs >= confirmDurationMs)
  ) {
    return { confirm: true, reason: "interim_multi_word_confirmed" };
  }

  if (elapsedMs >= confirmDurationMs && candidateState.hitCount >= 2 && wordCount >= 1) {
    return { confirm: true, reason: "interim_duration_and_hits_confirmed" };
  }

  return { confirm: false, reason: "interim_awaiting_confirmation" };
}

/**
 * Robust voice selection strategy:
 * 1. Checks prioritized preferred voices
 * 2. Filters for natural English voices (en-US, en-GB, etc.)
 * 3. Excludes known low-quality / robotic voices
 * 4. Falls back gracefully
 */
export function selectBestVoice(voices) {
  if (!voices || voices.length === 0) return null;

  // Filter out excluded robotic voices
  const eligibleVoices = voices.filter(
    (v) => !VOICE_CONFIG.excludedVoices.some((ex) => v.name.includes(ex))
  );
  const pool = eligibleVoices.length > 0 ? eligibleVoices : voices;

  // 1. Preferred list matching
  for (const preferredName of VOICE_CONFIG.preferredVoices) {
    const matched = pool.find(
      (v) => v.name.toLowerCase() === preferredName.toLowerCase() || v.name.includes(preferredName)
    );
    if (matched) return matched;
  }

  // 2. High-quality / Neural indicators
  const neuralVoice = pool.find(
    (v) =>
      (v.name.includes("Natural") || v.name.includes("Online") || v.name.includes("Neural")) &&
      v.lang.startsWith("en")
  );
  if (neuralVoice) return neuralVoice;

  // 3. Any standard en-US voice
  const enUsVoice = pool.find((v) => v.lang === "en-US" || v.lang === "en_US");
  if (enUsVoice) return enUsVoice;

  // 4. Any English voice
  const enVoice = pool.find((v) => v.lang.startsWith("en"));
  if (enVoice) return enVoice;

  // 5. Fallback to first available
  return pool[0] || null;
}

/**
 * Clean text for spoken output:
 * Removes markdown symbols, code fences, emojis, urls, and brackets
 * so SpeechSynthesis speaks smoothly without reading syntax aloud.
 */
export function sanitizeTextForSpeech(text) {
  if (!text) return "";
  let clean = text;

  // Remove code blocks entirely or replace with brief spoken placeholder if large
  clean = clean.replace(/```[\s\S]*?```/g, " I've provided the code on screen. ");

  // Remove inline code
  clean = clean.replace(/`([^`]+)`/g, "$1");

  // Remove markdown headings, bold, italics, strikethrough, blockquotes
  clean = clean.replace(/^#{1,6}\s+/gm, "");
  clean = clean.replace(/(\*\*|__)(.*?)\1/g, "$2");
  clean = clean.replace(/(\*|_)(.*?)\1/g, "$2");
  clean = clean.replace(/~~(.*?)~~/g, "$1");
  clean = clean.replace(/^\s*>\s+/gm, "");

  // Remove bullet points / numbered list markers at line starts
  clean = clean.replace(/^\s*[-*+]\s+/gm, "");
  clean = clean.replace(/^\s*\d+\.\s+/gm, "");

  // Remove URLs
  clean = clean.replace(/https?:\/\/\S+/gi, "link");

  // Clean brackets and braces
  clean = clean.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1"); // markdown links
  clean = clean.replace(/[{}[\]]/g, "");

  // Normalize whitespace
  clean = clean.replace(/\s+/g, " ").trim();

  return clean;
}

/**
 * Split text into natural conversational sentence/clause chunks for TTS
 * Ensures long responses do not freeze the browser speech synthesis engine
 * and allows immediate mid-speech interruption.
 */
export function chunkSpeechText(text, maxChunkLen = VOICE_CONFIG.chunking.maxChunkLength) {
  const clean = sanitizeTextForSpeech(text);
  if (!clean) return [];

  if (clean.length <= maxChunkLen) {
    return [clean];
  }

  // Split by sentence boundaries (. ! ?)
  const sentences = clean.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [clean];
  const chunks = [];
  let currentChunk = "";

  for (const sentence of sentences) {
    const trimmed = sentence.trim();
    if (!trimmed) continue;

    if (currentChunk.length + trimmed.length <= maxChunkLen) {
      currentChunk = currentChunk ? `${currentChunk} ${trimmed}` : trimmed;
    } else {
      if (currentChunk) {
        chunks.push(currentChunk);
      }

      // If a single sentence exceeds maxChunkLen, split by commas/semicolons
      if (trimmed.length > maxChunkLen) {
        const clauses = trimmed.split(/([,;:]\s+)/);
        let clauseChunk = "";
        for (const clause of clauses) {
          if (clauseChunk.length + clause.length <= maxChunkLen) {
            clauseChunk += clause;
          } else {
            if (clauseChunk.trim()) chunks.push(clauseChunk.trim());
            clauseChunk = clause;
          }
        }
        if (clauseChunk.trim()) {
          currentChunk = clauseChunk.trim();
        } else {
          currentChunk = "";
        }
      } else {
        currentChunk = trimmed;
      }
    }
  }

  if (currentChunk.trim()) {
    chunks.push(currentChunk.trim());
  }

  return chunks.length > 0 ? chunks : [clean];
}


export function airaVoiceDebug(msg, data) {
  if (!import.meta.env.DEV) return;
  const str = data !== undefined 
    ? `[AIRA VOICE DEBUG] ${msg} ` + (typeof data === "object" ? JSON.stringify(data) : data) 
    : `[AIRA VOICE DEBUG] ${msg}`;
  if (typeof window !== "undefined" && (window.__AIRA_VOICE_DEBUG__ || localStorage?.getItem("AIRA_VOICE_DEBUG") === "true")) {
    console.log(str);
  }
  if (typeof window !== "undefined") {
    window.__AIRA_VOICE_DEBUG_LOGS__ = window.__AIRA_VOICE_DEBUG_LOGS__ || [];
    window.__AIRA_VOICE_DEBUG_LOGS__.push({ time: Date.now(), msg, data });
  }
}

/**
 * Pre-flight microphone permission check.
 *
 * IMPORTANT: Uses navigator.permissions.query instead of getUserMedia.
 *
 * getUserMedia() acquires the OS-level audio device handle. Calling track.stop()
 * immediately afterward does NOT synchronously release the device in Chrome/Edge on
 * Windows — the handle lingers in the audio subsystem. When SpeechRecognition.start()
 * fires milliseconds later it gets a silent or conflicting audio stream, causing
 * recognition.onstart to fire but recognition.onresult to never fire (the "LISTENING
 * but microphone does nothing" runtime bug).
 *
 * navigator.permissions.query({ name: "microphone" }) checks permission state without
 * touching the hardware device at all, which is the correct preflight approach.
 * SpeechRecognition's own onerror handler already handles "not-allowed" and
 * "audio-capture" errors if permission is denied or no device exists.
 */
export async function checkMicrophoneHealth() {
  airaVoiceDebug("2. checkMicrophoneHealth() called");

  if (typeof navigator === "undefined") {
    const res = { available: false, error: "navigator not available" };
    airaVoiceDebug("4. checkMicrophoneHealth() result", res);
    return res;
  }

  // Fast path: permissions API available (Chrome, Edge, Firefox)
  if (navigator.permissions?.query) {
    try {
      const result = await navigator.permissions.query({ name: "microphone" });
      airaVoiceDebug("3. microphone permission state", { state: result.state });
      if (result.state === "denied") {
        const res = { available: false, error: "NotAllowedError" };
        airaVoiceDebug("4. checkMicrophoneHealth() result", res);
        return res;
      }
      // "granted" or "prompt" — SpeechRecognition will handle the prompt itself
      const res = { available: true, error: null };
      airaVoiceDebug("4. checkMicrophoneHealth() result", res);
      return res;
    } catch (err) {
      airaVoiceDebug("3. microphone permission state query failed or unsupported", { error: err?.message });
      // permissions API not supported for "microphone" on this browser — fall through
    }
  }

  // Fallback: check if mediaDevices exists at all (no hardware acquisition)
  if (!navigator.mediaDevices?.getUserMedia) {
    const res = { available: false, error: "mediaDevices not supported" };
    airaVoiceDebug("4. checkMicrophoneHealth() result", res);
    return res;
  }

  // If we reach here, we can't determine permission state without getUserMedia,
  // so optimistically return available=true and let SpeechRecognition handle errors.
  const res = { available: true, error: null };
  airaVoiceDebug("4. checkMicrophoneHealth() result (fallback)", res);
  return res;
}
