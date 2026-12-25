"use strict";

// Main-world passive observer & quota fetcher for Gemini (multi-account /u/N).
// Reads only quota metadata from BardFrontendService.CheckGeminiQuota (qpEbW)
// or rendered percentages on /usage. Never reads chats or exports cookies.

(function initGeminiInjector() {
  if (window.__quotumGeminiInjected) return;
  window.__quotumGeminiInjected = true;

  const INJECTOR_SOURCE = "quotum-gemini-injector";
  const OBSERVER_SOURCE = "quotum-gemini-observer";
  const POLL_INTERVAL_MS = 5 * 60 * 1000;
  const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
  const origFetch = window.fetch.bind(window);

  let reqCounter = Math.floor(Math.random() * 900000) + 100000;
  let streamRefreshTimer = null;
  let inFlightQuotaCall = false;

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function round6(value) {
    return Math.round(value * 1e6) / 1e6;
  }

  function authIndex() {
    const match = location.pathname.match(/^\/u\/(\d+)(?=\/|$)/);
    return match ? Number(match[1]) : 0;
  }

  function authPrefix() {
    const match = location.pathname.match(/^\/u\/(\d+)(?=\/|$)/);
    return match ? `/u/${match[1]}` : "";
  }

  function isUsagePage() {
    return /(?:^|\/u\/\d+)\/usage(?:\/|$)/.test(location.pathname);
  }

  function extractAccountHint() {
    try {
      const selectors = [
        'a[aria-label*="Google Account"]',
        'button[aria-label*="Google Account"]',
        'a[aria-label*="@"]',
        'button[aria-label*="@"]'
      ];
      for (const sel of selectors) {
        const els = document.querySelectorAll(sel);
        for (const el of els) {
          const label = el.getAttribute("aria-label") || "";
          const parenEmail = label.match(/\(([^()\s@]+@[^()\s@]+\.[^()\s@]+)\)/);
          if (parenEmail) return parenEmail[1].trim();
          const plainEmail = label.match(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/);
          if (plainEmail) return plainEmail[1].trim();
        }
      }
    } catch (_) {
      // Ignore DOM access issues.
    }
    return null;
  }

  function extractSubscriptionTier() {
    try {
      const tierEl = document.querySelector(".mavatar-tier-label");
      if (tierEl && tierEl.textContent) {
        const text = tierEl.textContent.trim();
        if (text && text.length <= 32) return text;
      }
      const badgeEls = document.querySelectorAll('[data-test-id*="tier"], [class*="tier-label"]');
      for (const el of badgeEls) {
        const text = (el.textContent || "").trim();
        if (text && text.length <= 32 && /^(Ultra|Pro|Advanced|Plus|Free|AI\s+\w+)$/i.test(text)) {
          return text;
        }
      }
    } catch (_) {
      // Ignore DOM access issues.
    }
    return null;
  }

  function emitObservation(windows, source) {
    if (!Array.isArray(windows) || windows.length === 0) return;
    const payload = {
      type: "observation",
      provider: "gemini",
      account_index: authIndex(),
      account_hint: extractAccountHint(),
      subscription_tier: extractSubscriptionTier(),
      observed_at: new Date().toISOString(),
      source,
      windows
    };
    window.postMessage(
      { source: INJECTOR_SOURCE, type: "observation", payload },
      window.location.origin
    );
  }

  function parseResetTimestamp(tuple) {
    if (!Array.isArray(tuple) || typeof tuple[0] !== "number" || !Number.isFinite(tuple[0])) {
      return { epochMs: null, iso: null };
    }
    const sec = tuple[0];
    if (sec <= 0) return { epochMs: null, iso: null };
    const nanos = typeof tuple[1] === "number" && Number.isFinite(tuple[1]) ? tuple[1] : 0;
    const epochMs = Math.round(sec * 1000 + nanos / 1e6);
    const date = new Date(epochMs);
    if (Number.isNaN(date.getTime())) return { epochMs: null, iso: null };
    return { epochMs, iso: date.toISOString() };
  }

  function collectQuotaRows(node, out, depth) {
    if (!Array.isArray(node) || depth > 8) return;

    // Row format: [[mode, action, ?], unit, percentUsed, [resetEpochSec, nanos], remaining, limit]
    if (
      node.length >= 4 &&
      Array.isArray(node[0]) &&
      node[0].length >= 2 &&
      typeof node[0][0] === "number" &&
      typeof node[0][1] === "number" &&
      typeof node[1] === "number" &&
      typeof node[2] === "number"
    ) {
      out.push(node);
      return;
    }

    for (let i = 0; i < node.length; i += 1) {
      if (Array.isArray(node[i])) {
        collectQuotaRows(node[i], out, depth + 1);
      }
    }
  }

  function parseQpEbWPayload(innerJsonText) {
    let parsed;
    try {
      parsed = JSON.parse(innerJsonText);
    } catch (_) {
      return [];
    }

    const rows = [];
    collectQuotaRows(parsed, rows, 0);
    if (rows.length === 0) return [];

    const nowMs = Date.now();
    const byWindow = new Map();

    for (const row of rows) {
      const action = row[0][1];
      if (action !== 2) continue; // Compute usage meter only

      const unit = row[1];
      const percentUsed = row[2];
      if (!Number.isFinite(percentUsed)) continue;

      const { epochMs, iso } = parseResetTimestamp(row[3]);
      const msUntilReset = epochMs !== null ? epochMs - nowMs : null;

      let windowId;
      let category;
      if (msUntilReset !== null && msUntilReset > SIX_HOURS_MS) {
        windowId = "weekly";
        category = "Weekly";
      } else if (msUntilReset !== null && msUntilReset <= SIX_HOURS_MS) {
        windowId = "5h";
        category = "Current";
      } else if (unit === 2) {
        windowId = "weekly";
        category = "Weekly";
      } else {
        windowId = "5h";
        category = "Current";
      }

      const used = round6(clamp(percentUsed / 100, 0, 1));
      const remaining = round6(clamp(1 - used, 0, 1));
      const entry = {
        window: windowId,
        category,
        used_fraction: used,
        remaining_fraction: remaining,
        reset_at: iso
      };

      const existing = byWindow.get(windowId);
      if (!existing || entry.used_fraction > existing.used_fraction) {
        byWindow.set(windowId, entry);
      }
    }

    const ordered = [];
    if (byWindow.has("5h")) ordered.push(byWindow.get("5h"));
    if (byWindow.has("weekly")) ordered.push(byWindow.get("weekly"));
    return ordered;
  }

  function parseBatchExecuteResponse(text) {
    if (typeof text !== "string" || !text.includes("qpEbW")) return [];

    const cleaned = text.replace(/^\)\]\}'\s*/, "");
    const lines = cleaned.split(/\r?\n/);

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("[")) continue;
      let outer;
      try {
        outer = JSON.parse(trimmed);
      } catch (_) {
        continue;
      }
      if (!Array.isArray(outer)) continue;

      for (const item of outer) {
        if (
          Array.isArray(item) &&
          item[0] === "wrb.fr" &&
          item[1] === "qpEbW" &&
          typeof item[2] === "string"
        ) {
          const windows = parseQpEbWPayload(item[2]);
          if (windows.length > 0) return windows;
        }
      }
    }
    return [];
  }

  function parseUsagePageDom() {
    if (!isUsagePage()) return [];
    const text = document.body ? document.body.innerText || "" : "";
    if (!text) return [];

    const windows = [];
    const shortMatch = text.match(/(?:5[\s-]?hour|current|session)[^\d%]{0,40}(\d{1,3}(?:\.\d+)?)\s*%/i);
    if (shortMatch) {
      const pct = Number(shortMatch[1]);
      if (Number.isFinite(pct) && pct >= 0 && pct <= 100) {
        const used = round6(clamp(pct / 100, 0, 1));
        windows.push({
          window: "5h",
          category: "Current",
          used_fraction: used,
          remaining_fraction: round6(clamp(1 - used, 0, 1)),
          reset_at: null
        });
      }
    }

    const weeklyMatch = text.match(/(?:weekly|7[\s-]?day|week)[^\d%]{0,40}(\d{1,3}(?:\.\d+)?)\s*%/i);
    if (weeklyMatch) {
      const pct = Number(weeklyMatch[1]);
      if (Number.isFinite(pct) && pct >= 0 && pct <= 100) {
        const used = round6(clamp(pct / 100, 0, 1));
        windows.push({
          window: "weekly",
          category: "Weekly",
          used_fraction: used,
          remaining_fraction: round6(clamp(1 - used, 0, 1)),
          reset_at: null
        });
      }
    }

    return windows;
  }

  async function callQuota() {
    if (inFlightQuotaCall) return;
    inFlightQuotaCall = true;
    try {
      const wiz = window.WIZ_global_data;
      const at = wiz && typeof wiz.SNlM0e === "string" ? wiz.SNlM0e : null;
      const bl = wiz && typeof wiz.cfb2h === "string" ? wiz.cfb2h : "";
      const fsid = wiz && typeof wiz.FdrFJe === "string" ? wiz.FdrFJe : "";

      if (at) {
        reqCounter += 100000;
        const params = new URLSearchParams();
        params.set("rpcids", "qpEbW");
        params.set("source-path", location.pathname || "/");
        if (bl) params.set("bl", bl);
        if (fsid) params.set("f.sid", fsid);
        params.set("hl", document.documentElement.lang || "en");
        params.set("_reqid", String(reqCounter));
        params.set("rt", "c");

        const url = `${authPrefix()}/_/BardChatUi/data/batchexecute?${params.toString()}`;
        const fReq = JSON.stringify([[["qpEbW", JSON.stringify([[[1, 2]]]), null, "generic"]]]);
        const body = `f.req=${encodeURIComponent(fReq)}&at=${encodeURIComponent(at)}&`;

        const res = await origFetch(url, {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
            "x-same-domain": "1"
          },
          body
        });

        if (res.ok) {
          const text = await res.text();
          const windows = parseBatchExecuteResponse(text);
          if (windows.length > 0) {
            emitObservation(windows, "zen-companion:qpEbW");
            return;
          }
        }
      }

      if (isUsagePage()) {
        const domWindows = parseUsagePageDom();
        if (domWindows.length > 0) {
          emitObservation(domWindows, "zen-companion:usage-dom");
        }
      }
    } catch (_) {
      if (isUsagePage()) {
        const domWindows = parseUsagePageDom();
        if (domWindows.length > 0) {
          emitObservation(domWindows, "zen-companion:usage-dom");
        }
      }
    } finally {
      inFlightQuotaCall = false;
    }
  }

  function scheduleStreamRefresh() {
    if (streamRefreshTimer !== null) {
      clearTimeout(streamRefreshTimer);
    }
    streamRefreshTimer = setTimeout(() => {
      streamRefreshTimer = null;
      callQuota();
    }, 1500);
  }

  function extractRequestUrl(input) {
    if (typeof input === "string") return input;
    if (input instanceof URL) return input.href;
    if (input && typeof input.url === "string") return input.url;
    return "";
  }

  window.fetch = function wrappedFetch(input, init) {
    const urlStr = extractRequestUrl(input);
    const bodyStr = init && typeof init.body === "string" ? init.body : "";
    const isBatchQpEbW =
      urlStr.includes("/batchexecute") &&
      (urlStr.includes("qpEbW") || bodyStr.includes("qpEbW"));
    const isStreamGenerate = urlStr.includes("StreamGenerate");

    const promise = origFetch.apply(this, arguments);

    if (isBatchQpEbW) {
      promise
        .then((res) => {
          if (!res || !res.ok) return;
          return res
            .clone()
            .text()
            .then((text) => {
              const windows = parseBatchExecuteResponse(text);
              if (windows.length > 0) {
                emitObservation(windows, "zen-companion:qpEbW");
              }
            });
        })
        .catch(() => {});
    } else if (isStreamGenerate) {
      promise
        .then((res) => {
          if (!res || !res.ok) return;
          return res
            .clone()
            .text()
            .then(() => {
              scheduleStreamRefresh();
            });
        })
        .catch(() => {});
    }

    return promise;
  };

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    if (event.origin !== window.location.origin) return;
    const data = event.data;
    if (!data || data.source !== OBSERVER_SOURCE || data.type !== "fetch_quota") return;
    callQuota();
  });

  function waitForWizAndPoll() {
    let attempts = 0;
    const maxAttempts = 40; // 20 seconds
    const check = () => {
      attempts += 1;
      if (window.WIZ_global_data && typeof window.WIZ_global_data.SNlM0e === "string") {
        callQuota();
        return;
      }
      if (attempts < maxAttempts) {
        setTimeout(check, 500);
      } else if (isUsagePage()) {
        callQuota();
      }
    };
    check();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", waitForWizAndPoll, { once: true });
  } else {
    waitForWizAndPoll();
  }

  setInterval(callQuota, POLL_INTERVAL_MS);
})();
