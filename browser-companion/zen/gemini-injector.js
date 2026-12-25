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

    // Row format: [[mode, action, ?], unit, percentUsed (may be null when 0%), [resetEpochSec, nanos], remaining, limit]
    if (
      node.length >= 4 &&
      Array.isArray(node[0]) &&
      node[0].length >= 2 &&
      typeof node[0][0] === "number" &&
      typeof node[0][1] === "number" &&
      (node[1] === null || typeof node[1] === "number") &&
      (node[2] === null || typeof node[2] === "number")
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

      const unit = nodeUnit(row[1]);
      const percentUsed = row[2] === null ? 0 : Number(row[2]);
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

  function nodeUnit(v) {
    return typeof v === "number" && Number.isFinite(v) ? v : null;
  }

  function parseGraphqlUsageResponse(text) {
    if (typeof text !== "string" || (!text.includes("GXU_FIVE_HOURLY") && !text.includes("GXU_WEEKLY"))) {
      return [];
    }
    let parsed;
    try {
      parsed = JSON.parse(text.replace(/^\)\]\}'\s*/, ""));
    } catch (_) {
      return [];
    }
    const byWindow = new Map();
    function walk(obj, depth) {
      if (!obj || typeof obj !== "object" || depth > 12) return;
      if (Array.isArray(obj)) {
        for (const item of obj) walk(item, depth + 1);
        return;
      }
      const pool = obj.budgetPoolType || obj.budget_pool_type || obj.poolType || obj.type;
      if (pool === "GXU_FIVE_HOURLY" || pool === "GXU_WEEKLY") {
        const pctRaw = obj.percentageUsed ?? obj.pctUsed ?? obj.pct_used ?? obj.percentUsed ?? 0;
        const pct = Number(pctRaw);
        const resetRaw =
          obj.windowRefreshesAt ||
          obj.window_refreshes_at ||
          (obj.gxu && (obj.gxu.windowRefreshesAt || obj.gxu.window_refreshes_at)) ||
          null;
        let iso = null;
        if (typeof resetRaw === "string") {
          const d = new Date(resetRaw);
          if (!Number.isNaN(d.getTime())) iso = d.toISOString();
        } else if (typeof resetRaw === "number" && resetRaw > 0) {
          const d = new Date(resetRaw > 1e12 ? resetRaw : resetRaw * 1000);
          if (!Number.isNaN(d.getTime())) iso = d.toISOString();
        } else if (resetRaw && typeof resetRaw === "object" && typeof resetRaw.seconds === "number") {
          const d = new Date(resetRaw.seconds * 1000);
          if (!Number.isNaN(d.getTime())) iso = d.toISOString();
        }
        if (Number.isFinite(pct)) {
          const windowId = pool === "GXU_WEEKLY" ? "weekly" : "5h";
          const used = round6(clamp(pct / 100, 0, 1));
          byWindow.set(windowId, {
            window: windowId,
            category: windowId === "weekly" ? "Weekly" : "Current",
            used_fraction: used,
            remaining_fraction: round6(clamp(1 - used, 0, 1)),
            reset_at: iso
          });
        }
      }
      for (const k of Object.keys(obj)) walk(obj[k], depth + 1);
    }
    walk(parsed, 0);
    const out = [];
    if (byWindow.has("5h")) out.push(byWindow.get("5h"));
    if (byWindow.has("weekly")) out.push(byWindow.get("weekly"));
    return out;
  }

  function parseResetText(sectionText) {
    if (!sectionText) return null;
    const now = new Date();
    const MONTHS = {
      jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2,
      apr: 3, april: 3, may: 4, jun: 5, june: 5, jul: 6, july: 6,
      aug: 7, august: 7, sep: 8, sept: 8, september: 8,
      oct: 9, october: 9, nov: 10, november: 10, dec: 11, december: 11
    };
    const DAYS = {
      sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2,
      wed: 3, wednesday: 3, thu: 4, thur: 4, thurs: 4, thursday: 4,
      fri: 5, friday: 5, sat: 6, saturday: 6
    };

    function applyAmPm(hour, ampm) {
      let h = Number(hour);
      const ap = ampm ? ampm.toUpperCase() : null;
      if (ap === "PM" && h < 12) h += 12;
      if (ap === "AM" && h === 12) h = 0;
      return h;
    }

    // 1. Month-first: "Resets Dec 26 at 13:00" / "Resets December 26, 2026, 1:00 PM" / "Resets Dec 26 at 1 PM"
    const monthFirst = sectionText.match(
      /resets?\s+(?:on\s+)?([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:,?\s*(\d{4}))?(?:\s+at|\s*,)?\s+(\d{1,2})(?::(\d{2}))?(?:\s*(AM|PM))?/i
    );
    if (monthFirst && MONTHS[monthFirst[1].toLowerCase()] !== undefined) {
      const m = MONTHS[monthFirst[1].toLowerCase()];
      const day = Number(monthFirst[2]);
      const year = monthFirst[3] ? Number(monthFirst[3]) : now.getFullYear();
      const hour = applyAmPm(monthFirst[4], monthFirst[6]);
      const minute = monthFirst[5] ? Number(monthFirst[5]) : 0;
      const d = new Date(year, m, day, hour, minute, 0, 0);
      if (!Number.isNaN(d.getTime())) {
        if (!monthFirst[3] && d.getTime() < now.getTime() - 24 * 60 * 60 * 1000) {
          d.setFullYear(d.getFullYear() + 1);
        }
        return d.toISOString();
      }
    }

    // 2. Day-first: "Resets 26 Dec at 13:00" / "Resets 26 December 2026, 1:00 PM"
    const dayFirst = sectionText.match(
      /resets?\s+(?:on\s+)?(\d{1,2})\s+([A-Za-z]{3,9})\.?(?:,?\s*(\d{4}))?(?:\s+at|\s*,)?\s+(\d{1,2})(?::(\d{2}))?(?:\s*(AM|PM))?/i
    );
    if (dayFirst && MONTHS[dayFirst[2].toLowerCase()] !== undefined) {
      const day = Number(dayFirst[1]);
      const m = MONTHS[dayFirst[2].toLowerCase()];
      const year = dayFirst[3] ? Number(dayFirst[3]) : now.getFullYear();
      const hour = applyAmPm(dayFirst[4], dayFirst[6]);
      const minute = dayFirst[5] ? Number(dayFirst[5]) : 0;
      const d = new Date(year, m, day, hour, minute, 0, 0);
      if (!Number.isNaN(d.getTime())) {
        if (!dayFirst[3] && d.getTime() < now.getTime() - 24 * 60 * 60 * 1000) {
          d.setFullYear(d.getFullYear() + 1);
        }
        return d.toISOString();
      }
    }

    // 3. Weekday: "Resets Saturday at 13:00" / "Resets Sat, 1:00 PM"
    const weekday = sectionText.match(
      /resets?\s+(?:on\s+)?([A-Za-z]{3,9})(?:\s+at|\s*,)?\s+(\d{1,2})(?::(\d{2}))?(?:\s*(AM|PM))?/i
    );
    if (weekday && DAYS[weekday[1].toLowerCase()] !== undefined) {
      const targetDow = DAYS[weekday[1].toLowerCase()];
      const hour = applyAmPm(weekday[2], weekday[4]);
      const minute = weekday[3] ? Number(weekday[3]) : 0;
      const d = new Date(now);
      let delta = (targetDow - now.getDay() + 7) % 7;
      d.setDate(d.getDate() + delta);
      d.setHours(hour, minute, 0, 0);
      if (d.getTime() <= now.getTime()) {
        d.setDate(d.getDate() + 7);
      }
      return d.toISOString();
    }

    // 4. Tomorrow or time-only: "Resets tomorrow at 13:00" / "Resets at 14:00" / "Resets at 2 PM"
    const timeOnly = sectionText.match(
      /resets?\s+(tomorrow\s+)?(?:at\s+)?(\d{1,2})(?::(\d{2}))?(?:\s*(AM|PM))?/i
    );
    if (timeOnly && (timeOnly[3] !== undefined || timeOnly[4] !== undefined)) {
      const isTomorrow = Boolean(timeOnly[1]);
      const hour = applyAmPm(timeOnly[2], timeOnly[4]);
      const minute = timeOnly[3] ? Number(timeOnly[3]) : 0;
      const d = new Date(now);
      d.setHours(hour, minute, 0, 0);
      if (isTomorrow || d.getTime() <= now.getTime()) {
        d.setDate(d.getDate() + 1);
      }
      return d.toISOString();
    }

    // 5. Relative: "Resets in 4h 30m" / "Resets in 2d 5h"
    const rel = sectionText.match(
      /resets?\s+in\s+(?:(\d+)\s*d(?:ays?)?)?\s*(?:(\d+)\s*h(?:ours?|rs?)?)?\s*(?:(\d+)\s*m(?:in(?:utes?)?)?)?/i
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

  function parseUsagePageDom() {
    if (!isUsagePage()) return [];
    const text = document.body ? document.body.innerText || "" : "";
    if (!text) return [];

    const windows = [];
    const lower = text.toLowerCase();

    // Locate Current / 5-hour and Weekly anchors in rendered text so sections don't bleed into each other
    const currentIdx = lower.search(/(?:current\s+usage|5[\s-]?hour|current\s+limit|current\b)/);
    const weeklyIdx = lower.search(/(?:weekly\s+usage|weekly\s+limit|7[\s-]?day|weekly\b)/);

    function extractSection(startIdx, endIdx) {
      if (startIdx < 0) return "";
      const end = endIdx > startIdx ? endIdx : Math.min(text.length, startIdx + 320);
      return text.slice(startIdx, Math.min(end, startIdx + 320));
    }

    const currentSlice =
      currentIdx >= 0
        ? extractSection(currentIdx, weeklyIdx > currentIdx ? weeklyIdx : -1)
        : "";
    const weeklySlice =
      weeklyIdx >= 0
        ? extractSection(weeklyIdx, currentIdx > weeklyIdx ? currentIdx : -1)
        : "";

    const shortPctMatch = currentSlice.match(/(\d{1,3}(?:\.\d+)?)\s*%/);
    if (shortPctMatch) {
      const pct = Number(shortPctMatch[1]);
      if (Number.isFinite(pct) && pct >= 0 && pct <= 100) {
        const used = round6(clamp(pct / 100, 0, 1));
        windows.push({
          window: "5h",
          category: "Current",
          used_fraction: used,
          remaining_fraction: round6(clamp(1 - used, 0, 1)),
          reset_at: parseResetText(currentSlice)
        });
      }
    }

    const weeklyPctMatch = weeklySlice.match(/(\d{1,3}(?:\.\d+)?)\s*%/);
    if (weeklyPctMatch) {
      const pct = Number(weeklyPctMatch[1]);
      if (Number.isFinite(pct) && pct >= 0 && pct <= 100) {
        const used = round6(clamp(pct / 100, 0, 1));
        windows.push({
          window: "weekly",
          category: "Weekly",
          used_fraction: used,
          remaining_fraction: round6(clamp(1 - used, 0, 1)),
          reset_at: parseResetText(weeklySlice)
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
        params.set("source-path", location.pathname.replace(/^\/u\/\d+/, "") || "/app");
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
    const isGraphqlUsage = urlStr.includes("executeQuery") || urlStr.includes("UsagePageQuery");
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
    } else if (isGraphqlUsage) {
      promise
        .then((res) => {
          if (!res || !res.ok) return;
          return res
            .clone()
            .text()
            .then((text) => {
              const windows = parseGraphqlUsageResponse(text);
              if (windows.length > 0) {
                emitObservation(windows, "zen-companion:UsagePageQuery");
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
