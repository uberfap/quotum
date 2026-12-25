"use strict";

// Main-world passive observer for OpenAI ChatGPT Dot daily allowance metadata.
// Passively observes only Dot/usage-related fetch responses and rendered limit
// notices on /dots. Never modifies requests, never sends artificial tasks or
// prompts, never fabricates percentages or reset times, and never reads or
// stores conversation content.

(function initDotInjector() {
  if (window.__quotumDotInjected) return;
  window.__quotumDotInjected = true;

  const INJECTOR_SOURCE = "quotum-dot-injector";
  const origFetch = window.fetch.bind(window);
  const DOM_DEBOUNCE_MS = 500;

  const SKIP_JSON_KEYS = new Set([
    "messages",
    "message",
    "content",
    "parts",
    "prompt",
    "prompts",
    "conversation",
    "conversations",
    "turns",
    "history",
    "transcript",
    "html",
    "markdown"
  ]);

  let domDebounceTimer = null;
  let lastDomSignature = null;

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function round6(value) {
    return Math.round(value * 1e6) / 1e6;
  }

  function normalizeFraction(raw) {
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null;
    if (raw <= 1) return round6(clamp(raw, 0, 1));
    if (raw <= 100) return round6(clamp(raw / 100, 0, 1));
    return null;
  }

  function normalizePercent(raw) {
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > 100) return null;
    return round6(clamp(raw / 100, 0, 1));
  }

  function normalizeResetTimestamp(raw) {
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
      const ms = raw > 1e12 ? raw : raw * 1000;
      const d = new Date(ms);
      return Number.isNaN(d.getTime()) ? null : d.toISOString();
    }
    if (typeof raw === "string" && raw.trim()) {
      const trimmed = raw.trim();
      if (/^\d{10,13}$/.test(trimmed)) {
        const num = Number(trimmed);
        const ms = num > 1e12 ? num : num * 1000;
        const d = new Date(ms);
        return Number.isNaN(d.getTime()) ? null : d.toISOString();
      }
      const d = new Date(trimmed);
      return Number.isNaN(d.getTime()) ? null : d.toISOString();
    }
    if (raw && typeof raw === "object" && typeof raw.seconds === "number" && Number.isFinite(raw.seconds)) {
      const d = new Date(raw.seconds * 1000);
      return Number.isNaN(d.getTime()) ? null : d.toISOString();
    }
    return null;
  }

  // Strict date/time parser matching gemini-injector.js.
  // Never fabricates midnight or guesses missing dates/times.
  function parseResetText(sectionText) {
    if (!sectionText) return null;
    const now = new Date();

    // e.g. "Resets December 26 at 13:00" / "Available again Dec 26, 2026 at 1:00 PM" / "Back on Dec 26, 13:00"
    const monthDayTime = sectionText.match(
      /(?:resets?|available\s+again|back|resting\s+until)\s+(?:on\s+|at\s+)?([A-Za-z]{3,9})\s+(\d{1,2})(?:,?\s*(\d{4}))?(?:\s+at|\s*,)?\s+(\d{1,2}):(\d{2})(?:\s*(AM|PM))?/i
    );
    if (monthDayTime) {
      const monthStr = monthDayTime[1];
      const day = Number(monthDayTime[2]);
      const year = monthDayTime[3] ? Number(monthDayTime[3]) : now.getFullYear();
      let hour = Number(monthDayTime[4]);
      const minute = Number(monthDayTime[5]);
      const ampm = monthDayTime[6] ? monthDayTime[6].toUpperCase() : null;
      if (ampm === "PM" && hour < 12) hour += 12;
      if (ampm === "AM" && hour === 12) hour = 0;
      const d = new Date(
        `${monthStr} ${day}, ${year} ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00`
      );
      if (!Number.isNaN(d.getTime())) {
        if (!monthDayTime[3] && d.getTime() < now.getTime() - 24 * 60 * 60 * 1000) {
          d.setFullYear(d.getFullYear() + 1);
        }
        return d.toISOString();
      }
    }

    // e.g. "Resets at 14:00" / "Available again at 2:30 PM" / "Back at 9:00 AM" / "Resets tomorrow at 9:00 AM"
    const timeOnly = sectionText.match(
      /(?:resets?|available\s+again|back|resting\s+until)\s+(tomorrow\s+)?(?:at\s+)?(\d{1,2}):(\d{2})(?:\s*(AM|PM))?/i
    );
    if (timeOnly) {
      const isTomorrow = Boolean(timeOnly[1]);
      let hour = Number(timeOnly[2]);
      const minute = Number(timeOnly[3]);
      const ampm = timeOnly[4] ? timeOnly[4].toUpperCase() : null;
      if (ampm === "PM" && hour < 12) hour += 12;
      if (ampm === "AM" && hour === 12) hour = 0;
      const d = new Date(now);
      d.setHours(hour, minute, 0, 0);
      if (isTomorrow || d.getTime() <= now.getTime()) {
        d.setDate(d.getDate() + 1);
      }
      return d.toISOString();
    }

    // e.g. "Resets in 4h 30m" / "Available again in 2d 5h" / "Back in 45m"
    const rel = sectionText.match(
      /(?:resets?|available\s+again|back)\s+in\s+(?:(\d+)\s*d(?:ays?)?)?\s*(?:(\d+)\s*h(?:ours?|rs?)?)?\s*(?:(\d+)\s*m(?:in(?:utes?)?)?)?/i
    );
    if (rel && (rel[1] || rel[2] || rel[3])) {
      const ms =
        (Number(rel[1] || 0) * 86400 +
          Number(rel[2] || 0) * 3600 +
          Number(rel[3] || 0) * 60) *
        1000;
      if (ms > 0) return new Date(now.getTime() + ms).toISOString();
    }

    return null;
  }

  function extractAccountHint() {
    try {
      const selectors = [
        'button[data-testid="profile-button"]',
        'button[aria-label*="@"]',
        'a[aria-label*="@"]',
        'button[aria-label*="Account"]',
        'button[aria-label*="Profile"]'
      ];
      for (const sel of selectors) {
        const els = document.querySelectorAll(sel);
        for (const el of els) {
          const label = (el.getAttribute("aria-label") || "").trim();
          const labelEmail = label.match(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/);
          if (labelEmail) return labelEmail[1].trim();
          const text = (el.textContent || "").trim();
          const textEmail = text.match(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/);
          if (textEmail) return textEmail[1].trim();
        }
      }
    } catch (_) {
      // Ignore DOM access issues.
    }
    return null;
  }

  function emitObservation(opts) {
    const accountHint = extractAccountHint();
    const usedFraction =
      typeof opts.usedFraction === "number" && Number.isFinite(opts.usedFraction)
        ? round6(clamp(opts.usedFraction, 0, 1))
        : null;
    const remainingFraction =
      typeof opts.remainingFraction === "number" && Number.isFinite(opts.remainingFraction)
        ? round6(clamp(opts.remainingFraction, 0, 1))
        : usedFraction !== null
          ? round6(clamp(1 - usedFraction, 0, 1))
          : null;

    const payload = {
      type: "observation",
      provider: "chatgpt-dot",
      account_index: 0,
      account_key: accountHint ? `email:${accountHint.toLowerCase()}` : null,
      account_hint: accountHint,
      subscription_tier: null,
      exhausted: Boolean(opts.exhausted),
      observed_at: new Date().toISOString(),
      source: opts.source || "zen-companion:dot",
      windows: [
        {
          window: "daily",
          category: "Dot daily",
          used_fraction: usedFraction,
          remaining_fraction: remainingFraction,
          reset_at: opts.resetAt || null
        }
      ]
    };

    window.postMessage(
      { source: INJECTOR_SOURCE, type: "observation", payload },
      window.location.origin
    );
  }

  function isTargetDotUrl(input) {
    try {
      const raw =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input && typeof input.url === "string"
              ? input.url
              : "";
      if (!raw) return false;
      const url = new URL(raw, window.location.origin);
      if (url.origin !== window.location.origin) return false;
      const pathAndQuery = `${url.pathname}${url.search}`.toLowerCase();
      if (
        url.pathname.startsWith("/backend-api/dots") ||
        url.pathname.startsWith("/backend-api/wham") ||
        url.pathname.startsWith("/backend-api/agent")
      ) {
        return true;
      }
      if (
        pathAndQuery.includes("dot") &&
        (pathAndQuery.includes("limit") ||
          pathAndQuery.includes("usage") ||
          pathAndQuery.includes("status"))
      ) {
        return true;
      }
      return false;
    } catch (_) {
      return false;
    }
  }

  function extractDotQuotaFromJson(root) {
    let usedFraction = null;
    let remainingFraction = null;
    let exhausted = null;
    let resetAt = null;
    let foundSignal = false;

    function walk(node, depth) {
      if (!node || typeof node !== "object" || depth > 10) return;
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length && i < 64; i += 1) {
          walk(node[i], depth + 1);
        }
        return;
      }

      // Used percentage / utilization fields
      const pctUsedRaw =
        node.percentage_used !== undefined
          ? node.percentage_used
          : node.used_percent !== undefined
            ? node.used_percent
            : node.percent_used;
      if (pctUsedRaw !== undefined && usedFraction === null) {
        const parsed = normalizePercent(pctUsedRaw);
        if (parsed !== null) {
          usedFraction = parsed;
          remainingFraction = round6(clamp(1 - parsed, 0, 1));
          foundSignal = true;
        }
      }

      if (typeof node.utilization === "number" && usedFraction === null) {
        const parsed = normalizeFraction(node.utilization);
        if (parsed !== null) {
          usedFraction = parsed;
          remainingFraction = round6(clamp(1 - parsed, 0, 1));
          foundSignal = true;
        }
      }

      const pctRemRaw =
        node.remaining_percent !== undefined
          ? node.remaining_percent
          : node.percentage_remaining !== undefined
            ? node.percentage_remaining
            : node.percent_remaining;
      if (pctRemRaw !== undefined && remainingFraction === null) {
        const parsed = normalizePercent(pctRemRaw);
        if (parsed !== null) {
          remainingFraction = parsed;
          if (usedFraction === null) {
            usedFraction = round6(clamp(1 - parsed, 0, 1));
          }
          foundSignal = true;
        }
      }

      // Exhausted / resting flags
      if (
        node.limit_reached === true ||
        node.is_resting === true ||
        node.resting === true ||
        node.exhausted === true ||
        node.allowed === false
      ) {
        exhausted = true;
        foundSignal = true;
      } else if (
        exhausted === null &&
        (node.limit_reached === false ||
          node.is_resting === false ||
          node.resting === false ||
          node.exhausted === false ||
          node.allowed === true)
      ) {
        exhausted = false;
        foundSignal = true;
      }

      if (typeof node.status === "string") {
        const st = node.status.toLowerCase();
        if (st === "resting" || st === "exhausted" || st === "limit_reached") {
          exhausted = true;
          foundSignal = true;
        }
      }

      // Reset timestamp fields
      if (resetAt === null) {
        const resetCandidates = [
          node.reset_at,
          node.resets_at,
          node.available_at,
          node.window_refreshes_at,
          node.next_reset_at,
          node.resetAt,
          node.resetsAt,
          node.availableAt,
          node.windowRefreshesAt,
          node.nextResetAt
        ];
        for (const cand of resetCandidates) {
          if (cand !== undefined && cand !== null) {
            const iso = normalizeResetTimestamp(cand);
            if (iso) {
              resetAt = iso;
              foundSignal = true;
              break;
            }
          }
        }
      }

      const keys = Object.keys(node);
      for (let i = 0; i < keys.length; i += 1) {
        const k = keys[i];
        if (SKIP_JSON_KEYS.has(k.toLowerCase())) continue;
        const val = node[k];
        if (val && typeof val === "object") {
          walk(val, depth + 1);
        }
      }
    }

    walk(root, 0);

    if (!foundSignal) return null;
    return {
      usedFraction,
      remainingFraction,
      exhausted: Boolean(exhausted),
      resetAt
    };
  }

  async function inspectDotJsonResponse(res) {
    try {
      const ct = (res.headers.get("content-type") || "").toLowerCase();
      if (!ct.includes("application/json")) return;
      const text = await res.text();
      if (!text || text.length > 512 * 1024) return;
      const parsed = JSON.parse(text);
      const extracted = extractDotQuotaFromJson(parsed);
      if (!extracted) return;
      emitObservation({
        usedFraction: extracted.usedFraction,
        remainingFraction: extracted.remainingFraction,
        exhausted: extracted.exhausted,
        resetAt: extracted.resetAt,
        source: "zen-companion:dot-api"
      });
    } catch (_) {
      // Ignore non-JSON or unrelated responses.
    }
  }

  window.fetch = function wrappedDotFetch(input) {
    const shouldInspect = isTargetDotUrl(input);
    const promise = origFetch.apply(this, arguments);

    if (shouldInspect) {
      promise
        .then((res) => {
          if (!res) return;
          return inspectDotJsonResponse(res.clone());
        })
        .catch(() => {});
    }

    return promise;
  };

  function isDotsPage() {
    return location.pathname.startsWith("/dots");
  }

  function scanDotsDom() {
    if (!isDotsPage()) return;
    const body = document.body;
    if (!body) return;
    const text = body.innerText || "";
    if (!text || text.trim().length < 20) return;

    const lower = text.toLowerCase();
    const anchorIdx = lower.search(
      /(?:your\s+dot\s+is\s+resting|dot\s+is\s+resting|daily\s+allowance|daily\s+limit|resting\s+until)/
    );

    if (anchorIdx >= 0) {
      const start = Math.max(0, anchorIdx - 80);
      const end = Math.min(text.length, anchorIdx + 360);
      const slice = text.slice(start, end);
      const sliceLower = slice.toLowerCase();

      const isExhausted =
        /your\s+dot\s+is\s+resting|dot\s+is\s+resting|reached\s+your\s+daily|daily\s+(?:limit|allowance)\s+(?:reached|used|exhausted)|out\s+of\s+daily\s+allowance|resting\s+until/.test(
          sliceLower
        );
      const resetAt = parseResetText(slice);

      if (isExhausted || resetAt) {
        const signature = `limit|${isExhausted}|${resetAt || ""}`;
        if (signature === lastDomSignature) return;
        lastDomSignature = signature;

        emitObservation({
          usedFraction: null,
          remainingFraction: null,
          exhausted: isExhausted,
          resetAt,
          source: "zen-companion:dot-dom"
        });
        return;
      }
    }

    // Page loaded at /dots with no active resting/limit notice: report Dot available
    if (lastDomSignature === "available") return;
    lastDomSignature = "available";
    emitObservation({
      usedFraction: null,
      remainingFraction: null,
      exhausted: false,
      resetAt: null,
      source: "zen-companion:dot-page"
    });
  }

  function scheduleDomScan() {
    if (!isDotsPage()) return;
    if (domDebounceTimer !== null) {
      clearTimeout(domDebounceTimer);
    }
    domDebounceTimer = setTimeout(() => {
      domDebounceTimer = null;
      scanDotsDom();
    }, DOM_DEBOUNCE_MS);
  }

  function startDomObserver() {
    if (!document.body) return;
    const observer = new MutationObserver(() => {
      scheduleDomScan();
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true
    });
    scheduleDomScan();
  }

  // Handle SPA route transitions to /dots
  const origPushState = history.pushState;
  const origReplaceState = history.replaceState;
  history.pushState = function wrappedPushState() {
    const ret = origPushState.apply(this, arguments);
    scheduleDomScan();
    return ret;
  };
  history.replaceState = function wrappedReplaceState() {
    const ret = origReplaceState.apply(this, arguments);
    scheduleDomScan();
    return ret;
  };
  window.addEventListener("popstate", scheduleDomScan);

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", startDomObserver, { once: true });
  } else {
    startDomObserver();
  }
})();
