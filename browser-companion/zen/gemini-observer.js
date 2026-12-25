// This observer reports only quota metadata from Gemini's authorized usage page.
// It does not read or persist cookies, credentials, chats or page text.
const observeUsagePage = () => {
  if (!location.pathname.startsWith("/usage")) return;
  const numbers = [...document.querySelectorAll("*")]
    .map((element) => element.textContent?.trim())
    .filter((text) => text && /^\d{1,3}%?$/.test(text));
  if (numbers.length) {
    browser.runtime.sendMessage({
      provider: "gemini",
      observation: { rendered_percentages: numbers.slice(0, 20), observed_at: new Date().toISOString() }
    });
  }
};

observeUsagePage();
setInterval(observeUsagePage, 15 * 60 * 1000);
