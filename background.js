// Map of tabId -> Set<url> for CDN requests observed via webRequest
const interceptedUrls = new Map();

// Accumulate CDN image/video URLs as they are fetched by Instagram pages
browser.webRequest.onBeforeRequest.addListener(
  (details) => {
    // Only track requests originating from a tab (tabId >= 0)
    if (details.tabId < 0) return;

    const url = details.url;
    const lower = url.toLowerCase();
    // Only intercept video files. Images are captured with full context by the
    // DOM/JSON scraper in content.js, which can filter out avatars and unrelated
    // thumbnails. Capturing images here bypasses those filters — every avatar
    // and "more posts" thumbnail loaded on the page would leak into results.
    if (!lower.includes('.mp4') && !lower.includes('.webm')) return;

    if (!interceptedUrls.has(details.tabId)) {
      interceptedUrls.set(details.tabId, new Set());
    }
    interceptedUrls.get(details.tabId).add(url);
  },
  {
    urls: [
      '*://*.cdninstagram.com/*',
      '*://*.fna.fbcdn.net/*'
    ]
  }
);

// Clean up when a tab is closed
browser.tabs.onRemoved.addListener((tabId) => {
  interceptedUrls.delete(tabId);
});

// Message handler
browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Return all intercepted CDN URLs for a given tab
  if (message.type === 'GET_INTERCEPTED') {
    const urls = [...(interceptedUrls.get(message.tabId) ?? new Set())];
    sendResponse({ urls });
    return false;
  }

  // Trigger a download for a single media item
  if (message.type === 'DOWNLOAD_ITEM') {
    browser.downloads.download({
      url: message.url,
      filename: message.filename,
      conflictAction: 'uniquify',
      saveAs: false
    }).then((downloadId) => {
      sendResponse({ success: true, downloadId });
    }).catch((err) => {
      sendResponse({ success: false, error: err.message });
    });
    return true; // keep channel open for async response
  }
});
