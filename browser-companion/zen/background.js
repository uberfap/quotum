"use strict";

const NATIVE_HOST_NAME = "com.uberfap.quotum";
const EXTENSION_VERSION = "0.3.1";
const STORAGE_KEY_TOKEN = "pairing_token";
const STORAGE_KEY_OBSERVATIONS = "last_observations";
const RECONNECT_ALARM = "quotum-reconnect";
const KEEPALIVE_ALARM = "quotum-keepalive";
const BACKOFF_MS = [1000, 2000, 4000, 8000, 15000, 30000, 60000];

const state = {
  port: null,
  connectionState: "disconnected", // "disconnected" | "connecting" | "pairing_required" | "connected"
  pairingToken: null,
  pairingHint: null,
  hostStatus: null,
  lastError: null,
  reconnectAttempt: 0,
  reconnectTimer: null,
  lastObservations: {},
  pendingObservations: new Map()
};

function notifyPopup() {
  try {
    const result = browser.runtime.sendMessage({
      type: "status_update",
      status: getPublicStatus()
    });
    if (result && typeof result.catch === "function") {
      result.catch(() => {});
    }
  } catch (_) {
    // Popup is not open.
  }
}

function getPublicStatus() {
  return {
    connectionState: state.connectionState,
    pairingToken: state.pairingToken,
    pairingHint: state.pairingHint,
    hostStatus: state.hostStatus,
    lastError: state.lastError,
    lastObservations: state.lastObservations
  };
}

async function loadStoredState() {
  try {
    const stored = await browser.storage.local.get([
      STORAGE_KEY_TOKEN,
      STORAGE_KEY_OBSERVATIONS
    ]);
    if (typeof stored[STORAGE_KEY_TOKEN] === "string" && stored[STORAGE_KEY_TOKEN].trim()) {
      state.pairingToken = stored[STORAGE_KEY_TOKEN].trim();
    }
    if (stored[STORAGE_KEY_OBSERVATIONS] && typeof stored[STORAGE_KEY_OBSERVATIONS] === "object") {
      state.lastObservations = stored[STORAGE_KEY_OBSERVATIONS];
    }
  } catch (err) {
    state.lastError = String(err && err.message ? err.message : err);
  }
}

async function persistObservations() {
  try {
    await browser.storage.local.set({
      [STORAGE_KEY_OBSERVATIONS]: state.lastObservations
    });
  } catch (_) {
    // Storage write failure should not interrupt telemetry.
  }
}

async function persistPairingToken(token) {
  state.pairingToken = token && token.trim() ? token.trim() : null;
  try {
    if (state.pairingToken) {
      await browser.storage.local.set({ [STORAGE_KEY_TOKEN]: state.pairingToken });
    } else {
      await browser.storage.local.remove(STORAGE_KEY_TOKEN);
    }
  } catch (_) {
    // Ignore storage errors.
  }
}

function clearReconnectTimer() {
  if (state.reconnectTimer !== null) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }
  try {
    browser.alarms.clear(RECONNECT_ALARM);
  } catch (_) {
    // Ignore alarm errors.
  }
}

function scheduleReconnect() {
  if (state.port) return;
  clearReconnectTimer();
  const idx = Math.min(state.reconnectAttempt, BACKOFF_MS.length - 1);
  const delayMs = BACKOFF_MS[idx];
  state.reconnectAttempt += 1;

  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    connectNativeHost();
  }, delayMs);

  // Also schedule an alarm fallback in case the timer is throttled.
  try {
    browser.alarms.create(RECONNECT_ALARM, { when: Date.now() + Math.max(delayMs, 60000) });
  } catch (_) {
    // Ignore alarm errors.
  }
}

function sendHello() {
  if (!state.port) return;
  try {
    state.port.postMessage({
      type: "hello",
      version: EXTENSION_VERSION,
      pairing_token: state.pairingToken || null
    });
  } catch (err) {
    state.lastError = String(err && err.message ? err.message : err);
    disconnectPort();
    scheduleReconnect();
  }
}

function flushPendingObservations() {
  if (!state.port || state.connectionState !== "connected") return;
  if (state.pendingObservations.size === 0) return;

  const entries = Array.from(state.pendingObservations.entries());
  state.pendingObservations.clear();

  for (const [key, obs] of entries) {
    const payload = Object.assign({}, obs, {
      pairing_token: state.pairingToken || null
    });
    try {
      state.port.postMessage(payload);
    } catch (err) {
      state.pendingObservations.set(key, obs);
      state.lastError = String(err && err.message ? err.message : err);
      disconnectPort();
      scheduleReconnect();
      return;
    }
  }
}

function disconnectPort() {
  if (state.port) {
    try {
      state.port.disconnect();
    } catch (_) {
      // Ignore disconnect errors.
    }
    state.port = null;
  }
  state.connectionState = "disconnected";
  notifyPopup();
}

async function triggerGeminiRefresh() {
  let tabs = [];
  try {
    tabs = await browser.tabs.query({ url: "https://gemini.google.com/*" });
  } catch (_) {
    return 0;
  }
  let notified = 0;
  for (const tab of tabs) {
    if (typeof tab.id !== "number") continue;
    try {
      await browser.tabs.sendMessage(tab.id, { type: "fetch_quota" });
      notified += 1;
    } catch (_) {
      // Tab may still be loading or unloaded.
    }
  }
  return notified;
}

function handleNativeMessage(message) {
  if (!message || typeof message !== "object") return;

  if (message.type === "hello_ack") {
    state.reconnectAttempt = 0;
    state.lastError = null;
    state.pairingHint = typeof message.pairing_hint === "string" ? message.pairing_hint : null;
    state.hostStatus = typeof message.status === "string" ? message.status : null;

    if (typeof message.pairing_token === "string" && message.pairing_token.trim()) {
      persistPairingToken(message.pairing_token.trim());
    }

    if (message.paired === true) {
      state.connectionState = "connected";
      flushPendingObservations();
    } else {
      state.connectionState = "pairing_required";
    }
    notifyPopup();
    return;
  }

  if (message.type === "refresh_request") {
    // Only refresh Gemini tabs. Never send artificial prompts to Claude.
    triggerGeminiRefresh();
    return;
  }

  if (message.type === "error" && typeof message.message === "string") {
    state.lastError = message.message;
    notifyPopup();
  }
}

function connectNativeHost() {
  if (state.port) return;
  clearReconnectTimer();
  state.connectionState = "connecting";
  notifyPopup();

  let port;
  try {
    port = browser.runtime.connectNative(NATIVE_HOST_NAME);
  } catch (err) {
    state.port = null;
    state.connectionState = "disconnected";
    state.lastError = String(err && err.message ? err.message : err);
    notifyPopup();
    scheduleReconnect();
    return;
  }

  state.port = port;
  port.onMessage.addListener(handleNativeMessage);
  port.onDisconnect.addListener((disconnectedPort) => {
    const runtimeErr = browser.runtime.lastError;
    const portErr = disconnectedPort && disconnectedPort.error;
    state.lastError =
      (portErr && portErr.message) ||
      (runtimeErr && runtimeErr.message) ||
      "Native host disconnected";
    state.port = null;
    state.connectionState = "disconnected";
    notifyPopup();
    scheduleReconnect();
  });

  sendHello();
}

function normalizeObservation(raw, sender) {
  if (!raw || typeof raw !== "object") return null;
  if (raw.provider !== "gemini" && raw.provider !== "claude" && raw.provider !== "chatgpt-dot") {
    return null;
  }

  const containerId =
    sender && sender.tab && typeof sender.tab.cookieStoreId === "string" && sender.tab.cookieStoreId.trim()
      ? sender.tab.cookieStoreId.trim()
      : "firefox-default";

  const accountIndex =
    typeof raw.account_index === "number" && Number.isFinite(raw.account_index) && raw.account_index >= 0
      ? Math.floor(raw.account_index)
      : 0;

  let accountKey = null;
  if (raw.provider === "gemini") {
    accountKey =
      containerId !== "firefox-default"
        ? `${containerId}:u/${accountIndex}`
        : `u/${accountIndex}`;
  } else if (typeof raw.account_key === "string" && raw.account_key.trim()) {
    accountKey = raw.account_key.trim();
  } else {
    accountKey = `container:${containerId}`;
  }

  const windows = Array.isArray(raw.windows)
    ? raw.windows
        .filter((w) => w && typeof w === "object" && typeof w.window === "string")
        .map((w) => {
          const hasUsed = typeof w.used_fraction === "number" && Number.isFinite(w.used_fraction);
          const hasRemaining =
            typeof w.remaining_fraction === "number" && Number.isFinite(w.remaining_fraction);

          let used = null;
          let remaining = null;
          if (hasUsed) {
            used = Math.round(Math.max(0, Math.min(1, w.used_fraction)) * 1e6) / 1e6;
            remaining = hasRemaining
              ? Math.round(Math.max(0, Math.min(1, w.remaining_fraction)) * 1e6) / 1e6
              : Math.round(Math.max(0, Math.min(1, 1 - used)) * 1e6) / 1e6;
          } else if (hasRemaining) {
            remaining = Math.round(Math.max(0, Math.min(1, w.remaining_fraction)) * 1e6) / 1e6;
            used = Math.round(Math.max(0, Math.min(1, 1 - remaining)) * 1e6) / 1e6;
          } else if (raw.provider !== "chatgpt-dot") {
            used = 0;
            remaining = 1;
          }

          return {
            window: w.window,
            category: typeof w.category === "string" ? w.category : w.window,
            used_fraction: used,
            remaining_fraction: remaining,
            reset_at: typeof w.reset_at === "string" ? w.reset_at : null
          };
        })
    : [];

  const base = {
    type: "observation",
    pairing_token: state.pairingToken || null,
    provider: raw.provider,
    account_index: accountIndex,
    account_key: accountKey,
    container_id: containerId,
    account_hint: typeof raw.account_hint === "string" && raw.account_hint.trim() ? raw.account_hint.trim() : null,
    subscription_tier:
      typeof raw.subscription_tier === "string" && raw.subscription_tier.trim()
        ? raw.subscription_tier.trim()
        : null,
    observed_at: typeof raw.observed_at === "string" ? raw.observed_at : new Date().toISOString(),
    source: typeof raw.source === "string" ? raw.source : "zen-companion",
    windows
  };

  if (raw.provider === "claude") {
    base.stream_miss = Boolean(raw.stream_miss);
  }

  if (raw.provider === "chatgpt-dot" || typeof raw.exhausted === "boolean") {
    base.exhausted = Boolean(raw.exhausted);
  }

  return base;
}

function handleObservation(raw, sender) {
  const obs = normalizeObservation(raw, sender);
  if (!obs) return;

  const key = `${obs.provider}:${obs.account_key || obs.account_index}`;
  const storedSummary = Object.assign({}, obs);
  delete storedSummary.pairing_token;
  state.lastObservations[key] = storedSummary;
  persistObservations();
  notifyPopup();

  if (state.port && state.connectionState === "connected") {
    try {
      state.port.postMessage(obs);
      return;
    } catch (err) {
      state.lastError = String(err && err.message ? err.message : err);
      disconnectPort();
      scheduleReconnect();
    }
  }

  state.pendingObservations.set(key, obs);
  if (state.pendingObservations.size > 32) {
    const oldestKey = state.pendingObservations.keys().next().value;
    state.pendingObservations.delete(oldestKey);
  }

  if (!state.port) {
    connectNativeHost();
  }
}

browser.runtime.onMessage.addListener((message, sender) => {
  if (!message || typeof message !== "object") return undefined;

  if (message.type === "observation") {
    handleObservation(message, sender);
    return Promise.resolve({ ok: true });
  }

  if (message.type === "get_status") {
    return Promise.resolve(getPublicStatus());
  }

  if (message.type === "save_pairing") {
    return (async () => {
      await persistPairingToken(typeof message.pairing_token === "string" ? message.pairing_token : null);
      state.lastError = null;
      if (state.port) {
        sendHello();
      } else {
        state.reconnectAttempt = 0;
        connectNativeHost();
      }
      return getPublicStatus();
    })();
  }

  if (message.type === "reconnect") {
    state.reconnectAttempt = 0;
    state.lastError = null;
    if (state.port) {
      sendHello();
    } else {
      connectNativeHost();
    }
    return Promise.resolve(getPublicStatus());
  }

  if (message.type === "sync_gemini") {
    return (async () => {
      const tabsNotified = await triggerGeminiRefresh();
      return { tabsNotified };
    })();
  }

  return undefined;
});

browser.alarms.onAlarm.addListener((alarm) => {
  if (!alarm) return;
  if (alarm.name === RECONNECT_ALARM || alarm.name === KEEPALIVE_ALARM) {
    if (!state.port) {
      connectNativeHost();
    }
  }
});

(async function init() {
  await loadStoredState();
  try {
    browser.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 5 });
  } catch (_) {
    // Ignore alarm errors.
  }
  connectNativeHost();
})();
