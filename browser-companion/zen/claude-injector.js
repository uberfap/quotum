"use strict";

// Main-world passive observer for Claude Free chat limit metadata.
// Observes only limit windows ("5h" / "7d") from normal chat responses:
//   1. Classic chat SSE / JSON limit-refused responses
//   2. Unified Connect/protobuf StreamTimeline uncompressed frames
// Compressed reply frames are skipped unread. Conversation text is never read or stored.
// Artificial prompts are never generated.

(function initClaudeInjector() {
  if (window.__quotumClaudeInjected) return;
  window.__quotumClaudeInjected = true;

  const INJECTOR_SOURCE = "quotum-claude-injector";
  const origFetch = window.fetch.bind(window);
  const ORG_PATH_RE = /^\/api\/organizations\/([^/]+)(?:\/|$)/;
  const CLASSIC_COMPLETION_RE =
    /^\/api\/organizations\/([^/]+)\/chat_conversations\/[^/]+\/(?:retry_)?completion$/;
  const STREAM_TIMELINE_RE =
    /^\/claudeai-rpc\/[\w.]*ConversationService\/StreamTimeline$/;

  let cachedOrgId = null;

  const MIN_EPOCH_SEC = 1700000000; // 2023-11-14
  const MAX_EPOCH_SEC = 4102444800; // 2100-01-01

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function round6(value) {
    return Math.round(value * 1e6) / 1e6;
  }

  function normalizeUtilization(raw) {
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null;
    if (raw <= 1) return round6(clamp(raw, 0, 1));
    if (raw <= 100) return round6(clamp(raw / 100, 0, 1));
    return null;
  }

  function normalizeResetAt(raw) {
    if (typeof raw === "number" && Number.isFinite(raw)) {
      const ms = raw > 1e12 ? raw : raw * 1000;
      const d = new Date(ms);
      return Number.isNaN(d.getTime()) ? null : d.toISOString();
    }
    if (typeof raw === "string" && raw.trim()) {
      const d = new Date(raw.trim());
      return Number.isNaN(d.getTime()) ? null : d.toISOString();
    }
    return null;
  }

  function buildWindow(windowKey, usedFraction, resetAt) {
    const isShort = windowKey === "5h";
    const used = round6(clamp(usedFraction, 0, 1));
    return {
      window: isShort ? "5h" : "weekly",
      category: isShort ? "Five-hour" : "Weekly",
      used_fraction: used,
      remaining_fraction: round6(clamp(1 - used, 0, 1)),
      reset_at: resetAt || null
    };
  }

  function rememberOrgId(orgId) {
    if (typeof orgId === "string" && orgId.trim()) {
      cachedOrgId = orgId.trim();
    }
  }

  function extractAccountHint() {
    try {
      const selectors = [
        'button[aria-label*="@"]',
        'a[aria-label*="@"]',
        'button[data-testid*="user-menu"]',
        'button[data-testid*="account"]',
        'button[aria-label*="Account"]',
        'button[aria-label*="Profile"]',
        'button[aria-label*="Workspace"]'
      ];
      for (const sel of selectors) {
        const els = document.querySelectorAll(sel);
        for (const el of els) {
          const label = (el.getAttribute("aria-label") || "").trim();
          if (label) {
            const emailMatch = label.match(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/);
            if (emailMatch) return emailMatch[1].trim();
            if (label.length <= 64 && !/^(account|profile|menu|user menu|settings)$/i.test(label)) {
              return label;
            }
          }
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

  function emitObservation(windows, source, streamMiss, orgId) {
    const effectiveOrgId =
      typeof orgId === "string" && orgId.trim() ? orgId.trim() : cachedOrgId;
    const payload = {
      type: "observation",
      provider: "claude",
      account_index: 0,
      account_key: effectiveOrgId ? `org:${effectiveOrgId}` : null,
      account_hint: extractAccountHint(),
      subscription_tier: "Free",
      observed_at: new Date().toISOString(),
      source,
      stream_miss: Boolean(streamMiss),
      windows: Array.isArray(windows) ? windows : []
    };
    window.postMessage(
      { source: INJECTOR_SOURCE, type: "observation", payload },
      window.location.origin
    );
  }

  function extractWindowsFromLimitObject(limitObj) {
    if (!limitObj || typeof limitObj !== "object") return [];
    const container =
      limitObj.windows && typeof limitObj.windows === "object"
        ? limitObj.windows
        : limitObj;

    const results = [];
    const pairs = [
      ["5h", container["5h"] || container.five_hour],
      ["7d", container["7d"] || container.seven_day]
    ];

    for (const [key, entry] of pairs) {
      if (!entry || typeof entry !== "object") continue;
      const rawUtil =
        typeof entry.utilization === "number"
          ? entry.utilization
          : typeof entry.used_fraction === "number"
            ? entry.used_fraction
            : typeof entry.percent_used === "number"
              ? entry.percent_used
              : null;
      let used = normalizeUtilization(rawUtil);
      if (used === null && entry.status === "rejected") {
        used = 1.0;
      }
      if (used === null) continue;

      const resetAt = normalizeResetAt(
        entry.resets_at !== undefined
          ? entry.resets_at
          : entry.resetsAt !== undefined
            ? entry.resetsAt
            : entry.reset_at
      );
      results.push(buildWindow(key, used, resetAt));
    }

    // Fallback for flat limit-refused JSON with resetsAt/type without windows map
    if (results.length === 0 && (limitObj.resetsAt || limitObj.resets_at)) {
      const resetAt = normalizeResetAt(limitObj.resetsAt || limitObj.resets_at);
      if (resetAt) {
        results.push(buildWindow("5h", 1.0, resetAt));
      }
    }

    return results;
  }

  function extractMessageLimitFromJson(obj) {
    if (!obj || typeof obj !== "object") return [];
    if (obj.message_limit && typeof obj.message_limit === "object") {
      return extractWindowsFromLimitObject(obj.message_limit);
    }
    if (obj.error && typeof obj.error === "object") {
      if (obj.error.message_limit) {
        return extractWindowsFromLimitObject(obj.error.message_limit);
      }
      if (typeof obj.error.message === "string" && obj.error.message.includes("resetsAt")) {
        try {
          const inner = JSON.parse(obj.error.message);
          const w = extractWindowsFromLimitObject(inner);
          if (w.length > 0) return w;
        } catch (_) {
          // Not embedded JSON.
        }
      }
      if (obj.error.type === "rate_limit_error" || obj.error.resetsAt || obj.error.resets_at) {
        return extractWindowsFromLimitObject(obj.error);
      }
    }
    if (obj.windows && (obj.windows["5h"] || obj.windows["7d"])) {
      return extractWindowsFromLimitObject(obj);
    }
    return [];
  }

  async function inspectClassicSse(res, orgId) {
    if (!res.body || typeof res.body.getReader !== "function") return;
    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: false });
    let buffer = "";
    let latestWindows = [];

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let nlIdx;
        while ((nlIdx = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, nlIdx).trim();
          buffer = buffer.slice(nlIdx + 1);

          // Skip all lines that do not carry limit metadata (ignores conversation text).
          if (!line.startsWith("data:")) continue;
          if (!line.includes("message_limit")) continue;

          const jsonStr = line.slice(5).trim();
          if (!jsonStr || jsonStr === "[DONE]") continue;
          try {
            const parsed = JSON.parse(jsonStr);
            const found = extractMessageLimitFromJson(parsed);
            if (found.length > 0) {
              latestWindows = found;
            }
          } catch (_) {
            // Ignore malformed SSE data lines.
          }
        }
      }
    } catch (_) {
      // Stream aborted or closed early.
    } finally {
      try {
        reader.releaseLock();
      } catch (_) {}
    }

    if (latestWindows.length > 0) {
      emitObservation(latestWindows, "zen-companion:stream-limit", false, orgId);
    } else if (res.ok) {
      emitObservation([], "zen-companion:stream-limit", true, orgId);
    }
  }

  async function inspectClassicJson(res, orgId) {
    try {
      const text = await res.text();
      if (!text.includes("message_limit") && !text.includes("resetsAt") && !text.includes("resets_at")) {
        return;
      }
      const parsed = JSON.parse(text);
      const windows = extractMessageLimitFromJson(parsed);
      if (windows.length > 0) {
        emitObservation(windows, "zen-companion:limit-refused", false, orgId);
      }
    } catch (_) {
      // Ignore non-JSON or unrelated error responses.
    }
  }

  // Minimal protobuf wire scanner for uncompressed StreamTimeline frames.
  // Extracts ONLY "5h"/"7d" window label, unix reset timestamp, and utilization double.
  function readVarint(bytes, offset, end) {
    let result = 0;
    let multiplier = 1;
    let pos = offset;
    while (pos < end && pos < offset + 10) {
      const byte = bytes[pos];
      pos += 1;
      result += (byte & 0x7f) * multiplier;
      if ((byte & 0x80) === 0) {
        return { value: result, next: pos };
      }
      multiplier *= 128;
    }
    return null;
  }

  function matchWindowLabel(bytes, start, length) {
    if (length === 2 && bytes[start] === 0x35 && bytes[start + 1] === 0x68) return "5h";
    if (length === 2 && bytes[start] === 0x37 && bytes[start + 1] === 0x64) return "7d";
    return null;
  }

  function scanProtobufMessage(bytes, start, end, depth, foundMap) {
    if (depth > 8 || start >= end) return { label: null, util: null, epoch: null };

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let pos = start;
    let label = null;
    let util = null;
    let epoch = null;
    const childSummaries = [];

    while (pos < end) {
      const tagRes = readVarint(bytes, pos, end);
      if (!tagRes || tagRes.value <= 0) return { label: null, util: null, epoch: null };
      pos = tagRes.next;

      const wireType = tagRes.value & 0x07;
      if (wireType === 0) {
        const valRes = readVarint(bytes, pos, end);
        if (!valRes) return { label: null, util: null, epoch: null };
        pos = valRes.next;
        if (valRes.value >= MIN_EPOCH_SEC && valRes.value <= MAX_EPOCH_SEC) {
          epoch = valRes.value;
        }
      } else if (wireType === 1) {
        if (pos + 8 > end) return { label: null, util: null, epoch: null };
        const d = view.getFloat64(pos, true);
        pos += 8;
        if (Number.isFinite(d) && d >= 0 && d <= 1) {
          util = d;
        }
      } else if (wireType === 2) {
        const lenRes = readVarint(bytes, pos, end);
        if (!lenRes || lenRes.value < 0 || pos + lenRes.value > end) {
          return { label: null, util: null, epoch: null };
        }
        const subStart = lenRes.next;
        const subEnd = subStart + lenRes.value;
        pos = subEnd;

        const maybeLabel = matchWindowLabel(bytes, subStart, lenRes.value);
        if (maybeLabel) {
          label = maybeLabel;
        } else if (lenRes.value >= 2 && lenRes.value <= 4096) {
          const child = scanProtobufMessage(bytes, subStart, subEnd, depth + 1, foundMap);
          if (child.label || child.util !== null || child.epoch !== null) {
            childSummaries.push(child);
          }
        }
      } else if (wireType === 5) {
        if (pos + 4 > end) return { label: null, util: null, epoch: null };
        const f = view.getFloat32(pos, true);
        pos += 4;
        if (Number.isFinite(f) && f >= 0 && f <= 1 && util === null) {
          util = f;
        }
      } else {
        // Unsupported or invalid wire type for a protobuf message.
        return { label: null, util: null, epoch: null };
      }
    }

    // Merge nested Timestamp or value submessage (e.g. map<string, LimitWindow>)
    if (epoch === null) {
      for (const child of childSummaries) {
        if (child.epoch !== null && !child.label) {
          epoch = child.epoch;
          break;
        }
      }
    }
    if (util === null) {
      for (const child of childSummaries) {
        if (child.util !== null && !child.label) {
          util = child.util;
          break;
        }
      }
    }

    if (label && (util !== null || epoch !== null)) {
      const normalizedUtil = util !== null ? normalizeUtilization(util) : null;
      if (normalizedUtil !== null) {
        foundMap.set(label, buildWindow(label, normalizedUtil, normalizeResetAt(epoch)));
      }
    }

    return { label, util, epoch };
  }

  function scanUncompressedProtoFrame(payloadBytes, foundMap) {
    if (!payloadBytes || payloadBytes.length < 4) return;
    // Quick ASCII pre-check for "5h" or "7d" so we avoid scanning unrelated frames.
    let hasMarker = false;
    for (let i = 0; i + 1 < payloadBytes.length; i += 1) {
      const b0 = payloadBytes[i];
      const b1 = payloadBytes[i + 1];
      if ((b0 === 0x35 && b1 === 0x68) || (b0 === 0x37 && b1 === 0x64)) {
        hasMarker = true;
        break;
      }
    }
    if (!hasMarker) return;
    scanProtobufMessage(payloadBytes, 0, payloadBytes.length, 0, foundMap);
  }

  function decodeBase64ToBytes(b64) {
    try {
      const bin = atob(b64);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) {
        out[i] = bin.charCodeAt(i);
      }
      return out;
    } catch (_) {
      return null;
    }
  }

  function orderedClaudeWindows(foundMap) {
    const out = [];
    if (foundMap.has("5h")) out.push(foundMap.get("5h"));
    if (foundMap.has("7d")) out.push(foundMap.get("7d"));
    return out;
  }

  async function inspectConnectProtoStream(res) {
    if (!res.body || typeof res.body.getReader !== "function") return;
    const reader = res.body.getReader();
    const foundMap = new Map();
    let pending = new Uint8Array(0);

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value || value.length === 0) continue;

        const merged = new Uint8Array(pending.length + value.length);
        merged.set(pending, 0);
        merged.set(value, pending.length);
        pending = merged;

        let offset = 0;
        while (offset + 5 <= pending.length) {
          const flags = pending[offset];
          const frameLen =
            ((pending[offset + 1] << 24) >>> 0) |
            (pending[offset + 2] << 16) |
            (pending[offset + 3] << 8) |
            pending[offset + 4];

          if (offset + 5 + frameLen > pending.length) break;

          const frameStart = offset + 5;
          const frameEnd = frameStart + frameLen;
          offset = frameEnd;

          // Skip compressed frames (bit 0) and end-of-stream frames (bit 1) completely unread.
          if ((flags & 0x01) !== 0 || (flags & 0x02) !== 0) {
            continue;
          }

          scanUncompressedProtoFrame(pending.subarray(frameStart, frameEnd), foundMap);
        }

        if (offset > 0) {
          pending = pending.slice(offset);
        }
      }
    } catch (_) {
      // Stream ended early.
    } finally {
      try {
        reader.releaseLock();
      } catch (_) {}
    }

    const windows = orderedClaudeWindows(foundMap);
    if (windows.length > 0) {
      emitObservation(windows, "zen-companion:stream-timeline", false);
    } else if (res.ok) {
      emitObservation([], "zen-companion:stream-timeline", true);
    }
  }

  async function inspectTimelineSse(res) {
    if (!res.body || typeof res.body.getReader !== "function") return;
    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: false });
    const foundMap = new Map();
    let buffer = "";

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let nlIdx;
        while ((nlIdx = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, nlIdx).trim();
          buffer = buffer.slice(nlIdx + 1);
          if (!line.startsWith("data:")) continue;

          const payloadStr = line.slice(5).trim();
          if (!payloadStr || payloadStr === "[DONE]") continue;

          // If JSON metadata line, check only for message_limit.
          if (payloadStr.startsWith("{")) {
            if (payloadStr.includes("message_limit")) {
              try {
                const parsed = JSON.parse(payloadStr);
                const w = extractMessageLimitFromJson(parsed);
                for (const item of w) {
                  foundMap.set(item.window === "5h" ? "5h" : "7d", item);
                }
              } catch (_) {}
            }
            continue;
          }

          const bytes = decodeBase64ToBytes(payloadStr);
          if (!bytes || bytes.length < 4) continue;

          // Check Connect frame header inside base64 payload.
          const maybeFlags = bytes[0];
          const maybeLen =
            bytes.length >= 5
              ? ((bytes[1] << 24) >>> 0) | (bytes[2] << 16) | (bytes[3] << 8) | bytes[4]
              : -1;
          if (maybeFlags <= 3 && maybeLen >= 0 && 5 + maybeLen === bytes.length) {
            if ((maybeFlags & 0x01) !== 0 || (maybeFlags & 0x02) !== 0) {
              continue; // Skip compressed or trailer frame unread.
            }
            scanUncompressedProtoFrame(bytes.subarray(5), foundMap);
          } else {
            // Skip raw gzip-compressed payloads unread.
            if (bytes[0] === 0x1f && bytes[1] === 0x8b) continue;
            scanUncompressedProtoFrame(bytes, foundMap);
          }
        }
      }
    } catch (_) {
      // Stream ended early.
    } finally {
      try {
        reader.releaseLock();
      } catch (_) {}
    }

    const windows = orderedClaudeWindows(foundMap);
    if (windows.length > 0) {
      emitObservation(windows, "zen-companion:stream-timeline", false);
    } else if (res.ok) {
      emitObservation([], "zen-companion:stream-timeline", true);
    }
  }

  function extractPathname(input) {
    try {
      const raw =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input && typeof input.url === "string"
              ? input.url
              : "";
      if (!raw) return "";
      const url = new URL(raw, window.location.origin);
      if (url.origin !== window.location.origin) return "";
      return url.pathname;
    } catch (_) {
      return "";
    }
  }

  window.fetch = function wrappedClaudeFetch(input) {
    const pathname = extractPathname(input);
    const orgMatch = ORG_PATH_RE.exec(pathname);
    if (orgMatch && orgMatch[1]) {
      rememberOrgId(orgMatch[1]);
    }
    const classicMatch = CLASSIC_COMPLETION_RE.exec(pathname);
    const isClassic = Boolean(classicMatch);
    const classicOrgId = classicMatch && classicMatch[1] ? classicMatch[1] : cachedOrgId;
    const isTimeline = !isClassic && STREAM_TIMELINE_RE.test(pathname);

    const promise = origFetch.apply(this, arguments);

    if (isClassic) {
      promise
        .then((res) => {
          if (!res) return;
          const ct = (res.headers.get("content-type") || "").toLowerCase();
          if (ct.includes("text/event-stream")) {
            return inspectClassicSse(res.clone(), classicOrgId);
          }
          if (ct.includes("application/json")) {
            return inspectClassicJson(res.clone(), classicOrgId);
          }
        })
        .catch(() => {});
    } else if (isTimeline) {
      promise
        .then((res) => {
          if (!res) return;
          const ct = (res.headers.get("content-type") || "").toLowerCase();
          if (ct.includes("application/connect+proto")) {
            return inspectConnectProtoStream(res.clone());
          }
          if (ct.includes("text/event-stream")) {
            return inspectTimelineSse(res.clone());
          }
        })
        .catch(() => {});
    }

    return promise;
  };
})();
