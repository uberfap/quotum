"use strict";

// Isolated content script for Gemini. Injects gemini-injector.js into the page
// main world at document_start and relays quota metadata observations to background.js.
// No chats, cookies, or credentials are ever read or transmitted.

(function initGeminiObserver() {
  const INJECTOR_SOURCE = "quotum-gemini-injector";
  const OBSERVER_SOURCE = "quotum-gemini-observer";

  function injectMainWorldScript() {
    const script = document.createElement("script");
    script.src = browser.runtime.getURL("gemini-injector.js");
    script.async = false;
    script.onload = () => script.remove();
    script.onerror = () => script.remove();
    const target = document.head || document.documentElement;
    if (target) {
      target.appendChild(script);
    } else {
      document.addEventListener(
        "DOMContentLoaded",
        () => {
          (document.head || document.documentElement).appendChild(script);
        },
        { once: true }
      );
    }
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    if (event.origin !== window.location.origin) return;
    const data = event.data;
    if (!data || data.source !== INJECTOR_SOURCE || data.type !== "observation") return;

    const payload = data.payload;
    if (!payload || payload.provider !== "gemini") return;

    try {
      const p = browser.runtime.sendMessage(payload);
      if (p && typeof p.catch === "function") {
        p.catch(() => {});
      }
    } catch (_) {
      // Extension context may be reloading.
    }
  });

  browser.runtime.onMessage.addListener((message) => {
    if (!message || message.type !== "fetch_quota") return undefined;
    window.postMessage(
      { source: OBSERVER_SOURCE, type: "fetch_quota" },
      window.location.origin
    );
    return Promise.resolve({ ok: true });
  });

  injectMainWorldScript();
})();
