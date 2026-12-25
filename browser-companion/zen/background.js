const port = browser.runtime.connectNative("com.uberfap.quotum");

browser.runtime.onMessage.addListener((message) => {
  if (message && message.provider && message.observation) {
    port.postMessage(message);
  }
});
