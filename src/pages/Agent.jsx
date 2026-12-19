import React, { useEffect, useState, useRef, useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { motion, AnimatePresence } from "framer-motion";
import { LogOut, Cpu, BarChart2, MessageCircle, FileText, X, Trash2, Clipboard, Mail, Globe } from "lucide-react";
import VoiceOrb from "../components/VoiceOrb";
import TransientChatBox from "../components/TransientChatBox";
import EmailDraftPanel from "../components/EmailDraftPanel";
import MinimalEvaluationOverlay from "../components/MinimalEvaluationOverlay";
import FileUpload from "../components/FileUpload";
import { useVoice } from "../hooks/useVoice";
import { getActiveChatId, createNewThread, saveMessage, fetchThreadMessages, fetchMemory, saveMemory, saveThreadSummary, fetchThreadSummary, saveSessionEvaluation, fetchAllThreads, softDeleteThread } from "../hooks/useFirestore";
import { auth } from "../config/firebase";
import { API_BASE } from "../config/api";
import { classifyError, sanitizeLogDetails, ERROR_MESSAGES } from "../services/errorRecoveryService";
import { useToast } from "../components/Toast";
import { airaVoiceDebug, selectBestVoice } from "../services/voiceService";
const voiceTrace = (event, data) => { if (import.meta.env.DEV) console.log("[VoiceTrace]", event, data); };
const API = `${API_BASE}/api`;

/**
 * Formats a Firestore or JS timestamp into local date and time: e.g. "20 Aug 2026 · 12:42 PM"
 */
function formatChatTimestamp(timestamp) {
  if (!timestamp) return "Recent";
  try {
    let dateObj = null;
    if (typeof timestamp.toDate === "function") {
      dateObj = timestamp.toDate();
    } else if (timestamp.seconds) {
      dateObj = new Date(timestamp.seconds * 1000);
    } else if (timestamp instanceof Date) {
      dateObj = timestamp;
    } else if (typeof timestamp === "number" || typeof timestamp === "string") {
      dateObj = new Date(timestamp);
    }

    if (!dateObj || isNaN(dateObj.getTime())) {
      return "Recent";
    }

    const datePart = dateObj.toLocaleDateString("en-IN", {
      day: "numeric",
      month: "short",
      year: "numeric"
    });
    const timePart = dateObj.toLocaleTimeString("en-IN", {
      hour: "numeric",
      minute: "2-digit",
      hour12: true
    });
    return `${datePart} · ${timePart}`;
  } catch {
    return "Recent";
  }
}

async function fetchWithRetry(url, options, maxRetries = 2) {
  let lastError = null;
  let lastResp = null;

  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    try {
      const resp = await fetch(url, options);
      if (resp.ok) return resp;

      lastResp = resp;
      const status = resp.status;
      // Do not retry 4xx errors (client faults, auth, rate limit)
      if (status >= 400 && status < 500) {
        return resp;
      }

      // Retry 5xx server errors
      if (attempt <= maxRetries) {
        await new Promise((r) => setTimeout(r, 600 * attempt));
        continue;
      }
      return resp;
    } catch (err) {
      if (err.name === "AbortError") throw err;
      lastError = err;
      if (attempt <= maxRetries) {
        await new Promise((r) => setTimeout(r, 600 * attempt));
        continue;
      }
    }
  }
  if (lastResp) return lastResp;
  throw lastError || new Error("Network request failed");
}

const SCORE_REQUEST_PATTERNS = [
  /show\s+(my\s+)?score/i,
  /how\s+did\s+i\s+(do|perform)/i,
  /give\s+(me\s+)?(feedback|my\s+score)/i,
  /what\s+(was|were)\s+my\s+score/i,
  /my\s+(results?|performance|evaluation)/i,
];
function isScoreRequest(text) {
  return SCORE_REQUEST_PATTERNS.some((re) => re.test(text));
}

/* Greeting pool — short, natural, voice-ready.
   Rules: no developer references, no scripted openers, no repeated name usage. */
const GREETINGS = [
  "Hey, I'm AIRA. Ready whenever you are.",
  "Hey, welcome back. What are we working on?",
  "Good to see you. What are we working on today?",
  "Hey. I'm ready when you are.",
  "Hi! What are we tackling today?",
];
function pickGreeting() {
  return GREETINGS[Math.floor(Math.random() * GREETINGS.length)];
}

/* ── Memory extraction heuristic ──
   Quick check before making the async extract-memory API call.
   Triggers when the user message likely contains stable personal/project information worth remembering. */
const MEMORY_TRIGGERS = [
  /\bremember\b/i,
  /\bkeep in mind\b/i,
  /\bdon't forget\b/i,
  /\bmy name is\b/i,
  /\bcall me\b/i,
  /\bi(?:'m| am) working on\b/i,
  /\bi(?:'m| am) (?:building|developing|creating|making)\b/i,
  /\bi (?:built|developed|created|made)\b/i,
  /\b(?:i(?:'m| am) using|we use|i use)\b/i,
  /\bmy project\b/i,
  /\bmy app\b/i,
  /\bmy portal\b/i,
  /\bmy (?:stack|tech|database|backend|frontend|framework)\b/i,
  /\b(?:backend|database|frontend) (?:is|uses|runs on)\b/i,
  /\b(?:switched|migrated|changed) (?:to|our|my)\b/i,
  /\bfrom now on\b/i,
  /\bi prefer\b/i,
  /\bi(?:'m| am) a\b/i,
  /\bi(?:'m| am) learning\b/i,
  /\bi(?:'m| am) studying\b/i,
  /\bmy goal\b/i,
  /\bi work (?:at|for|in)\b/i,
  /\bmy team\b/i,
  /\bmy company\b/i,
  /\bi always\b/i,
  /\bi usually\b/i,
  /\bpreparing for\b/i,
  /\bmy internship\b/i,
  /\binternship portal\b/i,
];
function mightContainMemory(text) {
  return MEMORY_TRIGGERS.some((re) => re.test(text));
}

const HEADER_H = 70;

export default function Agent({ user }) {
  const navigate = useNavigate();
  const [messages, setMessages] = useState([]);
  const [evaluation, setEvaluation] = useState(null);
  const [showEvalPanel, setShowEvalPanel] = useState(false);
  const [showUserMenu, setShowUserMenu] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [showPasteModal, setShowPasteModal] = useState(false);
  const [pasteMode, setPasteMode] = useState("text");
  const [pastedText, setPastedText] = useState("");
  const [history, setHistory] = useState([]);
  const [isMobile, setIsMobile] = useState(window.innerWidth <= 768);
  const [gmailStatus, setGmailStatus] = useState({ connected: false });
  const [webSearchEnabled, setWebSearchEnabled] = useState(false);
  const webSearchEnabledRef = useRef(false);
  useEffect(() => {
    webSearchEnabledRef.current = webSearchEnabled;
  }, [webSearchEnabled]);

  // Desktop Email Draft State
  const [activeDraft, setActiveDraft] = useState(null);
  const activeDraftRef = useRef(null);
  useEffect(() => {
    activeDraftRef.current = activeDraft;
  }, [activeDraft]);
  const userEditedFieldsRef = useRef({ to: false, subject: false, body: false });
  const [isSendingEmail, setIsSendingEmail] = useState(false);
  const profileRef = useRef(null);
  const { showToast } = useToast();

  const addMessage = useCallback((role, text, emailDraft = null, type = "text", sources = null) => {
    setMessages((prev) => [...prev, { id: Date.now() + Math.random(), role, text, emailDraft, type, sources }]);
  }, []);

  useEffect(() => {
    if (sessionStorage.getItem("aira_just_logged_in")) {
      sessionStorage.removeItem("aira_just_logged_in");
      showToast({
        title: "Welcome back",
        message: "You're signed in to AIRA.",
        type: "success",
      });
    }
  }, [showToast]);

  const checkGmailStatus = useCallback(async () => {
    if (!user) return null;
    try {
      const idToken = await user.getIdToken?.().catch(() => null);
      const headers = idToken ? { Authorization: `Bearer ${idToken}` } : {};
      const resp = await fetch(`${API_BASE}/api/gmail/status`, { headers });
      if (resp.ok) {
        const data = await resp.json();
        setGmailStatus(data);
        return data;
      }
    } catch (err) {
      console.warn("[Gmail] Status check error:", err.message);
    }
    return null;
  }, [user]);

  useEffect(() => {
    checkGmailStatus();
  }, [checkGmailStatus]);

  useEffect(() => {
    const handleResize = () => setIsMobile(window.innerWidth <= 768);
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);

  useEffect(() => {
    const handleClickOutside = (e) => {
      if (profileRef.current && !profileRef.current.contains(e.target)) {
        setShowUserMenu(false);
      }
    };
    const handleKeyDown = (e) => {
      if (e.key === "Escape") {
        setShowUserMenu(false);
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, []);
  const [currentScenario, setCurrentScenario] = useState(null);
  const [memoryText, setMemoryText] = useState(null);
  const memoryTextRef = useRef(null);
  const threadSummaryRef = useRef(null);
  const [chatId, setChatId] = useState(null);
  const [fileContext, setFileContext] = useState(null);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const [hasStarted, setHasStarted] = useState(false); // New: Tracks if sequence has run
  const [showActivation, setShowActivation] = useState(true); // New: Activation overlay state

  const messageHistoryRef = useRef([]);
  const greetedRef = useRef(false);
  const pendingGreetingRef = useRef(null); // New: Stores greeting until interaction
  const hasShownScoreRef = useRef(false);
  const abortControllerRef = useRef(null);
  const activeRequestIdRef = useRef(0);
  const lastSubmittedTurnRef = useRef({ text: "", timestamp: 0 });
  const handleUserSpeakRef = useRef(null);
  const handleUserInterruptRef = useRef(null);
  const userName = user?.displayName?.split(" ")[0] || "there";

  const voice = useVoice(
    (transcript) => handleUserSpeakRef.current?.(transcript),
    () => handleUserInterruptRef.current?.()
  );
  const voiceStateRef = useRef(voice.state);
  useEffect(() => {
    voiceStateRef.current = voice.state;
  }, [voice.state]);

  const loadHistory = useCallback(async () => {
    if (user?.uid) {
      const all = await fetchAllThreads(user.uid);
      setHistory(all);
    }
  }, [user?.uid]);

  const openThread = async (id) => {
    setChatId(id);
    setShowHistory(false);
    setActiveDraft(null);
    userEditedFieldsRef.current = { to: false, subject: false, body: false };
    if (user?.uid) {
      fetchThreadSummary(user.uid, id).then((sum) => {
        threadSummaryRef.current = sum;
      });
    }
    const threadHistory = await fetchThreadMessages(user.uid, id, 30);
    messageHistoryRef.current = threadHistory;
    const uiMessages = threadHistory.map((msg, idx) => ({
      id: Date.now() + idx,
      role: msg.role === "assistant" ? "aira" : msg.role,
      text: msg.content,
      type: msg.type || "text",
      emailDraft: msg.emailDraft || null
    }));
    setMessages(uiMessages);
  };

  const deleteChatFromHistory = async (e, id) => {
    e.stopPropagation();
    if (!user?.uid || !id) return;

    const previousHistory = [...history];
    setHistory((prev) => prev.filter((t) => t.id !== id));

    if (chatId === id) {
      setMessages([]);
      setChatId(null);
      messageHistoryRef.current = [];
    }

    try {
      const ok = await softDeleteThread(user.uid, id);
      if (!ok) {
        setHistory(previousHistory);
        console.error("Failed to soft-delete conversation from database");
        showToast({
          title: "Couldn't Clear History",
          message: "Your chat history could not be cleared. Please try again.",
          type: "error",
        });
      } else {
        showToast({
          title: "Chat History Cleared",
          message: "Your chat history has been cleared.",
          type: "success",
        });
      }
    } catch (err) {
      setHistory(previousHistory);
      console.error("Error soft-deleting conversation:", err);
      showToast({
        title: "Couldn't Clear History",
        message: "Your chat history could not be cleared. Please try again.",
        type: "error",
      });
    }
  };

  const handleClearHistory = useCallback(async () => {
    if (!user?.uid) return;
    const currentThreads = await fetchAllThreads(user.uid);
    if (!currentThreads || currentThreads.length === 0) {
      showToast({
        title: "Nothing to Clear",
        message: "There are no conversations to clear.",
        type: "info",
      });
      return;
    }

    try {
      let anyFailed = false;
      for (const thread of currentThreads) {
        const ok = await softDeleteThread(user.uid, thread.id);
        if (!ok) anyFailed = true;
      }

      if (anyFailed) {
        showToast({
          title: "Couldn't Clear History",
          message: "Your chat history could not be cleared. Please try again.",
          type: "error",
        });
        await loadHistory();
      } else {
        setHistory([]);
        setMessages([]);
        setChatId(null);
        messageHistoryRef.current = [];
        showToast({
          title: "Chat History Cleared",
          message: "Your chat history has been cleared.",
          type: "success",
        });
      }
    } catch (err) {
      console.error("Error clearing chat history:", err);
      showToast({
        title: "Couldn't Clear History",
        message: "Your chat history could not be cleared. Please try again.",
        type: "error",
      });
    }
  }, [user?.uid, loadHistory, showToast]);

  const handleStartNewConversation = useCallback(async () => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    activeRequestIdRef.current += 1;
    voice.cancelActiveSpeech();

    if (user?.uid) {
      try {
        const newId = await createNewThread(user.uid);
        if (newId) {
          setChatId(newId);
          setMessages([]);
          messageHistoryRef.current = [];
          const reply = "New conversation started. What's on your mind?";
          addMessage("aira", reply);
          voice.speak(reply);
          showToast({
            title: "New Conversation",
            message: "Your new conversation has started.",
            type: "success",
          });
        } else {
          showToast({
            title: "Couldn't Start Conversation",
            message: "Your new conversation could not be started. Please try again.",
            type: "error",
          });
        }
      } catch (err) {
        console.error("Failed to start new conversation:", err);
        showToast({
          title: "Couldn't Start Conversation",
          message: "Your new conversation could not be started. Please try again.",
          type: "error",
        });
      }
    }
  }, [user?.uid, addMessage, voice, showToast]);

  const handleSignOut = useCallback(() => {
    setShowUserMenu(false);
    sessionStorage.setItem("aira_just_signed_out", "true");
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    activeRequestIdRef.current += 1;
    voice.cancelActiveSpeech();
    voice.stopListening();
    auth.signOut();
  }, [voice]);

  useEffect(() => {
    if (user?.uid) {
      fetchMemory(user.uid).then((m) => {
        setMemoryText(m);
        memoryTextRef.current = m;
      });

      getActiveChatId(user.uid).then(async (id) => {
        setChatId(id);
        fetchThreadSummary(user.uid, id).then((sum) => {
          threadSummaryRef.current = sum;
        });
        const history = await fetchThreadMessages(user.uid, id, 15);
        if (history.length > 0) {
          messageHistoryRef.current = history;
          const uiMessages = history.map((msg, idx) => ({
            id: Date.now() + idx,
            role: msg.role === "assistant" ? "aira" : msg.role,
            text: msg.content,
            type: msg.type || "text",
            emailDraft: msg.emailDraft || null
          }));
          setMessages(uiMessages);
        }
      });
    }
  }, [user?.uid]);



  const hasHandledOAuthRef = useRef(false);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const gmailParam = params.get("gmail");
    if (!gmailParam) return;
    if (hasHandledOAuthRef.current) return;
    hasHandledOAuthRef.current = true;

    window.history.replaceState({}, document.title, window.location.pathname);

    if (gmailParam === "connected") {
      checkGmailStatus().then((status) => {
        if (status?.connected) {
          const msg = "Gmail connected successfully! You can now ask me to check, summarize, draft, or send your emails.";
          addMessage("aira", msg);
          voice.speak(msg);
          showToast({
            title: "Gmail Connected",
            message: "Your Gmail account is connected. You can now ask AIRA to read emails, find messages, draft emails, and send emails when you explicitly ask.",
            type: "success",
          });
        } else {
          showToast({
            title: "Couldn't Connect Gmail",
            message: "Gmail wasn't connected. Please try again.",
            type: "error",
          });
        }
      }).catch(() => {
        showToast({
          title: "Couldn't Connect Gmail",
          message: "Gmail wasn't connected. Please try again.",
          type: "error",
        });
      });
    } else if (gmailParam === "denied") {
      showToast({
        title: "Gmail Connection Cancelled",
        message: "No changes were made to your Gmail connection.",
        type: "info",
      });
    } else if (gmailParam === "error") {
      showToast({
        title: "Couldn't Connect Gmail",
        message: "Gmail wasn't connected. Please try again.",
        type: "error",
      });
    }
  }, [checkGmailStatus, addMessage, voice, showToast]);

  const handleConnectGmail = useCallback(async () => {
    try {
      if (!user) {
        showToast({
          title: "Couldn't Connect Gmail",
          message: "Please sign in to AIRA to connect your Gmail account.",
          type: "error",
        });
        return;
      }

      if (gmailStatus?.connected) {
        showToast({
          title: "Gmail Already Connected",
          message: "Your Gmail account is already connected. You can ask AIRA to read or manage your email.",
          type: "info",
        });
        return;
      }

      const idToken = await user.getIdToken?.().catch(() => null);
      if (!idToken) {
        showToast({
          title: "Couldn't Connect Gmail",
          message: "Authentication required. Please sign in to AIRA to connect your Gmail account.",
          type: "error",
        });
        return;
      }

      const resp = await fetch(`${API_BASE}/api/gmail/auth`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${idToken}`,
          Accept: "application/json",
        },
      });

      if (resp.ok) {
        const data = await resp.json();
        if (data.authUrl) {
          window.location.href = data.authUrl;
          return;
        }
      }

      const errData = await resp.json().catch(() => null);
      console.warn("[Gmail Connect Error]: Failed to get auth URL:", errData?.error || resp.statusText);
      showToast({
        title: "Couldn't Connect Gmail",
        message: "Gmail wasn't connected. Please try again.",
        type: "error",
      });
    } catch (err) {
      console.warn("[Gmail Connect Error]:", err.message || err);
      showToast({
        title: "Couldn't Connect Gmail",
        message: "Gmail wasn't connected. Please try again.",
        type: "error",
      });
    }
  }, [user, gmailStatus, showToast]);

  const handleDisconnectGmail = useCallback(async () => {
    try {
      const idToken = await user?.getIdToken?.().catch(() => null);
      const headers = idToken ? { Authorization: `Bearer ${idToken}` } : {};
      const resp = await fetch(`${API_BASE}/api/gmail/disconnect`, {
        method: "POST",
        headers,
      });
      if (resp.ok) {
        setGmailStatus({ connected: false });
        addMessage("aira", "Your Gmail account has been disconnected.");
        showToast({
          title: "Gmail Disconnected",
          message: "Your Gmail account has been disconnected from AIRA.",
          type: "success",
        });
      } else {
        showToast({
          title: "Couldn't Disconnect Gmail",
          message: "Your Gmail connection could not be removed. Please try again.",
          type: "error",
        });
      }
    } catch (err) {
      console.warn("[Gmail Disconnect Error]:", err);
      showToast({
        title: "Couldn't Disconnect Gmail",
        message: "Your Gmail connection could not be removed. Please try again.",
        type: "error",
      });
    }
  }, [user, addMessage, showToast]);

  useEffect(() => {
    window.__aira_test_actions = {
      handleClearHistory,
      handleStartNewConversation,
      handleConnectGmail,
      handleDisconnectGmail,
      showToast,
    };
    return () => {
      delete window.__aira_test_actions;
    };
  }, [handleClearHistory, handleStartNewConversation, handleConnectGmail, handleDisconnectGmail, showToast]);

  const handleEvaluate = useCallback(async (scenario) => {
    if (hasShownScoreRef.current) return null;
    const log = messageHistoryRef.current.map((m) => m.role + ": " + m.content);
    try {
      const requestHeaders = { "Content-Type": "application/json" };
      if (user?.getIdToken) {
        const idToken = await user.getIdToken().catch(() => null);
        if (idToken) requestHeaders["Authorization"] = `Bearer ${idToken}`;
      }
      const resp = await fetch(API + "/evaluate", {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify({ conversationLog: log, scenario, userId: user?.uid }),
      });
      const data = await resp.json();
      if (data.evaluation) {
        hasShownScoreRef.current = true;
        setEvaluation(data.evaluation);
        setShowEvalPanel(true);
        setCurrentScenario(null);
        if (user?.uid)
          saveSessionEvaluation(user.uid, Date.now().toString(), data.evaluation, scenario);
        return data.evaluation;
      }
    } catch (e) {
      console.error("Evaluation failed:", e);
    }
    return null;
  }, [user]);

  /**
   * extractMemoryIfNeeded — fire-and-forget background memory extraction.
   *
   * Called after AIRA responds to a user message. Only runs when the user
   * message passes the mightContainMemory() heuristic. Makes one async API
   * call to /api/extract-memory; if the LLM finds stable useful information,
   * saves it via saveMemory() and updates local state. All errors are caught
   * and logged silently — this must never interrupt the conversation flow.
   */
  const extractMemoryIfNeeded = useCallback(async (userMessage, currentMemory) => {
    if (!user?.uid) return;
    if (!mightContainMemory(userMessage)) return;

    try {
      const recentMessages = messageHistoryRef.current.slice(-8); // last 4 turns
      const requestHeaders = { "Content-Type": "application/json" };
      if (user?.getIdToken) {
        const idToken = await user.getIdToken().catch(() => null);
        if (idToken) requestHeaders["Authorization"] = `Bearer ${idToken}`;
      }

      const resp = await fetch(`${API_BASE}/api/extract-memory`, {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify({
          recentMessages,
          existingMemory: currentMemory || "",
          userName,
          userId: user.uid
        })
      });

      if (!resp.ok) return; // fail silently

      const data = await resp.json();
      if (data.updatedMemory) {
        await saveMemory(user.uid, data);
        setMemoryText(data.updatedMemory);
        memoryTextRef.current = data.updatedMemory;
        console.log("[Memory] Saved updated memory.");
      }
    } catch (err) {
      console.warn("[Memory] Extraction failed (non-blocking):", err);
    }
  }, [user?.uid, userName]);

  const handleUserInterrupt = useCallback(() => {
    console.log("[Agent] Interruption handled -> cancelling in-flight request");
    voiceStateRef.current = "interrupted";
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    activeRequestIdRef.current += 1;
    voice.cancelActiveSpeech();
  }, [voice]);

  const handleUserSpeak = useCallback(async (transcript) => {
    airaVoiceDebug("18. onUserSpeak() called", { transcript });
    if (!transcript || typeof transcript !== "string") return;
    const cleanTranscript = transcript.trim();
    if (!cleanTranscript) return;

    // Hard safety guard: Never process speech while AIRA is actively speaking
    // Use ref so a synchronous interruption transitioning speaking -> interrupted -> thinking
    // is never accidentally dropped by a stale React closure.
    if (voiceStateRef.current === "speaking") {
      console.log("[Agent] Discarded speech input received while AIRA is speaking:", cleanTranscript);
      return;
    }

    // Idempotency turn guard: Ignore accidental duplicate transcript within 1500ms or while active turn is thinking/speaking
    const now = Date.now();
    const normClean = cleanTranscript.toLowerCase().replace(/[.,/#!$%^&*;:{}=\-_`~()?]/g, "").replace(/\s+/g, " ");
    const normLast = (lastSubmittedTurnRef.current?.text || "").toLowerCase().replace(/[.,/#!$%^&*;:{}=\-_`~()?]/g, "").replace(/\s+/g, " ");

    const isDuplicateWithinWindow = normClean && normClean === normLast && (now - (lastSubmittedTurnRef.current?.timestamp || 0) < 1500);
    const isDuplicateWhileBusy = normClean && normClean === normLast && (voiceStateRef.current === "thinking" || voiceStateRef.current === "speaking");

    if (lastSubmittedTurnRef.current?.text && (isDuplicateWithinWindow || isDuplicateWhileBusy)) {
      console.log("[Agent] Suppressed rapid duplicate turn submission:", cleanTranscript);
      return;
    }
    lastSubmittedTurnRef.current = { text: cleanTranscript, timestamp: now };

    voice.unlock();

    // Cancel and abort previous in-flight AI request
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    const requestId = ++activeRequestIdRef.current;
    const controller = new AbortController();
    abortControllerRef.current = controller;

    // If there's a pending greeting that hasn't been spoken yet, play it now
    if (pendingGreetingRef.current) {
      voice.speak(pendingGreetingRef.current);
      pendingGreetingRef.current = null;
    }

    addMessage("user", cleanTranscript);
    messageHistoryRef.current.push({ role: "user", content: cleanTranscript });
    voice.setThinking();

    let currentChatId = chatId;
    if (!currentChatId && user?.uid) {
      currentChatId = await createNewThread(user.uid);
      setChatId(currentChatId);
    }

    /* ── Frontend intercepts (never need the backend) ── */

    // 0. Cancel / Discard Active Email Draft
    if (activeDraftRef.current) {
      const isCancelDraft = /\b(cancel|discard this|discard draft|cancel draft|never mind|close draft)\b/i.test(cleanTranscript);
      if (isCancelDraft) {
        setActiveDraft(null);
        userEditedFieldsRef.current = { to: false, subject: false, body: false };
        showToast({
          title: "Draft Cancelled",
          message: "Email draft cancelled.",
          type: "info",
        });
        const reply = "Email draft discarded. We're back to our conversation.";
        addMessage("aira", reply);
        messageHistoryRef.current.push({ role: "assistant", content: reply });
        if (user?.uid && currentChatId) {
          saveMessage(user.uid, currentChatId, "assistant", reply);
        }
        voice.speak(reply);
        return;
      }
    }

    // Reset Session / Fresh Start
    const tLower = transcript.toLowerCase();
    if (tLower.includes("start fresh") || tLower.includes("new chat") || tLower.includes("reset") || tLower.includes("clear memory")) {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
        abortControllerRef.current = null;
      }
      activeRequestIdRef.current += 1;
      voice.cancelActiveSpeech();

      if (user?.uid) {
        currentChatId = await createNewThread(user.uid);
        setChatId(currentChatId);
      }
      setMessages([]);
      messageHistoryRef.current = [];
      setFileContext(null);
      setActiveDraft(null);
      userEditedFieldsRef.current = { to: false, subject: false, body: false };
      const reply = "Done — clean slate. What do you want to work on?";
      addMessage("aira", reply);
      messageHistoryRef.current.push({ role: "assistant", content: reply });
      if (user?.uid && currentChatId) {
        saveMessage(user.uid, currentChatId, "assistant", reply);
      }
      voice.speak(reply);
      return;
    }

    if (user?.uid && currentChatId) {
      saveMessage(user.uid, currentChatId, "user", transcript);
    }

    // 1. Score request
    if (isScoreRequest(transcript) && evaluation) {
      setShowEvalPanel(true);
      const reply = "Here's your session report — check the panel on the right.";
      addMessage("aira", reply);
      if (user?.uid && currentChatId) saveMessage(user.uid, currentChatId, "assistant", reply);
      voice.speak(reply);
      return;
    }

    // 2. File-context Q&A — if a file is active, route question to /api/file-chat
    if (fileContext?.extractedText) {
      if (tLower.includes("remove file") || tLower.includes("clear file") || tLower.includes("close file") || tLower.includes("remove document")) {
        setFileContext(null);
        const reply = "File removed. Back to normal chat.";
        addMessage("aira", reply);
        messageHistoryRef.current.push({ role: "assistant", content: reply });
        if (user?.uid && currentChatId) saveMessage(user.uid, currentChatId, "assistant", reply);
        voice.speak(reply);
        return;
      }

      try {
        const resp = await fetch(`${API_BASE}/api/file-chat`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify({
            question: transcript,
            fileContent: fileContext.extractedText,
            fileName: fileContext.fileName,
          }),
        });

        if (requestId !== activeRequestIdRef.current) return;

        if (!resp.ok) throw new Error("File API failed");

        const data = await resp.json();
        if (requestId !== activeRequestIdRef.current) return;

        const reply = data.reply;

        messageHistoryRef.current.push({ role: "assistant", content: reply });
        addMessage("aira", reply, data.emailDraft);
        if (user?.uid && currentChatId) saveMessage(user.uid, currentChatId, "assistant", reply, "text", data.emailDraft);
        voice.speak(reply);
        return;
      } catch (err) {
        if (err.name === "AbortError") return;
        console.error("File chat error:", err);
      }
    }

    const tFinalize = performance.now();
    if (import.meta.env.DEV) {
      console.log(`[PERF] transcript-final: ${transcript}`);
    }

    try {
      const requestHeaders = { "Content-Type": "application/json" };
      if (user?.getIdToken) {
        const idToken = await user.getIdToken().catch(() => null);
        if (idToken) requestHeaders["Authorization"] = `Bearer ${idToken}`;
      }

      const tReqStart = performance.now();
      voiceTrace("API_PROCESSING_START", { transcript: cleanTranscript.substring(0, 40) });
      airaVoiceDebug("19. API request started", {
        endpoint: `${API_BASE}/api/chat`,
        chatId: currentChatId || chatId,
        historyLength: messageHistoryRef.current.length
      });
      const resp = await fetchWithRetry(`${API_BASE}/api/chat`, {
        method: "POST",
        headers: requestHeaders,
        signal: controller.signal,
        body: JSON.stringify({
          messageHistory: messageHistoryRef.current,
          userName,
          memory: memoryTextRef.current || memoryText,
          userId: user?.uid,
          chatId: currentChatId || chatId,
          conversationSummary: threadSummaryRef.current || null,
          webSearch: webSearchEnabledRef.current,
          activeDraft: activeDraftRef.current || null,
        }),
      });

      if (requestId !== activeRequestIdRef.current) {
        console.log("[Agent] Stale response discarded");
        return;
      }

      if (!resp.ok) {
        const errorData = await resp.json().catch(() => ({}));
        console.error(`[Agent API Error] Status ${resp.status}:`, errorData);
        const error = new Error(errorData.error || errorData.userMessage || `HTTP ${resp.status}`);
        error.status = resp.status;
        error.category = errorData.category;
        error.userMessage = errorData.userMessage;
        error.retryAfter = errorData.retryAfter;
        throw error;
      }

      const data = await resp.json();
      const tResp = performance.now();
      voiceTrace("API_PROCESSING_END", { status: resp.status, replyLength: (data.reply || "").length });
      if (import.meta.env.DEV) {
        console.log(`[PERF] chat-request: ${(tResp - tReqStart).toFixed(0)}ms`);
      }

      if (requestId !== activeRequestIdRef.current) {
        console.log("[Agent] Stale response discarded");
        return;
      }

      const reply = data.reply || "Hmm, say that again?";

      // Handle Email Draft State / Actions
      if (data.emailSent) {
        setActiveDraft(null);
        userEditedFieldsRef.current = { to: false, subject: false, body: false };
        showToast({
          title: "Email Sent",
          message: "Email sent successfully.",
          type: "success",
        });
      } else if (data.emailError) {
        showToast({
          title: "Send Failed",
          message: "Couldn't send the email. Your draft is still here.",
          type: "error",
        });
        if (data.emailDraft) {
          setActiveDraft(data.emailDraft);
          activeDraftRef.current = data.emailDraft;
        }
      } else if (data.emailDraft && (data.emailDraft.subject || data.emailDraft.body)) {
        const isNewDraft = !activeDraftRef.current;
        const current = activeDraftRef.current || {};
        const edited = userEditedFieldsRef.current;

        const tLower = cleanTranscript.toLowerCase();
        const asksForSubject = /\b(subject|title)\b/i.test(tLower);
        const asksForTo = /\b(to|recipient|send to|address)\b/i.test(tLower);
        const asksForBody = isNewDraft || !edited.body || /\b(body|write|rewrite|shorter|longer|formal|casual|professional|saying|say|add|remove|change|tone)\b/i.test(tLower);

        const mergedDraft = {
          to: (!edited.to || asksForTo || isNewDraft) ? (data.emailDraft.to || current.to || "") : current.to,
          subject: (!edited.subject || asksForSubject || isNewDraft) ? (data.emailDraft.subject || current.subject || "") : current.subject,
          body: asksForBody ? (data.emailDraft.body || current.body || "") : current.body,
          threadId: data.emailDraft.threadId || current.threadId || null,
        };

        if (isNewDraft) {
          userEditedFieldsRef.current = { to: false, subject: false, body: false };
          showToast({
            title: "Draft Ready",
            message: "Email draft ready.",
            type: "info",
          });
        }

        setActiveDraft(mergedDraft);
        activeDraftRef.current = mergedDraft;
      }

      messageHistoryRef.current.push({ role: "assistant", content: reply });

      // Auto-detect code blocks in AIRA's reply
      const hasCode = reply.includes("```") || (reply.includes("{") && reply.includes("}") && reply.includes(";"));
      addMessage("aira", reply, data.emailDraft, hasCode ? "code" : "text", data.sources);

      if (user?.uid && currentChatId) saveMessage(user.uid, currentChatId, "assistant", reply, hasCode ? "code" : "text", data.emailDraft);

      if (data.intent === "start_session" && data.scenario) {
        setCurrentScenario(data.scenario);
        hasShownScoreRef.current = false;
      }

      // Background memory extraction — fire and forget, never awaited.
      extractMemoryIfNeeded(transcript, memoryText);

      // Start TTS immediately without artificial delay
      if (requestId === activeRequestIdRef.current) {
        const tTtsStart = performance.now();
        if (import.meta.env.DEV) {
          console.log(`[PERF] tts-start: ${(tTtsStart - tResp).toFixed(0)}ms | total-time-to-first-speech: ${(tTtsStart - tFinalize).toFixed(0)}ms`);
        }
        voice.speak(reply);
      }
    } catch (err) {
      if (err.name === "AbortError") {
        console.log("[Agent] AI Request cleanly aborted by user interruption");
        return;
      }
      const classified = classifyError(err, {
        status: err.status,
        category: err.category,
        retryAfter: err.retryAfter
      });
      console.error("[Agent Chat Error]:", sanitizeLogDetails({
        category: classified.category,
        status: classified.statusCode,
        message: err.message,
        retryAfter: classified.retryAfter
      }));

      const errMsg = err.userMessage || classified.userMessage || ERROR_MESSAGES.GENERIC_RETRY;

      if (requestId === activeRequestIdRef.current) {
        addMessage("aira", errMsg);
        voice.speak(errMsg);
      }
    }
  }, [addMessage, handleEvaluate, extractMemoryIfNeeded, evaluation, memoryText, userName, user?.uid, currentScenario, chatId, fileContext, voice, showToast]);

  useEffect(() => {
    handleUserSpeakRef.current = handleUserSpeak;
  }, [handleUserSpeak]);

  useEffect(() => {
    handleUserInterruptRef.current = handleUserInterrupt;
  }, [handleUserInterrupt]);

  const handleCancelDraft = useCallback(() => {
    setActiveDraft(null);
    activeDraftRef.current = null;
    userEditedFieldsRef.current = { to: false, subject: false, body: false };
    showToast({
      title: "Draft Cancelled",
      message: "Email draft cancelled.",
      type: "info",
    });
  }, [showToast]);

  const handleSendDraft = useCallback(async (draftToSend) => {
    const draft = draftToSend || activeDraftRef.current;
    if (!draft) return;

    const recipient = (draft.to || "").trim();
    if (!recipient) {
      showToast({
        title: "Recipient Required",
        message: "Please enter a recipient email address.",
        type: "error",
      });
      return;
    }

    setIsSendingEmail(true);
    try {
      activeDraftRef.current = draft;
      setActiveDraft(draft);
      await handleUserSpeak("Send it.");
    } finally {
      setIsSendingEmail(false);
    }
  }, [handleUserSpeak, showToast]);

  const splitText = (text, size = 4000) => {
    let chunks = [];
    for (let i = 0; i < text.length; i += size) {
      chunks.push(text.slice(i, i + size));
    }
    return chunks;
  };

  const handleSendPastedText = async () => {
    if (!pastedText.trim()) return;
    const textToAnalyze = pastedText;
    const currentMode = pasteMode;
    setShowPasteModal(false);
    setPastedText("");
    setPasteMode("text");

    const chunks = splitText(textToAnalyze, 6000);
    const firstChunk = chunks[0];
    const isLarge = chunks.length > 1;

    if (currentMode === "code") {
      addMessage("user", textToAnalyze, null, "code");
      if (user?.uid && chatId) saveMessage(user.uid, chatId, "user", textToAnalyze, "code");
    } else {
      const summary = `[Pasted Text Block]: ${textToAnalyze.substring(0, 80)}...`;
      addMessage("user", summary);
      if (user?.uid && chatId) saveMessage(user.uid, chatId, "user", summary, "text");
    }

    voice.setThinking(currentMode === "code" ? "Analyzing code..." : "Thinking...");

    try {
      // We'll treat this as a virtual file so the user can ask follow-up questions
      const virtualFile = {
        fileName: currentMode === "code" ? "Source Code" : "Pasted Content",
        extractedText: textToAnalyze,
        documentType: currentMode === "code" ? "Code" : "Text Snippet"
      };
      setFileContext(virtualFile);

      const resp = await fetch(API + "/file-chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          question: currentMode === "code"
            ? "You are a senior software engineer. Analyze this code, fix errors, explain issues, and return corrected code properly formatted."
            : "Please analyze this text, summarize it, and extract key points.",
          fileContent: isLarge ? firstChunk : textToAnalyze,
          fileName: currentMode === "code" ? "Source Code" : "Pasted Content",
          type: currentMode === "code" ? "code_block" : "text_block"
        }),
      });
      const data = await resp.json();
      let reply = data.reply || (currentMode === "code" ? "I've reviewed the code. What specific part should I explain or help with?" : "I've analyzed the text. What would you like to know about it?");

      if (isLarge && currentMode === "code") {
        reply = "Your code is large — I've analyzed the main part. You can ask for deeper analysis on specific sections if needed.\n\n" + reply;
      }

      addMessage("aira", reply, data.emailDraft);
      if (user?.uid && chatId) saveMessage(user.uid, chatId, "assistant", reply, "text", data.emailDraft);
      
      voice.stopListening();
        
      const handoffMessage = currentMode === "code" 
        ? "I’ve got your code. Tap the orb whenever you’re ready, and we’ll go through it together."
        : "I’ve got it. Tap the orb whenever you’re ready, and we can talk about it.";
        
      const utterance = new SpeechSynthesisUtterance(handoffMessage);
      const allVoices = window.speechSynthesis.getVoices();
      const bestVoice = selectBestVoice(allVoices);
      if (bestVoice) {
        utterance.voice = bestVoice;
      }
      
      window.speechSynthesis.cancel();
      window.speechSynthesis.speak(utterance);
    } catch (err) {
      console.error("Paste analysis error:", err);
      addMessage("aira", "I couldn't process that content. Maybe try a smaller snippet?");
    }
  };

  // Sequential Auto-Activation Logic
  const handleActivation = useCallback(() => {
    if (hasStarted) return;
    setHasStarted(true);
    setShowActivation(false);

    // Step 1: Unlock and Greeting
    voice.unlock();
    const greeting = pickGreeting();
    addMessage("aira", greeting);

    // Step 2: Speak then start listening automatically
    setTimeout(() => {
      voice.speak(greeting, () => {
        // Step 3: Auto-start listening after greeting finishes
        setTimeout(() => {
          voice.startListening();
        }, 400);
      });
    }, 300);
  }, [hasStarted, voice, addMessage]);

  useEffect(() => {
    if (!user || greetedRef.current) return;
    greetedRef.current = true;
    // We just mark it ready, activation handles the rest
  }, [user]);

  // Network Connectivity Lifecycle
  useEffect(() => {
    let offlineTimeout = null;
    const handleOffline = () => {
      console.warn("[AIRA] Offline event detected");
      offlineTimeout = setTimeout(() => {
        addMessage("aira", ERROR_MESSAGES.OFFLINE);
      }, 500);
    };

    const handleOnline = () => {
      console.log("[AIRA] Online connection restored");
      if (offlineTimeout) clearTimeout(offlineTimeout);
      addMessage("aira", ERROR_MESSAGES.ONLINE_RESTORED);
      voice.speak(ERROR_MESSAGES.ONLINE_RESTORED);
    };

    window.addEventListener("offline", handleOffline);
    window.addEventListener("online", handleOnline);

    return () => {
      if (offlineTimeout) clearTimeout(offlineTimeout);
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("online", handleOnline);
    };
  }, [addMessage, voice]);

  // Session & Component Unmount Cleanup
  useEffect(() => {
    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
        abortControllerRef.current = null;
      }
      activeRequestIdRef.current += 1;
    };
  }, []);

  const handleDisconnect = () => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    activeRequestIdRef.current += 1;
    voice.cancelActiveSpeech();
    voice.stopListening();
    auth.signOut();
    navigate("/");
  };

  /* State dot color — plain CSS value, no motion */
  const stateDotColor =
    voice.state === "speaking" ? "#3b82f6"
      : voice.state === "listening" ? "#22d3ee"
        : voice.state === "thinking" ? "#a855f7"
          : voice.state === "interrupted" ? "#fb923c"
            : voice.state === "error" ? "#ef4444"
              : "#334155";

  const stateDotGlow =
    voice.state !== "idle" ? `0 0 7px ${stateDotColor}` : "none";

  return (
    /*
     * ROOT SHELL — position:fixed, overflow:hidden.
     * Nothing here animates. No transform. No scale.
     * Only the VoiceOrb subtree is allowed to move.
     */
    <div
      onDragOver={(e) => { e.preventDefault(); setIsDraggingFile(true); }}
      onDragLeave={() => setIsDraggingFile(false)}
      onDrop={(e) => { e.preventDefault(); setIsDraggingFile(false); }}
      style={{
        position: "fixed",
        inset: 0,
        width: "100vw",
        height: "100vh",
        height: "100dvh",
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
        background: "linear-gradient(135deg, #f5f7fb, #e9eef7)",
        fontFamily: "'Inter', system-ui, sans-serif",
      }}>

      {/*
       * STATIC DECORATIVE BACKGROUND — NO ANIMATION
       * Previously these had motion scale/y that caused paint thrashing.
       * Now they are plain CSS with opacity only (compositor-friendly).
       */}
      <div style={{ position: "absolute", inset: 0, pointerEvents: "none", zIndex: 0 }}>
        {/* noise texture */}
        <div style={{
          position: "absolute", inset: 0,
          backgroundImage: `url("data:image/svg+xml,%3Csvg viewBox='0 0 200 200' xmlns='http://www.w3.org/2000/svg'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.85' numOctaves='4' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)' opacity='0.03'/%3E%3C/svg%3E")`,
          backgroundSize: "200px",
        }} />
        {/* static left glow — no scale/translate animation */}
        <div style={{
          position: "absolute", borderRadius: "50%",
          width: 800, height: 800,
          top: "30%", left: "20%",
          transform: "translate(-50%, -50%)",
          background: "radial-gradient(circle, rgba(120,140,255,0.08) 0%, transparent 70%)",
        }} />
        {/* static bottom-right glow */}
        <div style={{
          position: "absolute", borderRadius: "50%",
          width: 800, height: 800,
          bottom: "30%", right: "20%",
          transform: "translate(50%, 50%)",
          background: "radial-gradient(circle, rgba(100,200,255,0.08) 0%, transparent 70%)",
        }} />
      </div>

      {/* ════════════════════════════════════════
          HEADER — static, no motion, always visible
      ════════════════════════════════════════ */}
      <header style={{
        flexShrink: 0,
        height: isMobile ? "calc(56px + env(safe-area-inset-top, 0px))" : HEADER_H,
        paddingTop: isMobile ? "env(safe-area-inset-top, 0px)" : 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        paddingLeft: isMobile ? "16px" : "24px",
        paddingRight: isMobile ? "16px" : "24px",
        background: "rgba(255, 255, 255, 0.9)",
        backdropFilter: "blur(20px)",
        WebkitBackdropFilter: "blur(20px)",
        borderBottom: "1px solid rgba(0,0,0,0.05)",
        position: "relative",
        zIndex: 100,
        transition: "all 0.25s ease",
      }}>
        {/* Brand */}
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <div style={{
            width: 34, height: 34, borderRadius: 10, flexShrink: 0,
            background: "linear-gradient(135deg, #6a8cff 0%, #3b82f6 100%)",
            boxShadow: "0 4px 14px rgba(106,140,255,0.4), inset 0 1px 0 rgba(255,255,255,0.2)",
            display: "flex", alignItems: "center", justifyContent: "center",
          }}>
            <Cpu size={15} color="white" />
          </div>
          <div style={{ lineHeight: 1 }}>
            <div style={{ fontSize: "0.84rem", fontWeight: 800, color: "#1a1a1a", letterSpacing: "0.08em" }}>AIRA</div>
            {!isMobile && (
              <div style={{ fontSize: "0.48rem", color: "#6b7280", fontWeight: 600, letterSpacing: "0.15em", marginTop: 2 }}>ADVANCED INTELLIGENT RESPONSIVE ASSISTANT</div>
            )}
          </div>

          {/* Active scenario pill */}
          <AnimatePresence>
            {currentScenario && (
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                style={{
                  marginLeft: 10,
                  display: "flex", alignItems: "center", gap: 6,
                  padding: "4px 11px", borderRadius: 999,
                  fontSize: "0.6rem", fontWeight: 700, color: "#4b5563",
                  background: "rgba(0,0,0,0.03)",
                  border: "1px solid rgba(0,0,0,0.05)",
                }}
              >
                <span style={{
                  width: 6, height: 6, borderRadius: "50%", background: "#6a8cff",
                  display: "inline-block", animation: "aira-pulse 1.5s infinite",
                }} />
                {currentScenario}
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        {/* Right side: Session Report (Desktop) & Mobile Tools */}
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <AnimatePresence>
            {evaluation && !isMobile && (
              <motion.button
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                onClick={() => setShowEvalPanel((v) => !v)}
                style={{
                  display: "flex", alignItems: "center", gap: 6,
                  padding: "6px 13px", borderRadius: 8,
                  fontSize: "0.68rem", fontWeight: 600, cursor: "pointer",
                  color: showEvalPanel ? "#1a1a1a" : "#4b5563",
                  background: showEvalPanel ? "rgba(0,0,0,0.06)" : "rgba(0,0,0,0.03)",
                  border: "1px solid rgba(0,0,0,0.05)",
                  transition: "all 0.25s ease",
                }}
              >
                <BarChart2 size={13} />
                Session Report
              </motion.button>
            )}
          </AnimatePresence>

          {isMobile && evaluation && (
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginRight: 50 }}>
              <button
                onClick={() => setShowEvalPanel((v) => !v)}
                style={{
                  background: "rgba(16, 185, 129, 0.1)",
                  border: "1px solid rgba(16, 185, 129, 0.2)",
                  borderRadius: 8,
                  width: 32, height: 32,
                  display: "flex", alignItems: "center", justifyContent: "center",
                  cursor: "pointer", color: "#10b981",
                }}
              >
                <BarChart2 size={14} />
              </button>
            </div>
          )}
        </div>
      </header>

      {/* ─── ACTIVATION OVERLAY ─── */}
      <AnimatePresence>
        {showActivation && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={handleActivation}
            style={{
              position: "fixed", inset: 0, zContext: 5000,
              background: "rgba(255,255,255,0.7)",
              backdropFilter: "blur(12px)",
              display: "flex", flexDirection: "column",
              alignItems: "center", justifyContent: "center",
              cursor: "pointer", zIndex: 10000
            }}
          >
            <motion.div
              animate={{ y: [0, -10, 0] }}
              transition={{ duration: 3, repeat: Infinity, ease: "easeInOut" }}
              style={{
                width: 100, height: 100, borderRadius: "50%",
                background: "linear-gradient(135deg, rgba(106,140,255,0.2), rgba(59,130,246,0.1))",
                border: "1px solid rgba(106,140,255,0.3)",
                display: "flex", alignItems: "center", justifyContent: "center",
                marginBottom: 24, boxShadow: "0 0 40px rgba(106,140,255,0.15)"
              }}
            >
              <Cpu size={40} color="#6a8cff" />
            </motion.div>
            <h2 style={{ fontSize: "1.5rem", fontWeight: 800, color: "#1a1a1a", marginBottom: 8 }}>AIRA is ready</h2>
            <p style={{ fontSize: "0.9rem", color: "#64748b", fontWeight: 500 }}>Tap anywhere to activate</p>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ════════════════════════════════════════
          BODY ROW — Orb-First composition
          Desktop: Prominent center-stage VoiceOrb + Sleek frosted conversation dock
          Mobile: Dominant centered VoiceOrb + Compact transcript card + One-handed quick action bar
      ════════════════════════════════════════ */}
      <main style={{
        flex: 1,
        display: "flex",
        flexDirection: isMobile ? "column" : "row",
        overflowX: "hidden",
        overflowY: "hidden",
        position: "relative",
        zIndex: 1,
        maxWidth: isMobile ? "440px" : "none",
        margin: "0 auto",
        width: "100%",
        padding: isMobile ? "0 16px" : "0 28px",
        boxSizing: "border-box",
      }}>

        {/* ── ORB PANEL: Dominant centerpiece ── */}
        <div
          className="orb-panel"
          style={{
            display: "flex",
            flexGrow: 1,
            flexShrink: 1,
            flexBasis: isMobile ? "auto" : "0%",
            height: isMobile ? "auto" : "100%",
            minHeight: isMobile ? 320 : "none",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            position: "relative",
            width: "100%",
          }}
        >
          {/*
           * ORB WRAPPER — Centered with balanced spacing.
           * VoiceOrb itself is untouched.
           */}
          <div
            onClick={() => {
              if (!hasStarted) handleActivation();
            }}
            className="orb-container"
            style={{
              position: "relative",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              cursor: !hasStarted ? "pointer" : "default",
              transition: "transform 0.3s ease",
            }}
          >
            <VoiceOrb
              state={voice.state}
              thinkingMessage={voice.thinkingMessage}
              toggleListening={() => {
                if (!hasStarted) handleActivation();
                else voice.toggleOrb();
              }}
            />
          </div>
        </div>

        {/* ── CONVERSATION PANEL: Visible on desktop only (hidden in phone view) ── */}
        {!isMobile && (
          <div
            className="chat-panel"
            style={{
              flexGrow: 0,
              flexShrink: 0,
              flexBasis: "390px",
              maxWidth: "410px",
              width: "100%",
              display: "flex",
              flexDirection: "column",
              overflow: "hidden",
              position: "relative",
              background: "rgba(255, 255, 255, 0.70)",
              backdropFilter: "blur(20px)",
              WebkitBackdropFilter: "blur(20px)",
              border: "1px solid rgba(0, 0, 0, 0.06)",
              borderRadius: 24,
              boxShadow: "none",
              margin: "16px 0 20px",
              height: "calc(100% - 36px)",
              flexShrink: 0,
            }}
          >

            {/* Desktop eval panel slides from right */}
            <AnimatePresence>
              {showEvalPanel && evaluation && (
                <motion.div
                  key="eval-desktop"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.25 }}
                  style={{
                    position: "absolute", top: 0, right: 0, bottom: 0,
                    width: 290, zIndex: 20,
                    borderLeft: "1px solid rgba(255,255,255,0.06)",
                  }}
                >
                  <MinimalEvaluationOverlay evaluation={evaluation} onClose={() => setShowEvalPanel(false)} />
                </motion.div>
              )}
            </AnimatePresence>

            {/* Chat sub-header */}
            <div style={{
              flexShrink: 0,
              height: 46,
              display: "flex",
              alignItems: "center",
              gap: 8,
              padding: "0 20px",
              borderBottom: "1px solid rgba(0,0,0,0.06)",
              background: "rgba(255,255,255,0.85)",
            }}>
              <div style={{
                width: 8, height: 8, borderRadius: "50%", flexShrink: 0,
                background: stateDotColor,
                boxShadow: stateDotGlow,
                transition: "background 0.4s, box-shadow 0.4s",
              }} />
              <span style={{
                fontSize: "0.6rem", fontWeight: 700, letterSpacing: "0.2em",
                textTransform: "uppercase", color: "#6b7280",
              }}>
                Conversation
              </span>

              {/* Desktop tools on right of sub-header */}
              {/* ACTION BUTTONS: Web Search, Paste, Attachment */}
              <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 8 }}>
                <button
                  onClick={() => setWebSearchEnabled((prev) => !prev)}
                  title={webSearchEnabled ? "Web Search: ON (Click to disable)" : "Web Search: OFF (Click to enable)"}
                  style={{
                    background: webSearchEnabled ? "rgba(59, 130, 246, 0.15)" : "rgba(106,140,255,0.08)",
                    border: webSearchEnabled ? "1px solid rgba(59, 130, 246, 0.4)" : "1px solid rgba(106,140,255,0.15)",
                    borderRadius: 8,
                    height: 32,
                    padding: "0 10px",
                    display: "flex",
                    alignItems: "center",
                    gap: 5,
                    cursor: "pointer",
                    color: webSearchEnabled ? "#2563eb" : "#6a8cff",
                    fontWeight: 600,
                    fontSize: "0.72rem",
                    transition: "all 0.2s",
                    boxSizing: "border-box",
                    flexShrink: 0,
                  }}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.background = webSearchEnabled ? "rgba(59, 130, 246, 0.22)" : "rgba(106,140,255,0.15)";
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.background = webSearchEnabled ? "rgba(59, 130, 246, 0.15)" : "rgba(106,140,255,0.08)";
                  }}
                >
                  <Globe size={13} />
                  <span>{webSearchEnabled ? "Web Search ✓" : "Web Search"}</span>
                </button>

                <button
                  onClick={() => setShowPasteModal(true)}
                  title="Paste large text"
                  style={{
                    background: "rgba(106,140,255,0.08)",
                    border: "1px solid rgba(106,140,255,0.15)",
                    borderRadius: 8,
                    width: 32,
                    height: 32,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    cursor: "pointer",
                    color: "#6a8cff",
                    transition: "all 0.2s",
                    boxSizing: "border-box",
                    flexShrink: 0,
                  }}
                  onMouseEnter={(e) => { e.currentTarget.style.background = "rgba(106,140,255,0.15)"; }}
                  onMouseLeave={(e) => { e.currentTarget.style.background = "rgba(106,140,255,0.08)"; }}
                >
                  <Clipboard size={14} />
                </button>

                <FileUpload
                  fileContext={null}
                  onFileAnalyzed={(result) => setFileContext(result)}
                  onClearFile={() => setFileContext(null)}
                  addMessage={addMessage}
                  voiceSpeak={(text) => voice.speak(text)}
                />
              </div>
            </div>

            {/* SCROLLABLE AREA — only child that scrolls */}
            <div
              className="chat-scroll-area"
              style={{
                flex: 1,
                height: "100%",
                minHeight: 0,
                overflowY: activeDraft ? "hidden" : "auto",
                overflowX: "hidden",
                scrollBehavior: "smooth",
                padding: activeDraft ? "12px" : "18px 18px 24px",
                paddingRight: (showEvalPanel && evaluation) ? 306 : (activeDraft ? 12 : 18),
                transition: "padding-right 0.3s ease",
                display: activeDraft ? "flex" : "block",
                flexDirection: "column",
              }}
            >
              {activeDraft ? (
                <EmailDraftPanel
                  draft={activeDraft}
                  onChange={(updatedDraft, fieldChanged) => {
                    setActiveDraft(updatedDraft);
                    activeDraftRef.current = updatedDraft;
                    if (fieldChanged) {
                      userEditedFieldsRef.current[fieldChanged] = true;
                    }
                  }}
                  onSend={handleSendDraft}
                  onCancel={handleCancelDraft}
                  isSending={isSendingEmail}
                />
              ) : (
                <>
                  {/* File context indicator (inside scrollable area) */}
                  <AnimatePresence>
                    {fileContext && (
                      <motion.div
                        initial={{ opacity: 0, y: -8 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: -8 }}
                        style={{
                          display: "flex", alignItems: "center", gap: 10,
                          padding: "8px 12px", borderRadius: 12, marginBottom: 10,
                          background: "rgba(255,255,255,0.85)",
                          border: "1px solid rgba(0,0,0,0.05)",
                          boxShadow: "0 4px 12px rgba(120,140,255,0.08)",
                        }}
                      >
                        <div style={{
                          width: 28, height: 28, borderRadius: 8,
                          background: "rgba(100,140,255,0.15)",
                          display: "flex", alignItems: "center", justifyContent: "center",
                          color: "#6a8cff", flexShrink: 0,
                        }}>
                          <FileText size={14} />
                        </div>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{
                            fontSize: "0.7rem", fontWeight: 600, color: "#1a1a1a",
                            overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
                          }}>
                            📎 {fileContext.fileName}
                          </div>
                          <div style={{ fontSize: "0.58rem", color: "#6b7280" }}>
                            {fileContext.documentType || "Document"}
                          </div>
                        </div>
                        <button
                          onClick={() => setFileContext(null)}
                          style={{
                            width: 22, height: 22, borderRadius: 6, flexShrink: 0,
                            background: "rgba(0,0,0,0.04)",
                            border: "1px solid rgba(0,0,0,0.05)",
                            display: "flex", alignItems: "center", justifyContent: "center",
                            cursor: "pointer", color: "#ef4444",
                          }}
                          title="Remove file"
                        >
                          <X size={11} />
                        </button>
                      </motion.div>
                    )}
                  </AnimatePresence>

                  {/* Empty state */}
                  <AnimatePresence>
                    {messages.length === 0 && (
                      <motion.div
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0 }}
                        transition={{ delay: 0.8, duration: 0.5 }}
                        style={{
                          display: "flex", flexDirection: "column",
                          alignItems: "center", justifyContent: "center",
                          minHeight: "65%", gap: 14,
                        }}
                      >
                        <div style={{
                          width: 44, height: 44, borderRadius: 12,
                          background: "rgba(106,140,255,0.1)", border: "1px solid rgba(106,140,255,0.2)",
                          display: "flex", alignItems: "center", justifyContent: "center",
                        }}>
                          <Cpu size={18} color="#6a8cff" />
                        </div>
                        <div style={{ textAlign: "center" }}>
                          <p style={{ fontSize: "0.82rem", fontWeight: 600, color: "#1a1a1a", marginBottom: 2 }}>
                            Ready to chat
                          </p>
                          <p style={{ fontSize: "0.72rem", color: "#6b7280" }}>
                            Speak to start talking with AIRA.
                          </p>
                        </div>
                      </motion.div>
                    )}
                  </AnimatePresence>

                  <TransientChatBox
                    messages={messages}
                    onRefineEmail={handleUserSpeak}
                    onSendEmail={() => handleUserSpeak("Send it.")}
                  />
                </>
              )}
            </div>

          </div>
        )}

        {/* ── MOBILE EVALUATION OVERLAY (Full-screen sheet on mobile when requested) ── */}
        <AnimatePresence>
          {isMobile && showEvalPanel && evaluation && (
            <motion.div
              key="eval-mobile"
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 20 }}
              transition={{ duration: 0.25 }}
              style={{
                position: "fixed",
                top: "calc(56px + env(safe-area-inset-top, 0px))",
                left: 0,
                right: 0,
                bottom: 0,
                zIndex: 1200,
                background: "#ffffff",
                overflowY: "auto",
              }}
            >
              <MinimalEvaluationOverlay evaluation={evaluation} onClose={() => setShowEvalPanel(false)} />
            </motion.div>
          )}
        </AnimatePresence>

        {/* ── MOBILE ONE-HANDED QUICK CONTROLS BAR ── */}
        {isMobile && (
          <div
            style={{
              width: "100%",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              gap: 10,
              paddingTop: 8,
              paddingBottom: "calc(12px + env(safe-area-inset-bottom, 0px))",
              paddingLeft: "env(safe-area-inset-left, 0px)",
              paddingRight: "env(safe-area-inset-right, 0px)",
              flexShrink: 0,
              zIndex: 10,
            }}
          >
            <button
              onClick={() => {
                setShowHistory(true);
                loadHistory();
              }}
              title="Chat History"
              style={{
                display: "flex",
                alignItems: "center",
                gap: 5,
                padding: "8px 13px",
                borderRadius: 12,
                background: "rgba(255,255,255,0.9)",
                border: "1px solid rgba(106,140,255,0.2)",
                boxShadow: "0 2px 8px rgba(0,0,0,0.04)",
                color: "#374151",
                fontSize: "0.74rem",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              <MessageCircle size={14} color="#3b82f6" />
              History
            </button>

            <button
              onClick={handleStartNewConversation}
              title="New Conversation"
              style={{
                display: "flex",
                alignItems: "center",
                gap: 5,
                padding: "8px 13px",
                borderRadius: 12,
                background: "linear-gradient(135deg, rgba(106,140,255,0.18), rgba(59,130,246,0.12))",
                border: "1px solid rgba(106,140,255,0.25)",
                boxShadow: "0 2px 8px rgba(0,0,0,0.04)",
                color: "#1d4ed8",
                fontSize: "0.74rem",
                fontWeight: 700,
                cursor: "pointer",
              }}
            >
              <Cpu size={14} color="#3b82f6" />
              New
            </button>

            <button
              onClick={() => setWebSearchEnabled((prev) => !prev)}
              title={webSearchEnabled ? "Web Search: ON" : "Web Search: OFF"}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 5,
                padding: "0 10px",
                height: 34,
                borderRadius: 12,
                background: webSearchEnabled ? "linear-gradient(135deg, rgba(59,130,246,0.2), rgba(37,99,235,0.15))" : "rgba(255,255,255,0.9)",
                border: webSearchEnabled ? "1px solid rgba(59,130,246,0.4)" : "1px solid rgba(106,140,255,0.2)",
                boxShadow: "0 2px 8px rgba(0,0,0,0.04)",
                color: webSearchEnabled ? "#1d4ed8" : "#6a8cff",
                fontSize: "0.74rem",
                fontWeight: 700,
                cursor: "pointer",
                transition: "all 0.2s",
              }}
            >
              <Globe size={13} color={webSearchEnabled ? "#1d4ed8" : "#6a8cff"} />
              <span>{webSearchEnabled ? "Web Search ✓" : "Web Search"}</span>
            </button>

            <button
              onClick={() => setShowPasteModal(true)}
              title="Paste text block"
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                width: 34,
                height: 34,
                borderRadius: 12,
                background: "rgba(255,255,255,0.9)",
                border: "1px solid rgba(106,140,255,0.2)",
                boxShadow: "0 2px 8px rgba(0,0,0,0.04)",
                color: "#6a8cff",
                cursor: "pointer",
              }}
            >
              <Clipboard size={14} />
            </button>

            <FileUpload
              fileContext={null}
              onFileAnalyzed={(result) => setFileContext(result)}
              onClearFile={() => setFileContext(null)}
              addMessage={addMessage}
              voiceSpeak={(text) => voice.speak(text)}
              buttonStyle={{
                width: 34,
                height: 34,
                borderRadius: 12,
                background: "rgba(255,255,255,0.9)",
                border: "1px solid rgba(106,140,255,0.2)",
                boxShadow: "0 2px 8px rgba(0,0,0,0.04)",
              }}
            />
          </div>
        )}
      </main>

      {/* ════════════════════════════════════════
          USER PROFILE — SAAS UI (FIXED TOP-RIGHT)
      ════════════════════════════════════════ */}
      <div
        ref={profileRef}
        style={{
          position: "fixed",
          top: isMobile ? "calc(10px + env(safe-area-inset-top, 0px))" : 20,
          right: isMobile ? 16 : 24,
          zIndex: 1000,
        }}
      >
        <div
          onClick={() => setShowUserMenu(!showUserMenu)}
          style={{
            width: isMobile ? 36 : 42,
            height: isMobile ? 36 : 42,
            borderRadius: "50%",
            cursor: "pointer",
            border: "2px solid rgba(120,140,255,0.3)",
            boxShadow: "0 4px 12px rgba(0,0,0,0.08)",
            transition: "all 0.2s ease",
            overflow: "hidden",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            background: "#fff",
          }}
          onMouseEnter={(e) => { e.currentTarget.style.transform = "scale(1.05)"; }}
          onMouseLeave={(e) => { e.currentTarget.style.transform = "scale(1)"; }}
        >
          {user?.photoURL ? (
            <img src={user.photoURL} alt="User" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
          ) : (
            <div style={{ width: "100%", height: "100%", background: "linear-gradient(135deg, #6a8cff, #8ed0ff)", display: "flex", alignItems: "center", justifyContent: "center", color: "white", fontWeight: 700 }}>
              {user?.displayName?.charAt(0).toUpperCase() || "U"}
            </div>
          )}
        </div>

        <AnimatePresence>
          {showUserMenu && (
            <motion.div
              initial={{ opacity: 0, y: -6, scale: 0.98 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: -6, scale: 0.98 }}
              transition={{ duration: 0.16, ease: "easeOut" }}
              style={{
                position: "absolute",
                top: isMobile ? 44 : 50,
                right: 0,
                width: 256,
                maxWidth: "calc(100vw - 32px)",
                background: "#ffffff",
                borderRadius: 14,
                boxShadow: "0 10px 30px -4px rgba(15, 23, 42, 0.08), 0 4px 12px -2px rgba(15, 23, 42, 0.04)",
                padding: 6,
                display: "flex",
                flexDirection: "column",
                gap: 2,
                border: "1px solid #e2e8f0",
                zIndex: 1000,
              }}
            >
              {/* Account Header */}
              <div
                style={{
                  padding: "8px 10px",
                  display: "flex",
                  alignItems: "center",
                  gap: 10,
                }}
              >
                <div
                  style={{
                    width: 34,
                    height: 34,
                    borderRadius: "50%",
                    overflow: "hidden",
                    flexShrink: 0,
                    border: "1px solid #e2e8f0",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    background: "#f1f5f9",
                  }}
                >
                  {user?.photoURL ? (
                    <img src={user.photoURL} alt="User" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                  ) : (
                    <div style={{ width: "100%", height: "100%", background: "linear-gradient(135deg, #6a8cff, #8ed0ff)", display: "flex", alignItems: "center", justifyContent: "center", color: "white", fontWeight: 700, fontSize: "0.82rem" }}>
                      {user?.displayName?.charAt(0).toUpperCase() || "U"}
                    </div>
                  )}
                </div>
                <div style={{ display: "flex", flexDirection: "column", minWidth: 0, flex: 1 }}>
                  <span
                    style={{
                      fontSize: "0.84rem",
                      fontWeight: 600,
                      color: "#0f172a",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                      lineHeight: 1.3,
                    }}
                    title={user?.displayName || "User"}
                  >
                    {user?.displayName || "User"}
                  </span>
                  <span
                    style={{
                      fontSize: "0.72rem",
                      color: "#64748b",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                      lineHeight: 1.3,
                    }}
                    title={user?.email || ""}
                  >
                    {user?.email || ""}
                  </span>
                </div>
              </div>

              {/* Divider */}
              <div style={{ height: 1, background: "#f1f5f9", margin: "3px 0" }} />

              {/* Chat History */}
              <button
                onClick={() => {
                  setShowUserMenu(false);
                  setShowHistory(true);
                  loadHistory();
                }}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 10,
                  padding: "8px 10px",
                  borderRadius: 8,
                  fontSize: "0.84rem",
                  fontWeight: 500,
                  color: "#334155",
                  background: "transparent",
                  border: "none",
                  cursor: "pointer",
                  transition: "all 0.15s ease",
                  textAlign: "left",
                  width: "100%",
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = "#f8fafc";
                  e.currentTarget.style.color = "#0f172a";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = "transparent";
                  e.currentTarget.style.color = "#334155";
                }}
              >
                <MessageCircle size={15} color="#64748b" style={{ flexShrink: 0 }} />
                <span>Chat History</span>
              </button>

              {/* New Conversation */}
              <button
                onClick={() => {
                  setShowUserMenu(false);
                  handleStartNewConversation();
                }}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 10,
                  padding: "8px 10px",
                  borderRadius: 8,
                  fontSize: "0.84rem",
                  fontWeight: 500,
                  color: "#334155",
                  background: "transparent",
                  border: "none",
                  cursor: "pointer",
                  transition: "all 0.15s ease",
                  textAlign: "left",
                  width: "100%",
                  whiteSpace: "nowrap",
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = "#f8fafc";
                  e.currentTarget.style.color = "#0f172a";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = "transparent";
                  e.currentTarget.style.color = "#334155";
                }}
              >
                <Cpu size={15} color="#64748b" style={{ flexShrink: 0 }} />
                <span>New Conversation</span>
              </button>

              {/* Divider */}
              <div style={{ height: 1, background: "#f1f5f9", margin: "3px 0" }} />

              {/* Gmail Integration Section */}
              {gmailStatus?.connected ? (
                <div
                  onClick={() => {
                    showToast({
                      title: "Gmail Already Connected",
                      message: "Your Gmail account is already connected. You can ask AIRA to read or manage your email.",
                      type: "info",
                    });
                  }}
                  style={{
                    padding: "9px 10px",
                    borderRadius: 9,
                    background: "#f8fafc",
                    border: "1px solid #e2e8f0",
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                    cursor: "pointer",
                    transition: "border-color 0.15s ease",
                  }}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.borderColor = "#cbd5e1";
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.borderColor = "#e2e8f0";
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                      <Mail size={14} color="#475569" style={{ flexShrink: 0 }} />
                      <span style={{ fontSize: "0.80rem", fontWeight: 600, color: "#1e293b" }}>Gmail</span>
                    </div>
                    <div
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 5,
                        padding: "2px 7px",
                        borderRadius: 12,
                        background: "rgba(16, 185, 129, 0.08)",
                        border: "1px solid rgba(16, 185, 129, 0.2)",
                      }}
                    >
                      <span
                        style={{
                          width: 5,
                          height: 5,
                          borderRadius: "50%",
                          background: "#10b981",
                          display: "inline-block",
                        }}
                      />
                      <span style={{ fontSize: "0.68rem", fontWeight: 600, color: "#059669" }}>Connected</span>
                    </div>
                  </div>

                  {gmailStatus?.emailAddress && (
                    <div
                      style={{
                        fontSize: "0.71rem",
                        color: "#64748b",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                        paddingLeft: 2,
                      }}
                      title={gmailStatus.emailAddress}
                    >
                      {gmailStatus.emailAddress}
                    </div>
                  )}

                  <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 2 }}>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        setShowUserMenu(false);
                        handleDisconnectGmail();
                      }}
                      title="Disconnect Gmail"
                      style={{
                        fontSize: "0.69rem",
                        fontWeight: 500,
                        color: "#dc2626",
                        background: "transparent",
                        border: "1px solid rgba(220, 38, 38, 0.2)",
                        borderRadius: 6,
                        padding: "2px 8px",
                        cursor: "pointer",
                        transition: "all 0.15s ease",
                      }}
                      onMouseEnter={(e) => {
                        e.currentTarget.style.background = "#fee2e2";
                        e.currentTarget.style.borderColor = "#fca5a5";
                      }}
                      onMouseLeave={(e) => {
                        e.currentTarget.style.background = "transparent";
                        e.currentTarget.style.borderColor = "rgba(220, 38, 38, 0.2)";
                      }}
                    >
                      Disconnect
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  onClick={() => {
                    setShowUserMenu(false);
                    handleConnectGmail();
                  }}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 10,
                    padding: "8px 10px",
                    borderRadius: 8,
                    fontSize: "0.84rem",
                    fontWeight: 500,
                    color: "#334155",
                    background: "transparent",
                    border: "none",
                    cursor: "pointer",
                    transition: "all 0.15s ease",
                    textAlign: "left",
                    width: "100%",
                  }}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.background = "#f8fafc";
                    e.currentTarget.style.color = "#0f172a";
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.background = "transparent";
                    e.currentTarget.style.color = "#334155";
                  }}
                >
                  <Mail size={15} color="#64748b" style={{ flexShrink: 0 }} />
                  <div style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
                    <span style={{ fontSize: "0.84rem", fontWeight: 500, color: "#334155" }}>Connect Gmail</span>
                    <span style={{ fontSize: "0.68rem", color: "#94a3b8" }}>Connect your Gmail account</span>
                  </div>
                </button>
              )}

              {/* Divider */}
              <div style={{ height: 1, background: "#f1f5f9", margin: "3px 0" }} />

              {/* Sign Out */}
              <button
                onClick={handleSignOut}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 10,
                  padding: "8px 10px",
                  borderRadius: 8,
                  fontSize: "0.84rem",
                  fontWeight: 500,
                  color: "#ef4444",
                  background: "transparent",
                  border: "none",
                  cursor: "pointer",
                  transition: "all 0.15s ease",
                  textAlign: "left",
                  width: "100%",
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = "#fef2f2";
                  e.currentTarget.style.color = "#dc2626";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = "transparent";
                  e.currentTarget.style.color = "#ef4444";
                }}
              >
                <LogOut size={15} color="#ef4444" style={{ flexShrink: 0 }} />
                <span>Sign out</span>
              </button>
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {/* ─── PASTE TEXT MODAL ─── */}
      <AnimatePresence>
        {showPasteModal && (
          <div style={{
            position: "fixed", inset: 0, zIndex: 2000,
            background: "rgba(0,0,0,0.4)", backdropFilter: "blur(4px)",
            display: "flex", alignItems: "center", justifyContent: "center",
            padding: 20,
          }}>
            <motion.div
              initial={{ scale: 0.95, opacity: 0, y: 20 }}
              animate={{ scale: 1, opacity: 1, y: 0 }}
              exit={{ scale: 0.95, opacity: 0, y: 20 }}
              style={{
                width: "100%", maxWidth: 600,
                background: "#fff", borderRadius: 24,
                padding: 30, boxShadow: "0 25px 60px rgba(0,0,0,0.25)",
                display: "flex", flexDirection: "column", gap: 20,
              }}
            >
              <div>
                <h3 style={{ fontSize: "1.2rem", fontWeight: 800, color: "#1a1a1a", marginBottom: 6 }}>Paste Content</h3>
                <p style={{ fontSize: "0.85rem", color: "#64748b" }}>Paste large notes, articles, or code snippets for AIRA to analyze.</p>
              </div>

              <div style={{ display: "flex", gap: 10 }}>
                <button
                  onClick={() => setPasteMode("text")}
                  style={{
                    flex: 1, padding: "10px", borderRadius: 12,
                    background: pasteMode === "text" ? "rgba(106,140,255,0.1)" : "transparent",
                    border: `1px solid ${pasteMode === "text" ? "#6a8cff" : "#e2e8f0"}`,
                    color: pasteMode === "text" ? "#6a8cff" : "#64748b",
                    fontSize: "0.8rem", fontWeight: 700, cursor: "pointer", transition: "all 0.2s"
                  }}
                >
                  Text Mode
                </button>
                <button
                  onClick={() => setPasteMode("code")}
                  style={{
                    flex: 1, padding: "10px", borderRadius: 12,
                    background: pasteMode === "code" ? "rgba(106,140,255,0.1)" : "transparent",
                    border: `1px solid ${pasteMode === "code" ? "#6a8cff" : "#e2e8f0"}`,
                    color: pasteMode === "code" ? "#6a8cff" : "#64748b",
                    fontSize: "0.8rem", fontWeight: 700, cursor: "pointer", transition: "all 0.2s"
                  }}
                >
                  Code Mode
                </button>
              </div>

              <textarea
                value={pastedText}
                onChange={(e) => setPastedText(e.target.value)}
                placeholder={pasteMode === "code" ? "Paste your code here..." : "Paste your text here..."}
                autoFocus
                style={{
                  width: "100%", height: 300,
                  padding: 18, borderRadius: 16,
                  border: "1px solid #e2e8f0",
                  background: pasteMode === "code" ? "#0f172a" : "#f8fafc",
                  color: pasteMode === "code" ? "#e2e8f0" : "#1e293b",
                  fontSize: "0.85rem",
                  fontFamily: pasteMode === "code" ? "monospace" : "inherit",
                  resize: "none", outline: "none",
                  transition: "all 0.2s",
                }}
                onFocus={(e) => { e.currentTarget.style.borderColor = "#6a8cff"; }}
                onBlur={(e) => { e.currentTarget.style.borderColor = "#e2e8f0"; }}
              />

              <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 12 }}>
                <button
                  onClick={() => setShowPasteModal(false)}
                  style={{
                    padding: "12px 24px", borderRadius: 12,
                    background: "#f1f5f9", color: "#64748b",
                    border: "none", fontSize: "0.85rem", fontWeight: 700,
                    cursor: "pointer", transition: "all 0.2s",
                  }}
                  onMouseEnter={(e) => { e.currentTarget.style.background = "#e2e8f0"; }}
                  onMouseLeave={(e) => { e.currentTarget.style.background = "#f1f5f9"; }}
                >
                  Cancel
                </button>
                <button
                  onClick={handleSendPastedText}
                  disabled={!pastedText.trim()}
                  style={{
                    padding: "12px 30px", borderRadius: 12,
                    background: pastedText.trim() ? "linear-gradient(135deg, #6a8cff, #3b82f6)" : "#cbd5e1",
                    color: "#fff", border: "none", fontSize: "0.85rem", fontWeight: 700,
                    cursor: "pointer", transition: "all 0.2s",
                    boxShadow: pastedText.trim() ? "0 4px 14px rgba(106,140,255,0.3)" : "none",
                  }}
                >
                  Analyze Text
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* ─── HISTORY SIDEBAR ─── */}
      {/* ─── HISTORY SIDEBAR ─── */}
      <AnimatePresence>
        {showHistory && (
          <>
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.18 }}
              onClick={() => setShowHistory(false)}
              style={{
                position: "fixed",
                inset: 0,
                background: "rgba(15, 23, 42, 0.22)",
                backdropFilter: "blur(2px)",
                zIndex: 1100,
              }}
            />
            <motion.div
              initial={{ x: "100%" }}
              animate={{ x: 0 }}
              exit={{ x: "100%" }}
              transition={{ type: "spring", damping: 28, stiffness: 260 }}
              style={{
                position: "fixed",
                top: 0,
                right: 0,
                bottom: 0,
                width: isMobile ? "100%" : 390,
                maxWidth: "100vw",
                background: "#ffffff",
                zIndex: 1200,
                boxShadow: "-8px 0 32px rgba(15, 23, 42, 0.08)",
                borderLeft: "1px solid #e2e8f0",
                display: "flex",
                flexDirection: "column",
              }}
            >
              {/* Header */}
              <div
                style={{
                  padding: "18px 20px",
                  borderBottom: "1px solid #f1f5f9",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  flexShrink: 0,
                }}
              >
                <div>
                  <h2
                    style={{
                      margin: 0,
                      fontSize: "1.12rem",
                      fontWeight: 700,
                      color: "#0f172a",
                      letterSpacing: "-0.02em",
                      lineHeight: 1.25,
                    }}
                  >
                    Chat History
                  </h2>
                  <p
                    style={{
                      margin: "2px 0 0",
                      fontSize: "0.75rem",
                      color: "#64748b",
                      fontWeight: 450,
                      lineHeight: 1.25,
                    }}
                  >
                    Your conversations
                  </p>
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  {history.length > 0 && (
                    <button
                      onClick={handleClearHistory}
                      title="Clear all conversations"
                      aria-label="Clear all conversations"
                      style={{
                        background: "transparent",
                        border: "none",
                        color: "#94a3b8",
                        fontSize: "0.76rem",
                        fontWeight: 500,
                        cursor: "pointer",
                        padding: "5px 8px",
                        borderRadius: 6,
                        transition: "all 0.15s ease",
                      }}
                      onMouseEnter={(e) => {
                        e.currentTarget.style.color = "#dc2626";
                        e.currentTarget.style.background = "#fee2e2";
                      }}
                      onMouseLeave={(e) => {
                        e.currentTarget.style.color = "#94a3b8";
                        e.currentTarget.style.background = "transparent";
                      }}
                    >
                      Clear all
                    </button>
                  )}
                  <button
                    onClick={() => setShowHistory(false)}
                    aria-label="Close chat history"
                    style={{
                      background: "#f8fafc",
                      border: "1px solid #e2e8f0",
                      borderRadius: "50%",
                      width: 32,
                      height: 32,
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      cursor: "pointer",
                      color: "#64748b",
                      transition: "all 0.15s ease",
                    }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.background = "#f1f5f9";
                      e.currentTarget.style.color = "#0f172a";
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.background = "#f8fafc";
                      e.currentTarget.style.color = "#64748b";
                    }}
                  >
                    <X size={15} />
                  </button>
                </div>
              </div>

              {/* Scrollable Conversation List */}
              <div
                style={{
                  flex: 1,
                  overflowY: "auto",
                  padding: "14px 14px",
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                }}
              >
                {history.length === 0 ? (
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      alignItems: "center",
                      justifyContent: "center",
                      padding: "60px 20px",
                      textAlign: "center",
                      gap: 12,
                    }}
                  >
                    <div
                      style={{
                        width: 44,
                        height: 44,
                        borderRadius: "50%",
                        background: "#f8fafc",
                        border: "1px solid #e2e8f0",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        color: "#94a3b8",
                      }}
                    >
                      <MessageCircle size={20} />
                    </div>
                    <div>
                      <h3
                        style={{
                          margin: 0,
                          fontSize: "0.90rem",
                          fontWeight: 600,
                          color: "#1e293b",
                        }}
                      >
                        No conversations yet
                      </h3>
                      <p
                        style={{
                          margin: "4px 0 0",
                          fontSize: "0.76rem",
                          color: "#94a3b8",
                          lineHeight: 1.4,
                        }}
                      >
                        Start a new conversation with AIRA.
                      </p>
                    </div>
                  </div>
                ) : (
                  history.map((thread) => {
                    const isActive = chatId === thread.id;
                    return (
                      <div
                        key={thread.id}
                        onClick={() => openThread(thread.id)}
                        role="button"
                        tabIndex={0}
                        aria-label={`Open conversation: ${thread.title || "New Conversation"}`}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            openThread(thread.id);
                          }
                        }}
                        className="history-item-container"
                        style={{
                          position: "relative",
                          padding: "12px 14px",
                          borderRadius: 10,
                          cursor: "pointer",
                          background: isActive ? "rgba(59, 130, 246, 0.06)" : "#ffffff",
                          border: isActive
                            ? "1px solid rgba(59, 130, 246, 0.22)"
                            : "1px solid #f1f5f9",
                          boxShadow: isActive
                            ? "0 2px 6px rgba(59, 130, 246, 0.04)"
                            : "0 1px 2px rgba(15, 23, 42, 0.02)",
                          transition: "all 0.15s ease",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 10,
                        }}
                        onMouseEnter={(e) => {
                          if (!isActive) {
                            e.currentTarget.style.background = "#f8fafc";
                            e.currentTarget.style.borderColor = "#e2e8f0";
                          }
                        }}
                        onMouseLeave={(e) => {
                          if (!isActive) {
                            e.currentTarget.style.background = "#ffffff";
                            e.currentTarget.style.borderColor = "#f1f5f9";
                          }
                        }}
                      >
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <p
                            style={{
                              margin: 0,
                              fontSize: "0.86rem",
                              fontWeight: isActive ? 600 : 500,
                              color: isActive ? "#2563eb" : "#1e293b",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                              lineHeight: 1.35,
                            }}
                            title={thread.title || "New Conversation"}
                          >
                            {thread.title || "New Conversation"}
                          </p>
                          <div
                            style={{
                              marginTop: 4,
                              fontSize: "0.72rem",
                              color: isActive ? "#60a5fa" : "#94a3b8",
                              fontWeight: 450,
                            }}
                          >
                            <span>{formatChatTimestamp(thread.createdAt || thread.lastUpdated)}</span>
                          </div>
                        </div>

                        <button
                          onClick={(e) => deleteChatFromHistory(e, thread.id)}
                          className="delete-history-btn"
                          aria-label={`Delete conversation ${thread.title || "New Conversation"}`}
                          title="Delete conversation"
                          style={{
                            background: "transparent",
                            border: "none",
                            padding: 6,
                            borderRadius: 6,
                            cursor: "pointer",
                            color: "#94a3b8",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center",
                            flexShrink: 0,
                            transition: "all 0.15s ease",
                            opacity: 0,
                          }}
                          onMouseEnter={(e) => {
                            e.currentTarget.style.color = "#dc2626";
                            e.currentTarget.style.background = "#fee2e2";
                          }}
                          onMouseLeave={(e) => {
                            e.currentTarget.style.color = "#94a3b8";
                            e.currentTarget.style.background = "transparent";
                          }}
                        >
                          <Trash2 size={15} />
                        </button>
                      </div>
                    );
                  })
                )}
              </div>

              {/* Sticky Footer */}
              <div
                style={{
                  padding: "16px 20px",
                  borderTop: "1px solid #f1f5f9",
                  background: "#ffffff",
                  flexShrink: 0,
                }}
              >
                <button
                  onClick={() => {
                    setShowHistory(false);
                    handleStartNewConversation();
                  }}
                  aria-label="Start New Conversation"
                  style={{
                    width: "100%",
                    padding: "11px 16px",
                    borderRadius: 10,
                    background: "linear-gradient(135deg, #6a8cff, #3b82f6)",
                    color: "#ffffff",
                    border: "none",
                    fontSize: "0.86rem",
                    fontWeight: 600,
                    cursor: "pointer",
                    boxShadow: "0 4px 14px rgba(59, 130, 246, 0.25)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 8,
                    transition: "all 0.15s ease",
                  }}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.transform = "translateY(-1px)";
                    e.currentTarget.style.boxShadow = "0 6px 18px rgba(59, 130, 246, 0.32)";
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.transform = "translateY(0)";
                    e.currentTarget.style.boxShadow = "0 4px 14px rgba(59, 130, 246, 0.25)";
                  }}
                >
                  <Cpu size={16} />
                  <span>Start New Conversation</span>
                </button>
              </div>
            </motion.div>
          </>
        )}
      </AnimatePresence>

      {/* Global keyframes for smooth UI */}
      <style>{`
        @keyframes aira-pulse {
          0%, 100% { opacity: 1; transform: scale(1); }
          50%       { opacity: 0.4; transform: scale(0.7); }
        }
        @keyframes fade-in {
          from { opacity: 0; }
          to { opacity: 1; }
        }
        ::-webkit-scrollbar { width: 5px; }
        ::-webkit-scrollbar-track { background: transparent; }
        ::-webkit-scrollbar-thumb { background: rgba(0,0,0,0.08); border-radius: 10px; }
        ::-webkit-scrollbar-thumb:hover { background: rgba(0,0,0,0.15); }
        .history-item-container:hover .delete-history-btn { opacity: 1 !important; }
        .delete-history-btn:hover { background: #fee2e2 !important; border-radius: 6px; }

        @media (max-width: 768px) {
          .delete-history-btn {
            opacity: 0.65 !important;
          }
          .chat-panel {
            display: none !important;
          }
          .orb-container {
            transform: scale(1) !important;
            margin: 0 !important;
          }
          header {
            backdrop-filter: blur(12px) !important;
            background: rgba(255, 255, 255, 0.88) !important;
          }
          main {
            overflow-x: hidden !important;
            max-width: 100vw !important;
          }
        }
      `}</style>
    </div>
  );
}