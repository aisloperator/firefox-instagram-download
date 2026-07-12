// FNV-1a hash — same implementation as content.js for consistent IDs
function fnv1a(str) {
  let hash = 2166136261;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash.toString(36);
}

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

// Convert a Unix timestamp (seconds) to a YYYYMMDD string in UTC
function formatDate(takenAt) {
  if (!takenAt) return null;
  const d = new Date(takenAt * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}${m}${day}`;
}

// Convert caption text to a lowercase-alphanumeric slug of at most maxWords words
function slugify(text, maxWords = 24) {
  if (!text) return null;
  const words = text
    .toLowerCase()
    .replace(/['‘’ʼ]/g, '')  // apostrophes: join contractions/possessives
    .replace(/[^a-z0-9\s]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(w => w.length > 0)
    .slice(0, maxWords);
  return words.length > 0 ? words.join('-') : null;
}

// Generate a download filename for a media item.
// seqNum is the 1-based position of this item within the current post.
// When both date and caption are available the format is YYYYMMDD-slug-N.ext;
// otherwise falls back to the CDN-based name with a date prefix.
function generateFilename(item, pageUrl, seqNum) {
  const ext = item.type === 'video' ? 'mp4' : 'jpg';
  const datePrefix = formatDate(item.takenAt);
  const slug = slugify(item.caption);

  // Use structured format whenever we have at least one of: date, caption
  // Post shortcode from URL, used as an identifier when no caption is available
  const codeMatch = pageUrl.match(/\/(p|reel|tv)\/([A-Za-z0-9_-]+)/);
  const postCode = codeMatch ? codeMatch[2] : null;

  // Structured format: caption slug > post shortcode > FNV hash
  const identifier = slug || postCode || item.id.slice(0, 8);
  if (datePrefix || slug || postCode) {
    const parts = [];
    if (datePrefix) parts.push(datePrefix);
    parts.push(identifier);
    parts.push(String(seqNum));
    return `instagram-downloads/${parts.join('-')}.${ext}`;
  }

  // Last-resort fallback for profile/explore pages with no post context:
  // use the CDN filename which is already unique
  const cdnMatch = item.url.match(/\/([A-Za-z0-9_.%-]+\.(jpe?g|mp4|webp|png))(?:[?#]|$)/i);
  const cdnName = cdnMatch ? cdnMatch[1] : null;
  const reserved = new Set(['p', 'reel', 'tv', 'stories', 'explore', 'accounts', 'direct', 'reels']);
  const userMatch = pageUrl.match(/instagram\.com\/([^/?#]+)/);
  const username = (userMatch && !reserved.has(userMatch[1])) ? userMatch[1] : 'instagram';

  const name = (cdnName && cdnName.length > 8) ? cdnName : `${username}_${item.id}.${ext}`;
  return `instagram-downloads/${name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')}`;
}

// Merge items from content script and network interception, deduplicating by canonical URL
function mergeAndDeduplicate(contentItems, networkUrls) {
  const seen = new Map(); // canonical -> MediaItem

  function add(item) {
    const canonical = canonicalizeUrl(item.url);
    const existing = seen.get(canonical);
    const isBetter = !existing || (item.width || 0) > (existing.width || 0);
    if (isBetter) {
      seen.set(canonical, {
        ...item,
        id: fnv1a(canonical),
        takenAt: item.takenAt ?? (existing ? existing.takenAt : null) ?? null,
        caption: item.caption ?? (existing ? existing.caption : null) ?? null
      });
    } else {
      if (existing && !existing.takenAt && item.takenAt) existing.takenAt = item.takenAt;
      if (existing && !existing.caption && item.caption) existing.caption = item.caption;
    }
  }

  for (const item of contentItems) add(item);

  for (const url of networkUrls) {
    const lower = url.toLowerCase();
    const type = lower.includes('.mp4') ? 'video' : 'image';
    add({ url, type, width: 0, height: 0, source: 'net' });
  }

  return Array.from(seen.values());
}

// Show a named state section, hiding all others
function showState(id) {
  document.querySelectorAll('.state').forEach(el => el.classList.add('hidden'));
  document.getElementById(id).classList.remove('hidden');
}

// Update the select-all checkbox tri-state based on individual checkboxes
function syncSelectAll() {
  const all = document.querySelectorAll('#media-list input[type="checkbox"]');
  const checkedCount = Array.from(all).filter(c => c.checked).length;
  const selectAll = document.getElementById('select-all');

  if (checkedCount === 0) {
    selectAll.checked = false;
    selectAll.indeterminate = false;
  } else if (checkedCount === all.length) {
    selectAll.checked = true;
    selectAll.indeterminate = false;
  } else {
    selectAll.checked = false;
    selectAll.indeterminate = true;
  }

  document.getElementById('btn-download-selected').disabled = checkedCount === 0;
}

// Render the media list and wire up per-item checkboxes
function renderMediaList(items, pageUrl) {
  const list = document.getElementById('media-list');
  list.innerHTML = '';

  // Assign filenames and render
  items.forEach((item, idx) => {
    if (!item.filename) {
      item.filename = generateFilename(item, pageUrl, idx + 1);
    }

    const li = document.createElement('li');
    li.dataset.idx = String(idx);

    // Checkbox — videos with unknown resolution are unchecked by default
    // because they are more likely to be low-quality or incomplete streams.
    const hasResolution = item.width > 0 && item.height > 0;
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = !(item.type === 'video' && !hasResolution);
    cb.addEventListener('change', syncSelectAll);
    li.appendChild(cb);

    // Visual: thumbnail for images, play icon for videos
    if (item.type === 'image') {
      const img = document.createElement('img');
      img.className = 'media-thumb';
      img.src = item.url;
      img.alt = '';
      img.loading = 'lazy';
      img.onerror = () => { img.style.visibility = 'hidden'; };
      li.appendChild(img);
    } else {
      const div = document.createElement('div');
      div.className = 'media-video-icon';
      div.innerHTML = `<svg width="22" height="22" viewBox="0 0 24 24" fill="white" xmlns="http://www.w3.org/2000/svg">
        <path d="M8 5v14l11-7z"/>
      </svg>`;
      li.appendChild(div);
    }

    // Info column
    const info = document.createElement('div');
    info.className = 'media-info';

    const fname = document.createElement('div');
    fname.className = 'media-filename';
    fname.textContent = item.filename.replace('instagram-downloads/', '');
    info.appendChild(fname);

    if (item.width && item.height) {
      const dims = document.createElement('div');
      dims.className = 'media-dims';
      dims.textContent = `${item.width} \u00d7 ${item.height}`;
      info.appendChild(dims);
    }

    const badges = document.createElement('div');
    badges.className = 'media-badges';

    const typeBadge = document.createElement('span');
    typeBadge.className = `badge badge-${item.type === 'image' ? 'img' : 'vid'}`;
    typeBadge.textContent = item.type === 'image' ? 'IMG' : 'VID';
    badges.appendChild(typeBadge);

    const srcBadge = document.createElement('span');
    srcBadge.className = `badge badge-${item.source}`;
    srcBadge.textContent = { dom: 'DOM', json: 'JSON', net: 'NET' }[item.source] || item.source.toUpperCase();
    badges.appendChild(srcBadge);

    info.appendChild(badges);
    li.appendChild(info);
    list.appendChild(li);
  });

  // Update count label
  const imageCount = items.filter(i => i.type === 'image').length;
  const videoCount = items.filter(i => i.type === 'video').length;
  const parts = [];
  if (imageCount) parts.push(`${imageCount} image${imageCount !== 1 ? 's' : ''}`);
  if (videoCount) parts.push(`${videoCount} video${videoCount !== 1 ? 's' : ''}`);
  document.getElementById('media-count').textContent = parts.join(', ');
}

// Sequentially download the given items, reporting progress
async function downloadItems(items, allItems) {
  if (items.length === 0) return;

  const status = document.getElementById('download-status');
  const btnSelected = document.getElementById('btn-download-selected');

  btnSelected.disabled = true;
  status.className = '';

  let failed = 0;

  for (let i = 0; i < items.length; i++) {
    status.textContent = `Downloading ${i + 1}\u202f/\u202f${items.length}\u2026`;

    const allIdx = allItems.indexOf(items[i]);
    const itemLi = document.querySelector(`#media-list li[data-idx="${allIdx}"]`);

    try {
      const result = await browser.runtime.sendMessage({
        type: 'DOWNLOAD_ITEM',
        url: items[i].url,
        filename: items[i].filename
      });

      if (!result || !result.success) {
        failed++;
        if (itemLi) itemLi.classList.add('failed');
      }
    } catch {
      failed++;
      if (itemLi) itemLi.classList.add('failed');
    }
  }

  btnSelected.disabled = false;

  const saved = items.length - failed;
  if (failed === 0) {
    status.textContent = `Done \u2014 ${saved} file${saved !== 1 ? 's' : ''} saved.`;
    status.className = 'success';
    setTimeout(() => window.close(), 200);
  } else {
    status.textContent = `${saved} saved, ${failed} failed (highlighted in red).`;
    status.className = 'error';
  }
}

// ── Main ──────────────────────────────────────────────────────────────────────

let allItems = [];

document.addEventListener('DOMContentLoaded', async () => {
  // Verify we are on an Instagram tab
  let tabs;
  try {
    tabs = await browser.tabs.query({ active: true, currentWindow: true });
  } catch {
    showState('state-not-instagram');
    return;
  }

  const tab = tabs[0];
  if (!tab || !tab.url || !tab.url.includes('instagram.com')) {
    showState('state-not-instagram');
    return;
  }

  showState('state-scanning');

  // Fire both queries in parallel; each failure is caught independently
  const [contentResponse, networkResponse] = await Promise.all([
    browser.tabs.sendMessage(tab.id, { type: 'SCAN_MEDIA' }).catch(() => null),
    browser.runtime.sendMessage({ type: 'GET_INTERCEPTED', tabId: tab.id }).catch(() => null)
  ]);

  // If content script couldn't be reached at all, show a helpful error
  if (contentResponse === null && networkResponse === null) {
    document.getElementById('none-found-message').textContent =
      'Could not connect to the page. Try refreshing Instagram and reopening this popup.';
    showState('state-none-found');
    return;
  }

  const contentItems = contentResponse?.items ?? [];
  const networkUrls = networkResponse?.urls ?? [];

  allItems = mergeAndDeduplicate(contentItems, networkUrls);

  // Assign filenames now so download buttons can use them immediately.
  // seqNum is 1-based within allItems (on a post page all items share one post).
  allItems.forEach((item, idx) => {
    item.filename = generateFilename(item, tab.url, idx + 1);
  });

  if (allItems.length === 0) {
    showState('state-none-found');
    return;
  }

  renderMediaList(allItems, tab.url);
  showState('state-results');

  // Show thumbnail-quality warning on profile and explore pages
  const isGridPage = (
    !tab.url.match(/\/(p|reel|tv)\//) &&
    (tab.url.includes('/explore') || tab.url.match(/instagram\.com\/[^/?#]+\/?(\?|#|$)/))
  );
  if (isGridPage) {
    document.getElementById('thumbnail-note').classList.remove('hidden');
  }

  // Select-all toggle
  document.getElementById('select-all').addEventListener('change', (e) => {
    document.querySelectorAll('#media-list input[type="checkbox"]')
      .forEach(cb => { cb.checked = e.target.checked; });
    document.getElementById('btn-download-selected').disabled = !e.target.checked;
  });

  document.getElementById('btn-download-selected').addEventListener('click', () => {
    const checkboxes = document.querySelectorAll('#media-list input[type="checkbox"]');
    const selected = allItems.filter((_, idx) => checkboxes[idx]?.checked);
    downloadItems(selected, allItems);
  });
});
