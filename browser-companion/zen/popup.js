"use strict";

(function initPopup() {
  const statusPill = document.getElementById("status-pill");
  const statusText = document.getElementById("status-text");
  const pairingInput = document.getElementById("pairing-token");
  const savePairingBtn = document.getElementById("save-pairing");
  const pairingHintEl = document.getElementById("pairing-hint");
  const observationsEl = document.getElementById("observations");
  const syncGeminiBtn = document.getElementById("sync-gemini");
  const reconnectBtn = document.getElementById("reconnect");
  const feedbackEl = document.getElementById("feedback");

  const STATE_LABELS = {
    connected: "Connected",
    connecting: "Connecting",
    pairing_required: "Pairing required",
    disconnected: "Disconnected"
  };

  function formatRelativeTime(iso) {
    if (!iso) return "";
    const ts = Date.parse(iso);
    if (Number.isNaN(ts)) return "";
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 60) return `${diffSec}s ago`;
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}h ago`;
    return `${Math.floor(diffHr / 24)}d ago`;
  }

  function formatPct(fraction) {
    if (typeof fraction !== "number" || !Number.isFinite(fraction)) return "--";
    return `${Math.round(fraction * 100)}%`;
  }

  function renderObservations(lastObservations) {
    observationsEl.textContent = "";
    const entries = Object.values(lastObservations || {});
    if (entries.length === 0) {
      const empty = document.createElement("p");
      empty.className = "hint";
      empty.textContent = "No observations yet. Open Gemini or Claude Free.";
      observationsEl.appendChild(empty);
      return;
    }

    entries.sort((a, b) => {
      if (a.provider !== b.provider) return a.provider === "gemini" ? -1 : 1;
      return (a.account_index || 0) - (b.account_index || 0);
    });

    for (const obs of entries) {
      const item = document.createElement("div");
      item.className = "obs-item";

      const head = document.createElement("div");
      head.className = "obs-head";

      const title = document.createElement("span");
      title.className = "obs-title";
      if (obs.provider === "gemini") {
        const acct = `/u/${obs.account_index || 0}`;
        const label = obs.account_hint ? `${acct} · ${obs.account_hint}` : `Gemini ${acct}`;
        title.textContent = obs.subscription_tier ? `${label} (${obs.subscription_tier})` : label;
      } else {
        title.textContent = obs.subscription_tier ? `Claude (${obs.subscription_tier})` : "Claude Free";
      }

      const meta = document.createElement("span");
      meta.className = "obs-meta";
      meta.textContent = formatRelativeTime(obs.observed_at);

      head.appendChild(title);
      head.appendChild(meta);
      item.appendChild(head);

      const windows = Array.isArray(obs.windows) ? obs.windows : [];
      if (windows.length > 0) {
        const metrics = document.createElement("div");
        metrics.className = "metrics";
        for (const w of windows) {
          const span = document.createElement("span");
          const lbl = document.createElement("span");
          lbl.className = "metric-label";
          lbl.textContent = w.window === "5h" ? "5h" : "7d";
          span.appendChild(lbl);
          span.appendChild(document.createTextNode(formatPct(w.used_fraction)));
          metrics.appendChild(span);
        }
        item.appendChild(metrics);
      } else if (obs.provider === "claude" && obs.stream_miss) {
        const miss = document.createElement("p");
        miss.className = "hint";
        miss.textContent = "Chat stream observed (no limit metadata returned)";
        item.appendChild(miss);
      }

      observationsEl.appendChild(item);
    }
  }

  function renderStatus(status) {
    if (!status) return;
    const state = status.connectionState || "disconnected";
    statusPill.dataset.state = state;
    statusText.textContent = STATE_LABELS[state] || "Disconnected";

    if (document.activeElement !== pairingInput && typeof status.pairingToken === "string") {
      pairingInput.value = status.pairingToken;
    }

    if (status.pairingHint) {
      pairingHintEl.textContent = status.pairingHint;
    } else if (status.lastError && state === "disconnected") {
      pairingHintEl.textContent = status.lastError;
    } else if (status.hostStatus) {
      pairingHintEl.textContent = status.hostStatus;
    } else {
      pairingHintEl.textContent = "Connects locally via com.uberfap.quotum native host.";
    }

    renderObservations(status.lastObservations);
  }

  function setFeedback(text) {
    feedbackEl.textContent = text;
    if (text) {
      setTimeout(() => {
        if (feedbackEl.textContent === text) {
          feedbackEl.textContent = "";
        }
      }, 4000);
    }
  }

  savePairingBtn.addEventListener("click", async () => {
    savePairingBtn.disabled = true;
    try {
      const res = await browser.runtime.sendMessage({
        type: "save_pairing",
        pairing_token: pairingInput.value.trim()
      });
      renderStatus(res);
      setFeedback("Pairing handshake sent.");
    } catch (err) {
      setFeedback(String(err && err.message ? err.message : err));
    } finally {
      savePairingBtn.disabled = false;
    }
  });

  syncGeminiBtn.addEventListener("click", async () => {
    syncGeminiBtn.disabled = true;
    try {
      const res = await browser.runtime.sendMessage({ type: "sync_gemini" });
      const count = res && typeof res.tabsNotified === "number" ? res.tabsNotified : 0;
      setFeedback(
        count > 0
          ? `Requested quota sync on ${count} Gemini tab${count === 1 ? "" : "s"}.`
          : "No open Gemini tabs found."
      );
    } catch (err) {
      setFeedback(String(err && err.message ? err.message : err));
    } finally {
      syncGeminiBtn.disabled = false;
    }
  });

  reconnectBtn.addEventListener("click", async () => {
    reconnectBtn.disabled = true;
    try {
      const res = await browser.runtime.sendMessage({ type: "reconnect" });
      renderStatus(res);
      setFeedback("Reconnecting to native host...");
    } catch (err) {
      setFeedback(String(err && err.message ? err.message : err));
    } finally {
      reconnectBtn.disabled = false;
    }
  });

  browser.runtime.onMessage.addListener((message) => {
    if (message && message.type === "status_update" && message.status) {
      renderStatus(message.status);
    }
  });

  browser.runtime
    .sendMessage({ type: "get_status" })
    .then(renderStatus)
    .catch((err) => {
      setFeedback(String(err && err.message ? err.message : err));
    });
})();
