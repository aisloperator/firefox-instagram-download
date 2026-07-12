// Instagram CDN hostnames
const CDN_HOSTS = ['cdninstagram.com', 'fna.fbcdn.net', 'fbcdn.net'];

function isCdnUrl(url) {
  if (!url || typeof url !== 'string') return false;
  try {
    const hostname = new URL(url).hostname;
    return CDN_HOSTS.some(h => hostname.endsWith(h));
  } catch {
    return false;
  }
}

// Strip auth tokens and dimension path segments to get a stable dedup key
function canonicalizeUrl(url) {
  try {
    const u = new URL(url);
    u.search = '';
    u.pathname = u.pathname
      .replace(/\/[sp]\d+x\d+\//g, '/')
      .replace(/\/e\d+\//g, '/');
    return u.toString();
  } catch {
    return url;
  }
}

// Parse a srcset attribute into [{url, width}] sorted largest-first
function parseSrcset(srcsetStr) {
  if (!srcsetStr) return [];
  const entries = [];
  const parts = srcsetStr.split(/,\s+(?=https?:\/\/)/);
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const lastSpace = trimmed.lastIndexOf(' ');
    if (lastSpace === -1) { entries.push({ url: trimmed, width: 0 }); continue; }
    const url = trimmed.slice(0, lastSpace);
    const descriptor = trimmed.slice(lastSpace + 1);
    let width = 0;
    if (descriptor.endsWith('w')) width = parseInt(descriptor, 10) || 0;
    else if (descriptor.endsWith('x')) width = (parseFloat(descriptor) || 0) * 1000;
    entries.push({ url, width });
  }
  entries.sort((a, b) => b.width - a.width);
  return entries;
}

// Simple FNV-1a hash for stable item IDs
function fnv1a(str) {
  let hash = 2166136261;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash.toString(36);
}

// Read post date from the first <time datetime> on the page (post pages only)
function getPagePostDate() {
  const el = document.querySelector('time[datetime]');
  if (!el) return null;
  try {
    const d = new Date(el.getAttribute('datetime'));
    return isNaN(d) ? null : Math.floor(d.getTime() / 1000);
  } catch { return null; }
}

// ── JSON extraction (post pages only) ────────────────────────────────────────

// Walk the JSON tree to find the post media object that owns `shortcode`.
// We confirm it's a media object by requiring at least one known media key.
function findPostObject(obj, shortcode, depth) {
  if (depth > 30 || obj === null || typeof obj !== 'object') return null;

  if (Array.isArray(obj)) {
    for (const item of obj) {
      const r = findPostObject(item, shortcode, depth + 1);
      if (r) return r;
    }
    return null;
  }

  const isMediaNode =
    obj.display_url || obj.image_versions2 || obj.video_url ||
    obj.video_versions || obj.display_resources;

  if (isMediaNode && (obj.shortcode === shortcode || obj.code === shortcode)) {
    return obj;
  }

  for (const key of Object.keys(obj)) {
    const r = findPostObject(obj[key], shortcode, depth + 1);
    if (r) return r;
  }
  return null;
}

// Pull all media out of one post/slide object and push into results.
// Recurses into carousel_media and edge_sidecar_to_children for multi-image posts.
function extractFromPostObject(post, results, inheritedTakenAt, inheritedCaption) {
  const takenAt =
    post.taken_at || post.taken_at_timestamp ||
    post.date || post.created_time ||
    inheritedTakenAt || null;
  const caption =
    post.caption?.text ||
    post.edge_media_to_caption?.edges?.[0]?.node?.text ||
    (typeof post.caption === 'string' ? post.caption : null) ||
    post.accessibility_caption ||
    inheritedCaption ||
    null;

  // Highest-res image from image_versions2.candidates (newer API)
  if (post.image_versions2 && Array.isArray(post.image_versions2.candidates)) {
    const best = post.image_versions2.candidates
      .filter(c => isCdnUrl(c.url))
      .sort((a, b) => (b.width || 0) - (a.width || 0))[0];
    if (best) {
      results.push({ url: best.url, type: 'image', width: best.width || 0,
        height: best.height || 0, source: 'json', takenAt, caption });
    }
  }

  // Highest-res image from display_resources (older GraphQL)
  if (Array.isArray(post.display_resources) && post.display_resources.length) {
    const best = post.display_resources
      .filter(r => isCdnUrl(r.src))
      .sort((a, b) => (b.config_width || 0) - (a.config_width || 0))[0];
    if (best) {
      results.push({ url: best.src, type: 'image',
        width: best.config_width || 0, height: best.config_height || 0,
        source: 'json', takenAt, caption });
    }
  }

  // display_url fallback
  if (post.display_url && isCdnUrl(post.display_url)) {
    results.push({ url: post.display_url, type: 'image',
      width: post.dimensions?.width || 0, height: post.dimensions?.height || 0,
      source: 'json', takenAt, caption });
  }

  // Highest-res video from video_versions (newer API)
  if (Array.isArray(post.video_versions) && post.video_versions.length) {
    const best = post.video_versions
      .filter(v => isCdnUrl(v.url))
      .sort((a, b) => (b.width || 0) - (a.width || 0))[0];
    if (best) {
      results.push({ url: best.url, type: 'video', width: best.width || 0,
        height: best.height || 0, source: 'json', takenAt, caption });
    }
  }

  // video_url fallback
  if (post.video_url && isCdnUrl(post.video_url)) {
    results.push({ url: post.video_url, type: 'video', width: 0, height: 0,
      source: 'json', takenAt, caption });
  }

  // Carousel slides — newer API (slides inherit the parent's caption)
  if (Array.isArray(post.carousel_media)) {
    for (const slide of post.carousel_media) {
      extractFromPostObject(slide, results, takenAt, caption);
    }
  }

  // Carousel slides — older GraphQL
  const edges = post.edge_sidecar_to_children?.edges;
  if (Array.isArray(edges)) {
    for (const edge of edges) {
      if (edge.node) extractFromPostObject(edge.node, results, takenAt, caption);
    }
  }
}

// On a post/reel/tv page: locate the current post's data in the embedded JSON
// scripts by shortcode, then extract only that post's media. This sidesteps
// avatars and "more posts from" thumbnails entirely — we never look at them.
function parsePostPageJson(shortcode) {
  const items = [];
  for (const script of document.querySelectorAll('script[type="application/json"]')) {
    try {
      const data = JSON.parse(script.textContent);
      const post = findPostObject(data, shortcode, 0);
      if (post) {
        extractFromPostObject(post, items, null);
        return items; // found and extracted — done
      }
    } catch { /* skip unparseable scripts */ }
  }
  return items;
}

// ── DOM scraping ──────────────────────────────────────────────────────────────

function scrapeDOM() {
  const takenAt = getPagePostDate();
  const items = [];

  const postMatch = window.location.pathname.match(/\/(p|reel|tv)\/([A-Za-z0-9_-]+)/);

  if (!postMatch) {
    // Profile / explore / other pages: every CDN image in the DOM is a post
    // thumbnail the user wants. No comment sections or "more posts" grids here.
    document.querySelectorAll('img').forEach(img => {
      let url = null, width = 0;
      if (img.srcset) {
        const best = parseSrcset(img.srcset).find(e => isCdnUrl(e.url));
        if (best) { url = best.url; width = best.width; }
      }
      if (!url && isCdnUrl(img.src)) url = img.src;
      if (url) items.push({ url, type: 'image', width, height: 0, source: 'dom', takenAt });
    });

    document.querySelectorAll('picture source').forEach(src => {
      if (!src.srcset) return;
      const best = parseSrcset(src.srcset).find(e => isCdnUrl(e.url));
      if (best) items.push({ url: best.url, type: 'image', width: best.width,
        height: 0, source: 'dom', takenAt });
    });
  }

  // Videos: safe to scrape from DOM on any page type. Comment sections and
  // "more posts from" grids never contain <video> elements.
  document.querySelectorAll('video').forEach(video => {
    if (video.src && isCdnUrl(video.src)) {
      items.push({ url: video.src, type: 'video', width: 0, height: 0,
        source: 'dom', takenAt });
      return;
    }
    const sources = Array.from(video.querySelectorAll('source')).filter(s => isCdnUrl(s.src));
    if (!sources.length) return;
    let best = null, bestBitrate = -1;
    for (const s of sources) {
      const b = parseInt(s.dataset.bitrate || '0', 10);
      if (b > bestBitrate) { bestBitrate = b; best = s.src; }
    }
    if (bestBitrate === 0) best = sources[sources.length - 1].src;
    if (best) items.push({ url: best, type: 'video', width: 0, height: 0,
      source: 'dom', takenAt });
  });

  return items;
}

// ── Merge and deduplicate ─────────────────────────────────────────────────────

function mergeResults(domItems, jsonItems) {
  const seen = new Map();

  for (const item of [...domItems, ...jsonItems]) {
    const canonical = canonicalizeUrl(item.url);
    const existing = seen.get(canonical);
    const isBetter = !existing || (item.width || 0) > (existing.width || 0);
    if (isBetter) {
      seen.set(canonical, {
        id: fnv1a(canonical),
        url: item.url,
        type: item.type,
        width: item.width || 0,
        height: item.height || 0,
        source: item.source || 'dom',
        takenAt: item.takenAt ?? (existing ? existing.takenAt : null) ?? null,
        caption: item.caption ?? (existing ? existing.caption : null) ?? null
      });
    } else {
      if (existing && !existing.takenAt && item.takenAt) existing.takenAt = item.takenAt;
      if (existing && !existing.caption && item.caption) existing.caption = item.caption;
    }
  }

  return Array.from(seen.values());
}

// ── LD+JSON structured data (fallback for caption and date) ──────────────────

// Instagram embeds schema.org LD+JSON for the current post — it reliably
// carries `description` (caption) and `uploadDate` even when the full private
// API JSON tree doesn't expose them under the expected field names.
function parseStructuredData() {
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const data = JSON.parse(script.textContent);
      const schemas = Array.isArray(data) ? data : [data];
      for (const schema of schemas) {
        const t = schema['@type'];
        if (t !== 'ImageObject' && t !== 'VideoObject' && t !== 'SocialMediaPosting') continue;

        let takenAt = null;
        const dateStr = schema.uploadDate || schema.datePublished || schema.dateCreated;
        if (dateStr) {
          const d = new Date(dateStr);
          if (!isNaN(d)) takenAt = Math.floor(d.getTime() / 1000);
        }

        const caption = schema.description || schema.caption || null;
        if (takenAt || caption) return { takenAt, caption };
      }
    } catch { /* skip unparseable */ }
  }
  return null;
}

// ── Message listener ──────────────────────────────────────────────────────────

browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'SCAN_MEDIA') {
    const postMatch = window.location.pathname.match(/\/(p|reel|tv)\/([A-Za-z0-9_-]+)/);
    const jsonItems = postMatch ? parsePostPageJson(postMatch[2]) : [];

    // Supplement with LD+JSON structured data — fills in caption/date when
    // the main JSON parse fails or the post object lacks those fields.
    const ldData = postMatch ? parseStructuredData() : null;
    if (ldData) {
      for (const item of jsonItems) {
        if (!item.takenAt && ldData.takenAt) item.takenAt = ldData.takenAt;
        if (!item.caption && ldData.caption) item.caption = ldData.caption;
      }
    }

    const domItems = scrapeDOM();

    // If the main JSON parse found nothing, apply LD+JSON data to DOM items too
    if (ldData && jsonItems.length === 0) {
      for (const item of domItems) {
        if (!item.takenAt && ldData.takenAt) item.takenAt = ldData.takenAt;
        if (!item.caption && ldData.caption) item.caption = ldData.caption;
      }
    }

    const items = mergeResults(domItems, jsonItems);

    // Final pass: apply LD+JSON data to any merged item still missing it
    if (ldData) {
      for (const item of items) {
        if (!item.takenAt && ldData.takenAt) item.takenAt = ldData.takenAt;
        if (!item.caption && ldData.caption) item.caption = ldData.caption;
      }
    }

    sendResponse({ items });
  }
});
