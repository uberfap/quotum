// Observe only quota metadata already rendered or returned by normal Claude chat replies.
// Conversation text is never collected or transmitted.
const observed = () => {
  const text = document.body?.innerText || "";
  const session = text.match(/(?:session|5-hour)[^\d]{0,20}(\d{1,3})%/i);
  const weekly = text.match(/weekly[^\d]{0,20}(\d{1,3})%/i);
  if (session || weekly) {
    browser.runtime.sendMessage({
      provider: "claude",
      observation: {
        session_percent: session ? Number(session[1]) : null,
        weekly_percent: weekly ? Number(weekly[1]) : null,
        observed_at: new Date().toISOString()
      }
    });
  }
};

const observer = new MutationObserver(observed);
observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
observed();
