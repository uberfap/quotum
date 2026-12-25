"use strict";

// Isolated content script for ChatGPT Dot. Injects dot-injector.js into the
// page main world at document_start and relays quota limit metadata to background.js.
// Never sends artificial tasks or prompts. Never reads or stores conversation content.

(function initDotObserver() {
  const INJECTOR_SOURCE = "quotum-dot-injector";

  function injectMainWorldScript() {
    const script = document.createElement("script");
    script.src = browser.runtime.getURL("dot-injector.js");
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
    if (!payload || payload.provider !== "chatgpt-dot") return;

    try {
      const p = browser.runtime.sendMessage(payload);
      if (p && typeof p.catch === "function") {
        p.catch(() => {});
      }
    } catch (_) {
      // Extension context may be reloading.
    }
  });

  injectMainWorldScript();
})();
