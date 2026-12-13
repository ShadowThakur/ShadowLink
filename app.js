(() => {
  'use strict';

  // --- ISO/IEC 18004 QR Code Generator (Versions 1-10, Byte Mode, EC-M with automatic EC-L fallback) ---
  const EC_BITS = { L: 0b01, M: 0b00, Q: 0b11, H: 0b10 };
  const ALIGN_TABLE = {
    1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30],
    6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50],
  };
  const EC_BLOCKS = {
    L: {
      1: [7, 1, 19, 0, 0],
      2: [10, 1, 34, 0, 0],
      3: [15, 1, 55, 0, 0],
      4: [20, 1, 80, 0, 0],
      5: [26, 1, 108, 0, 0],
      6: [18, 2, 68, 0, 0],
      7: [20, 2, 78, 0, 0],
      8: [24, 2, 97, 0, 0],
      9: [30, 2, 116, 0, 0],
      10: [18, 2, 68, 2, 69],
    },
    M: {
      1: [10, 1, 16, 0, 0],
      2: [16, 1, 28, 0, 0],
      3: [26, 1, 44, 0, 0],
      4: [18, 2, 32, 0, 0],
      5: [24, 2, 43, 0, 0],
      6: [16, 4, 27, 0, 0],
      7: [18, 4, 31, 0, 0],
      8: [22, 2, 38, 2, 39],
      9: [22, 3, 36, 2, 37],
      10: [26, 4, 43, 1, 44],
    },
  };

  const QR_THEMES = {
    ivory: { fg: '#1A1A18', bg: '#FAF8F5' },
    print: { fg: '#000000', bg: '#FFFFFF' },
  };

  const GF_EXP = new Uint8Array(512);
  const GF_LOG = new Uint8Array(256);
  let gfVal = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = gfVal;
    GF_LOG[gfVal] = i;
    gfVal = (gfVal << 1) ^ (gfVal & 0x80 ? 0x11d : 0);
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
  const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]]);

  function rsRemainder(data, ecLen) {
    let poly = [1];
    for (let i = 0; i < ecLen; i++) {
      const next = new Array(poly.length + 1).fill(0);
      for (let j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], GF_EXP[i]);
      }
      poly = next;
    }
    const res = new Uint8Array(data.length + ecLen);
    res.set(data);
    for (let i = 0; i < data.length; i++) {
      const c = res[i];
      if (c !== 0) {
        for (let j = 0; j < poly.length; j++) {
          res[i + j] ^= gfMul(poly[j], c);
        }
      }
    }
    return res.slice(data.length);
  }

  function formatBits(ecLevel, mask) {
    const data = ((EC_BITS[ecLevel] ?? 0) << 3) | (mask & 7);
    let d = data << 10;
    for (let bit = 14; bit >= 10; bit--) {
      if ((d >> bit) & 1) d ^= 0x537 << (bit - 10);
    }
    return ((data << 10) | d) ^ 0x5412;
  }

  function versionBits(version) {
    let d = version << 12;
    for (let bit = 17; bit >= 12; bit--) {
      if ((d >> bit) & 1) d ^= 0x1f25 << (bit - 12);
    }
    return (version << 12) | d;
  }

  function maskHit(mask, r, c) {
    if (mask === 0) return (r + c) % 2 === 0;
    if (mask === 1) return r % 2 === 0;
    if (mask === 2) return c % 3 === 0;
    if (mask === 3) return (r + c) % 3 === 0;
    if (mask === 4) return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    if (mask === 5) return ((r * c) % 2) + ((r * c) % 3) === 0;
    if (mask === 6) return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }

  function evaluatePenalty(grid, size) {
    let p = 0;
    const at = (r, c) => grid[r * size + c];
    for (let i = 0; i < size; i++) {
      let rr = 1;
      let cr = 1;
      for (let j = 1; j < size; j++) {
        if (at(i, j) === at(i, j - 1)) rr++;
        else { if (rr >= 5) p += 3 + (rr - 5); rr = 1; }
        if (at(j, i) === at(j - 1, i)) cr++;
        else { if (cr >= 5) p += 3 + (cr - 5); cr = 1; }
      }
      if (rr >= 5) p += 3 + (rr - 5);
      if (cr >= 5) p += 3 + (cr - 5);
    }
    for (let r = 0; r < size - 1; r++) {
      for (let c = 0; c < size - 1; c++) {
        const val = at(r, c);
        if (val === at(r, c + 1) && val === at(r + 1, c) && val === at(r + 1, c + 1)) p += 3;
      }
    }
    let dark = 0;
    for (let i = 0; i < grid.length; i++) if (grid[i]) dark++;
    p += Math.min(Math.floor(Math.abs((dark * 100) / grid.length - 50) / 5), 10) * 10;
    return p;
  }

  function encodeQr(text) {
    const bytes = new TextEncoder().encode(text);
    let ecLevel = '';
    let version = 0;

    for (const candidateEc of ['M', 'L']) {
      const table = EC_BLOCKS[candidateEc];
      for (let ver = 1; ver <= 10; ver++) {
        const [, g1c, g1d, g2c, g2d] = table[ver];
        const maxBytes = Math.floor(((g1c * g1d + g2c * g2d) * 8 - (4 + (ver >= 10 ? 16 : 8))) / 8);
        if (bytes.length <= maxBytes) {
          ecLevel = candidateEc;
          version = ver;
          break;
        }
      }
      if (version) break;
    }

    if (!version) {
      throw new Error(`Input (${bytes.length} bytes) exceeds 271-byte direct QR limit.`);
    }

    const table = EC_BLOCKS[ecLevel];
    const size = 17 + 4 * version;
    const [ecLen, g1Count, g1Data, g2Count, g2Data] = table[version];
    const totalDataBytes = g1Count * g1Data + g2Count * g2Data;

    const bits = [];
    const pushBits = (val, len) => {
      for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
    };
    pushBits(0b0100, 4);
    pushBits(bytes.length, version >= 10 ? 16 : 8);
    for (const b of bytes) pushBits(b, 8);
    const capBits = totalDataBytes * 8;
    for (let i = 0; i < 4 && bits.length < capBits; i++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);

    const dataBytes = new Uint8Array(totalDataBytes);
    for (let i = 0; i < bits.length; i += 8) {
      let val = 0;
      for (let b = 0; b < 8; b++) val = (val << 1) | (bits[i + b] || 0);
      dataBytes[i >> 3] = val;
    }
    let idx = bits.length >> 3;
    let tog = true;
    while (idx < totalDataBytes) {
      dataBytes[idx++] = tog ? 0xec : 0x11;
      tog = !tog;
    }

    const blocks = [];
    const ecBlocks = [];
    let off = 0;
    for (let i = 0; i < g1Count; i++) {
      const s = dataBytes.slice(off, off + g1Data);
      blocks.push(s);
      ecBlocks.push(rsRemainder(s, ecLen));
      off += g1Data;
    }
    for (let i = 0; i < g2Count; i++) {
      const s = dataBytes.slice(off, off + g2Data);
      blocks.push(s);
      ecBlocks.push(rsRemainder(s, ecLen));
      off += g2Data;
    }

    const streamBits = [];
    const maxData = Math.max(g1Data, g2Data);
    for (let i = 0; i < maxData; i++) {
      for (const b of blocks) {
        if (i < b.length) for (let k = 7; k >= 0; k--) streamBits.push((b[i] >> k) & 1);
      }
    }
    for (let i = 0; i < ecLen; i++) {
      for (const e of ecBlocks) {
        for (let k = 7; k >= 0; k--) streamBits.push((e[i] >> k) & 1);
      }
    }

    const base = new Uint8Array(size * size);
    const reserved = new Uint8Array(size * size);
    const setFunc = (r, c, val) => {
      if (r < 0 || c < 0 || r >= size || c >= size) return;
      base[r * size + c] = val ? 1 : 0;
      reserved[r * size + c] = 1;
    };
    const placeFinder = (sr, sc) => {
      for (let dr = -1; dr <= 7; dr++) {
        for (let dc = -1; dc <= 7; dc++) {
          const r = sr + dr;
          const c = sc + dc;
          if (r < 0 || c < 0 || r >= size || c >= size) continue;
          const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
          const ring = inOuter && (dr === 0 || dr === 6 || dc === 0 || dc === 6);
          const core = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
          setFunc(r, c, ring || core ? 1 : 0);
        }
      }
    };
    placeFinder(0, 0);
    placeFinder(0, size - 7);
    placeFinder(size - 7, 0);

    const align = ALIGN_TABLE[version] || [];
    for (const ar of align) {
      for (const ac of align) {
        if (reserved[ar * size + ac]) continue;
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) {
            setFunc(ar + dr, ac + dc, Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0) ? 1 : 0);
          }
        }
      }
    }
    for (let i = 8; i <= size - 9; i++) {
      setFunc(6, i, i % 2 === 0 ? 1 : 0);
      setFunc(i, 6, i % 2 === 0 ? 1 : 0);
    }
    setFunc(size - 8, 8, 1);
    for (let i = 0; i <= 8; i++) {
      if (i !== 6) {
        reserved[8 * size + i] = 1;
        reserved[i * size + 8] = 1;
      }
    }
    for (let i = size - 8; i < size; i++) reserved[8 * size + i] = 1;
    for (let i = size - 7; i < size; i++) reserved[i * size + 8] = 1;

    if (version >= 7) {
      const vb = versionBits(version);
      for (let i = 0; i < 18; i++) {
        const bit = (vb >> i) & 1;
        const a = size - 11 + (i % 3);
        const b = Math.floor(i / 3);
        setFunc(a, b, bit);
        setFunc(b, a, bit);
      }
    }

    let bestGrid = base;
    let bestScore = Infinity;
    for (let mask = 0; mask < 8; mask++) {
      const grid = base.slice();
      let bitIdx = 0;
      let upward = true;
      for (let col = size - 1; col >= 1; col -= 2) {
        if (col === 6) col--;
        for (let i = 0; i < size; i++) {
          const r = upward ? size - 1 - i : i;
          for (let dx = 0; dx < 2; dx++) {
            const c = col - dx;
            if (reserved[r * size + c]) continue;
            grid[r * size + c] = (bitIdx < streamBits.length ? streamBits[bitIdx++] : 0) ^ (maskHit(mask, r, c) ? 1 : 0);
          }
        }
        upward = !upward;
      }
      const fmt = formatBits(ecLevel, mask);
      for (let i = 0; i < 15; i++) {
        const bit = (fmt >> i) & 1;
        if (i < 6) grid[i * size + 8] = bit;
        else if (i === 6) grid[7 * size + 8] = bit;
        else if (i === 7) grid[8 * size + 8] = bit;
        else if (i === 8) grid[8 * size + 7] = bit;
        else grid[8 * size + (14 - i)] = bit;
        if (i < 8) grid[8 * size + (size - 1 - i)] = bit;
        else grid[(size - 15 + i) * size + 8] = bit;
      }
      const sc = evaluatePenalty(grid, size);
      if (sc < bestScore) {
        bestScore = sc;
        bestGrid = grid;
      }
    }
    return { version, size, ecLevel, byteLength: bytes.length, modules: bestGrid };
  }

  function buildQrSvg(matrix, themeKey = 'ivory', margin = 4) {
    const palette = QR_THEMES[themeKey] || QR_THEMES.ivory;
    const total = matrix.size + margin * 2;
    const rects = [];
    for (let r = 0; r < matrix.size; r++) {
      for (let c = 0; c < matrix.size; c++) {
        if (matrix.modules[r * matrix.size + c]) {
          rects.push(`<rect x="${c + margin}" y="${r + margin}" width="1" height="1"/>`);
        }
      }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="512" height="512" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="${palette.bg}"/><g fill="${palette.fg}">${rects.join('')}</g></svg>`;
  }

  function renderQrPngDataUrl(matrix, themeKey = 'ivory', margin = 4, targetPx = 1024) {
    const palette = QR_THEMES[themeKey] || QR_THEMES.ivory;
    const total = matrix.size + margin * 2;
    const modulePx = Math.max(8, Math.floor(targetPx / total));
    const px = total * modulePx;
    const canvas = document.createElement('canvas');
    canvas.width = px;
    canvas.height = px;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    ctx.fillStyle = palette.bg;
    ctx.fillRect(0, 0, px, px);
    ctx.fillStyle = palette.fg;
    for (let r = 0; r < matrix.size; r++) {
      for (let c = 0; c < matrix.size; c++) {
        if (matrix.modules[r * matrix.size + c]) {
          ctx.fillRect((c + margin) * modulePx, (r + margin) * modulePx, modulePx, modulePx);
        }
      }
    }
    return canvas.toDataURL('image/png');
  }

  function triggerSvgDownload(svgMarkup, filename) {
    if (!svgMarkup) return;
    const blob = new Blob([svgMarkup], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function triggerPngDownload(matrix, themeKey, filename) {
    if (!matrix) return;
    const pngUrl = renderQrPngDataUrl(matrix, themeKey, 4, 1024);
    if (!pngUrl) return;
    const a = document.createElement('a');
    a.href = pngUrl;
    a.download = filename;
    a.click();
  }

  // --- URL Validation (matches backend anti-phishing rules for Short Link + QR mode) ---
  const SELF_DOMAINS = new Set([
    'shadow-qr.netlify.app',
    'go.shadowthakur.in',
    'link.shadowthakur.in',
    'qr.shadowthakur.in',
  ]);

  const NESTED_SHORTENERS = new Set([
    'bit.ly',
    'tinyurl.com',
    't.co',
    'goo.gl',
    'ow.ly',
    'is.gd',
    'buff.ly',
    'cutt.ly',
    'rebrand.ly',
    'rb.gy',
    'shorturl.at',
    'tiny.cc',
  ]);

  const HIGH_ABUSE_TLDS = ['.tk', '.ml', '.ga', '.cf', '.gq'];
  const DANGEROUS_EXT_RE = /\.(?:exe|apk|scr|bat|cmd|msi|vbs|ps1|dmg|iso)$/i;

  function isBlockedHost(hostname) {
    const lower = hostname.toLowerCase().replace(/\.$/, '');
    if (!lower) return true;
    if (
      lower === 'localhost' ||
      lower.endsWith('.localhost') ||
      lower.endsWith('.local') ||
      lower.endsWith('.internal') ||
      lower.endsWith('.arpa')
    ) {
      return true;
    }
    for (const domain of SELF_DOMAINS) {
      if (lower === domain || lower.endsWith(`.${domain}`)) return true;
    }
    const currentHost = window.location.hostname.toLowerCase();
    if (currentHost && currentHost !== 'localhost' && currentHost !== '127.0.0.1' && lower === currentHost) {
      return true;
    }
    if (/^(0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(lower)) return true;
    if (/^\d+\.\d+\.\d+\.\d+$/.test(lower)) return true;
    if (lower.startsWith('[') || lower.includes(':')) return true;
    if (!lower.includes('.')) return true;
    return false;
  }

  function isNestedShortenerHost(hostname) {
    const lower = hostname.toLowerCase().replace(/\.$/, '');
    for (const domain of NESTED_SHORTENERS) {
      if (lower === domain || lower.endsWith(`.${domain}`)) return true;
    }
    return false;
  }

  function validateUrlInput(rawValue, isAdminMode = false) {
    const trimmed = rawValue.trim();
    if (!trimmed) {
      return { ok: false, error: 'Enter a destination URL to shorten.' };
    }
    if (trimmed.length > 2048) {
      return { ok: false, error: 'URL must be 2048 characters or fewer.' };
    }
    const explicitScheme = trimmed.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/);
    if (explicitScheme && !/^https?$/i.test(explicitScheme[1])) {
      return { ok: false, error: 'Only http:// and https:// URLs are supported.' };
    }
    const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    let parsed;
    try {
      parsed = new URL(normalized);
    } catch {
      return { ok: false, error: 'Enter a valid web address such as https://example.com.' };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, error: 'Only http:// and https:// URLs are supported.' };
    }
    if (parsed.username || parsed.password) {
      return { ok: false, error: 'URLs with embedded credentials are not allowed.' };
    }
    if (isBlockedHost(parsed.hostname)) {
      return { ok: false, error: 'Direct IP addresses, local hosts, and ShadowLink links cannot be shortened.' };
    }
    if (isNestedShortenerHost(parsed.hostname)) {
      return { ok: false, error: 'Nested URL shortener links are not allowed.' };
    }
    if (DANGEROUS_EXT_RE.test(parsed.pathname.replace(/\/+$/, ''))) {
      return { ok: false, error: 'Direct links to executable or disk image files are not allowed.' };
    }
    const hostLower = parsed.hostname.toLowerCase().replace(/\.$/, '');
    if (!isAdminMode && HIGH_ABUSE_TLDS.some((tld) => hostLower.endsWith(tld))) {
      return { ok: false, error: 'Links on this domain extension are restricted for public shortening.' };
    }
    return { ok: true, url: parsed.toString() };
  }

  // --- Legacy #r= and ?u= Redirect Compatibility ---
  function decodeShortToken(token) {
    try {
      const clean = token.trim().replace(/-/g, '+').replace(/_/g, '/');
      const pad = clean + '==='.slice((clean.length + 3) % 4);
      const bin = atob(pad);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const str = new TextDecoder().decode(bytes);
      const url = str.startsWith('s:') ? `https://${str.slice(2)}` : str.startsWith('h:') ? `http://${str.slice(2)}` : str;
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      if (isBlockedHost(parsed.hostname)) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  let legacyRedirectTimer = null;

  function checkLegacyRedirect() {
    const hashMatch = window.location.hash.match(/^#r=([A-Za-z0-9_-]+)$/);
    const queryToken = new URLSearchParams(window.location.search).get('u');
    const legacyToken = hashMatch?.[1] || queryToken;
    if (!legacyToken) return;

    const parsedDest = decodeShortToken(legacyToken);
    const card = document.getElementById('redirect-card');
    const hostEl = document.getElementById('redirect-host');
    const targetEl = document.getElementById('redirect-target');
    const goEl = document.getElementById('redirect-go');
    const countEl = document.getElementById('redirect-countdown');
    const cancelEl = document.getElementById('redirect-cancel');

    if (parsedDest && card && targetEl && goEl) {
      if (legacyRedirectTimer) window.clearTimeout(legacyRedirectTimer);
      card.hidden = false;
      if (hostEl) hostEl.textContent = parsedDest.hostname;
      targetEl.textContent = parsedDest.toString();
      goEl.setAttribute('href', parsedDest.toString());
      if (countEl) countEl.textContent = 'Redirecting automatically...';
      legacyRedirectTimer = window.setTimeout(() => {
        window.location.replace(parsedDest.toString());
      }, 1200);
      cancelEl?.addEventListener(
        'click',
        () => {
          if (legacyRedirectTimer) window.clearTimeout(legacyRedirectTimer);
          if (countEl) countEl.textContent = 'Auto-redirect cancelled.';
        },
        { once: true },
      );
    }
  }

  checkLegacyRedirect();
  window.addEventListener('hashchange', checkLegacyRedirect);

  // --- Shared Contrast State ---
  let activeQrTheme = 'ivory';
  const contrastPills = document.querySelectorAll('[data-qr-theme]');

  function syncContrastButtons() {
    contrastPills.forEach((btn) => {
      const active = (btn.getAttribute('data-qr-theme') || 'ivory') === activeQrTheme;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  }

  // --- Three-Mode Accessible Tab Switcher ---
  const tabs = Array.from(document.querySelectorAll('.mode-tab[role="tab"]'));
  const panels = Array.from(document.querySelectorAll('.mode-panel[role="tabpanel"]'));
  const panelShort = document.getElementById('panel-short');

  let activeShortMode = 'short-only';
  let linkOnlyQrRevealed = false;

  // --- Modes 1 & 2: Short Link Only / Short Link + QR ---
  const form = document.getElementById('shorten-form');
  const urlInput = document.getElementById('url-input');
  const urlWrap = urlInput?.closest('.url-input-wrap');
  const urlActionBtn = document.getElementById('url-action-btn');
  const pasteIcon = document.getElementById('url-action-icon-paste');
  const clearIcon = document.getElementById('url-action-icon-clear');
  const urlActionText = document.getElementById('url-action-text');
  const urlError = document.getElementById('url-error');
  const formError = document.getElementById('form-error');

  const expiryFieldset = document.querySelector('.expiry-segmented');
  const adminToggleBtn = document.getElementById('admin-toggle-btn');
  const adminPanel = document.getElementById('admin-panel');
  const adminPinInput = document.getElementById('admin-pin');
  const customSlugInput = document.getElementById('custom-slug');
  const permanentSegment = document.getElementById('permanent-segment');
  const permanentRadio = document.getElementById('expiry-permanent');
  const default24hRadio = document.querySelector('input[name="expiry"][value="24h"]');

  const submitBtn = document.getElementById('submit-btn');
  const submitSpinner = document.getElementById('submit-spinner');
  const submitLabel = document.getElementById('submit-label');
  const turnstileContainer = document.getElementById('turnstile-container');

  const resultStage = document.getElementById('result-stage');
  const resultExpiryBadge = document.getElementById('result-expiry-badge');
  const resultCountdown = document.getElementById('result-countdown');
  const resultShortUrl = document.getElementById('result-short-url');
  const resultDestination = document.getElementById('result-destination');
  const openLinkBtn = document.getElementById('open-link-btn');
  const toggleQrBtn = document.getElementById('toggle-qr-btn');
  const toggleQrLabel = document.getElementById('toggle-qr-label');
  const shortContrastRow = document.getElementById('short-contrast-row');
  const shortDownloadActions = document.getElementById('short-download-actions');
  const qrColumn = document.getElementById('qr-column');
  const copyBtn = document.getElementById('copy-btn');
  const copyIcon = document.getElementById('copy-icon');
  const checkIcon = document.getElementById('check-icon');
  const copyLabel = document.getElementById('copy-label');
  const qrHost = document.getElementById('qr-host');
  const downloadPngBtn = document.getElementById('download-png-btn');
  const downloadSvgBtn = document.getElementById('download-svg-btn');

  function syncShortModeDisplay() {
    const isLinkOnlyMode = activeShortMode === 'short-only';
    const showQrNow = !isLinkOnlyMode || linkOnlyQrRevealed;

    if (submitLabel && !submitBtn?.disabled) {
      submitLabel.textContent = isLinkOnlyMode ? 'Shorten Link' : 'Shorten & Generate QR';
    }

    if (toggleQrBtn) {
      toggleQrBtn.hidden = !isLinkOnlyMode;
      toggleQrBtn.setAttribute('aria-expanded', String(linkOnlyQrRevealed));
    }
    if (toggleQrLabel) {
      toggleQrLabel.textContent = linkOnlyQrRevealed ? 'Hide QR Code' : 'Show QR Code';
    }

    resultStage?.classList.toggle('is-link-only', !showQrNow);
    resultStage?.setAttribute(
      'aria-label',
      showQrNow ? 'Generated short link and QR code' : 'Generated short link result',
    );
    if (shortContrastRow) shortContrastRow.hidden = !showQrNow;
    if (shortDownloadActions) shortDownloadActions.hidden = !showQrNow;
    if (qrColumn) qrColumn.hidden = !showQrNow;
  }

  function activateModeTab(nextTab, moveFocus = false) {
    if (!nextTab) return;
    const targetId = nextTab.getAttribute('aria-controls');
    const mode = nextTab.getAttribute('data-studio-mode') || 'short-only';

    tabs.forEach((tab) => {
      const selected = tab === nextTab;
      tab.classList.toggle('is-active', selected);
      tab.setAttribute('aria-selected', String(selected));
      tab.setAttribute('tabindex', selected ? '0' : '-1');
    });

    if (targetId === 'panel-short' && panelShort) {
      panelShort.setAttribute('aria-labelledby', nextTab.id);
    }

    panels.forEach((panel) => {
      panel.hidden = panel.id !== targetId;
    });

    if (mode === 'short-only' || mode === 'short-qr') {
      activeShortMode = mode;
      if (mode === 'short-only') {
        linkOnlyQrRevealed = false;
      }
      syncShortModeDisplay();
    }

    if (moveFocus) nextTab.focus();
  }

  tabs.forEach((tab, index) => {
    tab.addEventListener('click', () => activateModeTab(tab, false));
    tab.addEventListener('keydown', (e) => {
      let nextIdx = -1;
      if (e.key === 'ArrowRight') nextIdx = (index + 1) % tabs.length;
      else if (e.key === 'ArrowLeft') nextIdx = (index - 1 + tabs.length) % tabs.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = tabs.length - 1;
      if (nextIdx >= 0) {
        e.preventDefault();
        activateModeTab(tabs[nextIdx], true);
      }
    });
  });

  let hasInteractedWithUrl = false;
  let adminOpen = false;
  let shortMatrix = null;
  let shortSvg = '';
  let activeSlug = 'shadowlink';
  let activeExpiresMs = null;
  let countdownTimer = null;
  let copyTimer = null;
  let turnstileWidgetId = null;
  let turnstileToken = '';

  const turnstileSiteKey = (
    (typeof window.SHADOWLINK_TURNSTILE_SITE_KEY === 'string' && window.SHADOWLINK_TURNSTILE_SITE_KEY) ||
    (typeof window.SHADOWQR_TURNSTILE_SITE_KEY === 'string' && window.SHADOWQR_TURNSTILE_SITE_KEY) ||
    document.querySelector('meta[name="turnstile-site-key"]')?.getAttribute('content') ||
    ''
  ).trim();

  function initTurnstile() {
    if (!turnstileSiteKey || !turnstileContainer) return;
    turnstileContainer.hidden = false;
    const renderWidget = () => {
      if (!window.turnstile || turnstileWidgetId !== null) return;
      turnstileWidgetId = window.turnstile.render(turnstileContainer, {
        sitekey: turnstileSiteKey,
        theme: 'light',
        appearance: 'interaction-only',
        callback: (token) => {
          turnstileToken = token || '';
        },
        'expired-callback': () => {
          turnstileToken = '';
        },
        'error-callback': () => {
          turnstileToken = '';
        },
      });
    };

    if (window.turnstile) {
      renderWidget();
      return;
    }

    const script = document.createElement('script');
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    script.async = true;
    script.defer = true;
    script.onload = renderWidget;
    document.head.appendChild(script);
  }

  function syncUrlActionButton() {
    if (!urlInput || !urlActionBtn || !urlActionText || !pasteIcon || !clearIcon) return;
    const hasValue = urlInput.value.trim().length > 0;
    pasteIcon.toggleAttribute('hidden', hasValue);
    clearIcon.toggleAttribute('hidden', !hasValue);
    urlActionText.textContent = hasValue ? 'Clear' : 'Paste';
    urlActionBtn.setAttribute('aria-label', hasValue ? 'Clear URL input' : 'Paste URL from clipboard');
  }

  function setUrlError(message) {
    if (!urlInput || !urlWrap || !urlError) return;
    if (message) {
      urlWrap.classList.add('is-invalid');
      urlInput.setAttribute('aria-invalid', 'true');
      urlInput.setAttribute('aria-describedby', 'url-error');
      urlError.textContent = message;
      urlError.hidden = false;
    } else {
      urlWrap.classList.remove('is-invalid');
      urlInput.setAttribute('aria-invalid', 'false');
      urlInput.removeAttribute('aria-describedby');
      urlError.textContent = '';
      urlError.hidden = true;
    }
  }

  function setFormError(message) {
    if (!formError) return;
    if (message) {
      formError.textContent = message;
      formError.hidden = false;
    } else {
      formError.textContent = '';
      formError.hidden = true;
    }
  }

  function setAdminExpanded(open) {
    adminOpen = open;
    adminToggleBtn?.setAttribute('aria-expanded', String(open));
    if (adminPanel) adminPanel.hidden = !open;
    if (adminPinInput) adminPinInput.disabled = !open;
    if (customSlugInput) customSlugInput.disabled = !open;
    if (permanentSegment) permanentSegment.hidden = !open;
    if (permanentRadio) permanentRadio.disabled = !open;
    expiryFieldset?.classList.toggle('has-admin', open);

    if (open) {
      adminPinInput?.focus();
    } else {
      if (permanentRadio?.checked && default24hRadio) {
        default24hRadio.checked = true;
      }
      if (adminPinInput) adminPinInput.value = '';
      if (customSlugInput) customSlugInput.value = '';
    }
  }

  function formatExpiryBadge(expiry, expiresAt) {
    if (expiry === 'permanent' || !expiresAt) {
      return { text: 'Permanent link', permanent: true };
    }
    const dt = new Date(expiresAt);
    if (Number.isNaN(dt.getTime())) {
      return { text: `Expires in ${expiry}`, permanent: false };
    }
    const formatted = new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(dt);
    return { text: `Expires ${formatted}`, permanent: false };
  }

  function updateCountdown() {
    if (!resultCountdown) return;
    if (activeExpiresMs === null) {
      resultCountdown.textContent = 'No expiration';
      return;
    }
    const remainingSec = Math.max(0, Math.floor((activeExpiresMs - Date.now()) / 1000));
    if (remainingSec <= 0) {
      resultCountdown.textContent = 'Expired';
      if (countdownTimer) {
        window.clearInterval(countdownTimer);
        countdownTimer = null;
      }
      return;
    }
    const hrs = Math.floor(remainingSec / 3600);
    const mins = Math.floor((remainingSec % 3600) / 60);
    const secs = remainingSec % 60;
    const pad = (n) => String(n).padStart(2, '0');
    resultCountdown.textContent = `${pad(hrs)}:${pad(mins)}:${pad(secs)} left`;
  }

  function renderShortQrPreview() {
    if (!shortMatrix || !qrHost) return;
    shortSvg = buildQrSvg(shortMatrix, activeQrTheme, 4);
    qrHost.setAttribute('data-theme', activeQrTheme);
    qrHost.innerHTML = shortSvg;
  }

  function renderResult(data) {
    if (!resultStage || !resultShortUrl || !resultExpiryBadge || !qrHost) return;
    const shortUrl = data.short_url;
    activeSlug = data.slug || 'shadowlink';
    shortMatrix = encodeQr(shortUrl);

    resultShortUrl.textContent = shortUrl;
    resultShortUrl.href = shortUrl;
    if (openLinkBtn) {
      openLinkBtn.href = shortUrl;
    }
    if (resultDestination) {
      resultDestination.textContent = data.target_url;
      resultDestination.title = data.target_url;
    }

    const badge = formatExpiryBadge(data.expiry, data.expires_at);
    resultExpiryBadge.textContent = badge.text;
    resultExpiryBadge.classList.toggle('expiry-badge--permanent', badge.permanent);

    if (countdownTimer) {
      window.clearInterval(countdownTimer);
      countdownTimer = null;
    }
    if (data.expiry === 'permanent' || !data.expires_at) {
      activeExpiresMs = null;
      updateCountdown();
    } else {
      const parsedMs = Date.parse(data.expires_at);
      activeExpiresMs = Number.isNaN(parsedMs) ? null : parsedMs;
      updateCountdown();
      if (activeExpiresMs !== null) {
        countdownTimer = window.setInterval(updateCountdown, 1000);
      }
    }

    linkOnlyQrRevealed = false;
    renderShortQrPreview();
    syncShortModeDisplay();
    resultStage.hidden = false;

    if (copyTimer) window.clearTimeout(copyTimer);
    copyBtn?.classList.remove('is-copied');
    copyIcon?.removeAttribute('hidden');
    checkIcon?.setAttribute('hidden', '');
    if (copyLabel) copyLabel.textContent = 'Copy';
  }

  urlInput?.addEventListener('blur', () => {
    const val = urlInput.value.trim();
    if (!val) {
      if (hasInteractedWithUrl) setUrlError('Enter a destination URL to shorten.');
      return;
    }
    hasInteractedWithUrl = true;
    const check = validateUrlInput(val, adminOpen && Boolean(adminPinInput?.value));
    if (check.ok) {
      urlInput.value = check.url;
      setUrlError('');
    } else {
      setUrlError(check.error);
    }
    syncUrlActionButton();
  });

  urlInput?.addEventListener('input', () => {
    syncUrlActionButton();
    setFormError('');
    if (urlInput.value.trim().length > 0) hasInteractedWithUrl = true;
    if (urlWrap?.classList.contains('is-invalid')) {
      const check = validateUrlInput(urlInput.value, adminOpen && Boolean(adminPinInput?.value));
      if (check.ok || !urlInput.value.trim()) setUrlError('');
    }
  });

  urlActionBtn?.addEventListener('click', async () => {
    if (!urlInput) return;
    if (urlInput.value.trim().length > 0) {
      urlInput.value = '';
      hasInteractedWithUrl = false;
      setUrlError('');
      setFormError('');
      syncUrlActionButton();
      urlInput.focus();
      return;
    }

    if (!navigator.clipboard?.readText) {
      setUrlError('Clipboard paste is unavailable here. Paste manually with Ctrl+V.');
      urlInput.focus();
      return;
    }

    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (!text) {
        setUrlError('Your clipboard is empty.');
        urlInput.focus();
        return;
      }
      hasInteractedWithUrl = true;
      const check = validateUrlInput(text, adminOpen && Boolean(adminPinInput?.value));
      urlInput.value = check.ok ? check.url : text;
      setUrlError(check.ok ? '' : check.error);
      syncUrlActionButton();
      urlInput.focus();
    } catch {
      setUrlError('Clipboard permission denied. Paste manually into the field.');
      urlInput.focus();
    }
  });

  adminToggleBtn?.addEventListener('click', () => {
    setFormError('');
    setAdminExpanded(!adminOpen);
  });

  form?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!urlInput || !submitBtn || !submitLabel) return;

    setFormError('');
    hasInteractedWithUrl = true;
    const urlCheck = validateUrlInput(urlInput.value, adminOpen && Boolean(adminPinInput?.value));
    if (!urlCheck.ok) {
      setUrlError(urlCheck.error);
      urlInput.focus();
      return;
    }
    urlInput.value = urlCheck.url;
    setUrlError('');

    const selectedExpiry = form.querySelector('input[name="expiry"]:checked')?.value || '24h';
    const payload = {
      target_url: urlCheck.url,
      expiry: selectedExpiry,
    };

    if (adminOpen) {
      const pin = adminPinInput?.value ?? '';
      const slug = customSlugInput?.value.trim() ?? '';
      if (slug && !/^[A-Za-z0-9_-]{2,32}$/.test(slug)) {
        setFormError('Custom slug must be 2 to 32 characters (letters, numbers, - or _).');
        customSlugInput?.focus();
        return;
      }
      if ((selectedExpiry === 'permanent' || slug) && !pin) {
        setFormError('Enter your Admin PIN to use custom slugs or permanent expiry.');
        adminPinInput?.focus();
        return;
      }
      if (pin) payload.admin_pin = pin;
      if (slug) payload.custom_slug = slug;
    }

    if (turnstileSiteKey) {
      const widgetToken =
        turnstileToken ||
        (window.turnstile && turnstileWidgetId !== null ? window.turnstile.getResponse(turnstileWidgetId) : '') ||
        turnstileContainer?.querySelector('input[name="cf-turnstile-response"]')?.value ||
        '';
      if (widgetToken) {
        payload['cf-turnstile-response'] = widgetToken;
      }
    }

    submitBtn.disabled = true;
    submitBtn.setAttribute('aria-busy', 'true');
    submitSpinner?.removeAttribute('hidden');
    submitLabel.textContent = 'Shortening...';

    try {
      const res = await fetch('/api/shorten', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setFormError(body.error || 'Could not shorten link. Please try again.');
        return;
      }

      renderResult(body);
    } catch {
      setFormError('Network error while contacting the shortener. Please try again.');
    } finally {
      submitBtn.disabled = false;
      submitBtn.removeAttribute('aria-busy');
      submitSpinner?.setAttribute('hidden', '');
      syncShortModeDisplay();
      if (turnstileSiteKey && window.turnstile && turnstileWidgetId !== null) {
        turnstileToken = '';
        window.turnstile.reset(turnstileWidgetId);
      }
    }
  });

  toggleQrBtn?.addEventListener('click', () => {
    linkOnlyQrRevealed = !linkOnlyQrRevealed;
    syncShortModeDisplay();
  });

  async function copyTextToClipboard(text) {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }
    const helper = document.createElement('textarea');
    helper.value = text;
    helper.setAttribute('readonly', '');
    helper.className = 'visually-hidden';
    document.body.appendChild(helper);
    helper.select();
    const copied = document.execCommand('copy');
    helper.remove();
    if (!copied) throw new Error('Copy failed');
  }

  copyBtn?.addEventListener('click', async () => {
    const shortUrl = resultShortUrl?.textContent?.trim();
    if (!shortUrl) return;
    try {
      await copyTextToClipboard(shortUrl);
      copyBtn.classList.add('is-copied');
      copyIcon?.setAttribute('hidden', '');
      checkIcon?.removeAttribute('hidden');
      if (copyLabel) copyLabel.textContent = 'Copied';
      if (copyTimer) window.clearTimeout(copyTimer);
      copyTimer = window.setTimeout(() => {
        copyBtn.classList.remove('is-copied');
        copyIcon?.removeAttribute('hidden');
        checkIcon?.setAttribute('hidden', '');
        if (copyLabel) copyLabel.textContent = 'Copy';
      }, 1800);
    } catch {
      setFormError('Unable to access clipboard. Copy the link directly.');
    }
  });

  downloadSvgBtn?.addEventListener('click', () => {
    triggerSvgDownload(shortSvg, `shadowlink-${activeSlug}.svg`);
  });

  downloadPngBtn?.addEventListener('click', () => {
    triggerPngDownload(shortMatrix, activeQrTheme, `shadowlink-${activeSlug}-1024px.png`);
  });

  // --- Mode 2: Direct QR Only (Instant Client-Side, Live Preview, Zero DB) ---
  const directInput = document.getElementById('direct-input');
  const directWrap = document.getElementById('direct-input-wrap');
  const directActionBtn = document.getElementById('direct-action-btn');
  const directPasteIcon = document.getElementById('direct-action-icon-paste');
  const directClearIcon = document.getElementById('direct-action-icon-clear');
  const directActionText = document.getElementById('direct-action-text');
  const directError = document.getElementById('direct-error');

  const directStatusBadge = document.getElementById('direct-status-badge');
  const directByteReadout = document.getElementById('direct-byte-readout');
  const directSummary = document.getElementById('direct-summary');
  const directQrHost = document.getElementById('direct-qr-host');
  const directQrPlaceholder = document.getElementById('direct-qr-placeholder');
  const directDownloadPngBtn = document.getElementById('direct-download-png-btn');
  const directDownloadSvgBtn = document.getElementById('direct-download-svg-btn');

  let directMatrix = null;
  let directSvg = '';

  function syncDirectActionButton() {
    if (!directInput || !directActionBtn || !directActionText || !directPasteIcon || !directClearIcon) return;
    const hasValue = directInput.value.trim().length > 0;
    directPasteIcon.toggleAttribute('hidden', hasValue);
    directClearIcon.toggleAttribute('hidden', !hasValue);
    directActionText.textContent = hasValue ? 'Clear' : 'Paste';
    directActionBtn.setAttribute('aria-label', hasValue ? 'Clear direct QR input' : 'Paste text from clipboard');
  }

  function setDirectError(message) {
    if (!directInput || !directWrap || !directError) return;
    if (message) {
      directWrap.classList.add('is-invalid');
      directInput.setAttribute('aria-invalid', 'true');
      directInput.setAttribute('aria-describedby', 'direct-hint direct-error');
      directError.textContent = message;
      directError.hidden = false;
    } else {
      directWrap.classList.remove('is-invalid');
      directInput.setAttribute('aria-invalid', 'false');
      directInput.setAttribute('aria-describedby', 'direct-hint');
      directError.textContent = '';
      directError.hidden = true;
    }
  }

  function renderDirectQrState() {
    if (!directInput || !directQrHost || !directStatusBadge || !directByteReadout || !directSummary) return;
    const raw = directInput.value.trim();

    if (!raw) {
      directMatrix = null;
      directSvg = '';
      setDirectError('');
      directStatusBadge.textContent = 'Client-side only';
      directByteReadout.textContent = '0 bytes';
      directSummary.textContent = 'Type or paste any URL, Wi-Fi string, or text above to render a live QR code.';
      directQrHost.setAttribute('data-theme', activeQrTheme);
      directQrHost.classList.add('is-empty');
      if (directQrPlaceholder) {
        directQrHost.replaceChildren(directQrPlaceholder);
      }
      if (directDownloadPngBtn) directDownloadPngBtn.disabled = true;
      if (directDownloadSvgBtn) directDownloadSvgBtn.disabled = true;
      return;
    }

    // Reject javascript:/data: executable URI schemes for safety, allow all normal URLs, Wi-Fi payloads, and text.
    if (/^(javascript|vbscript|data):/i.test(raw)) {
      directMatrix = null;
      directSvg = '';
      setDirectError('Executable javascript: and data: URIs cannot be encoded.');
      directQrHost.classList.add('is-empty');
      if (directQrPlaceholder) directQrHost.replaceChildren(directQrPlaceholder);
      if (directDownloadPngBtn) directDownloadPngBtn.disabled = true;
      if (directDownloadSvgBtn) directDownloadSvgBtn.disabled = true;
      return;
    }

    try {
      directMatrix = encodeQr(raw);
      directSvg = buildQrSvg(directMatrix, activeQrTheme, 4);
      setDirectError('');
      directStatusBadge.textContent = `QR V${directMatrix.version} · EC-${directMatrix.ecLevel}`;
      directByteReadout.textContent = `${directMatrix.byteLength} bytes`;
      directSummary.textContent = raw;
      directQrHost.setAttribute('data-theme', activeQrTheme);
      directQrHost.classList.remove('is-empty');
      directQrHost.innerHTML = directSvg;
      if (directDownloadPngBtn) directDownloadPngBtn.disabled = false;
      if (directDownloadSvgBtn) directDownloadSvgBtn.disabled = false;
    } catch (err) {
      directMatrix = null;
      directSvg = '';
      setDirectError(err instanceof Error ? err.message : 'Input exceeds direct QR capacity.');
      directStatusBadge.textContent = 'Too long for QR';
      directByteReadout.textContent = `${new TextEncoder().encode(raw).length} bytes`;
      directQrHost.classList.add('is-empty');
      if (directQrPlaceholder) directQrHost.replaceChildren(directQrPlaceholder);
      if (directDownloadPngBtn) directDownloadPngBtn.disabled = true;
      if (directDownloadSvgBtn) directDownloadSvgBtn.disabled = true;
    }
  }

  directInput?.addEventListener('input', () => {
    syncDirectActionButton();
    renderDirectQrState();
  });

  directActionBtn?.addEventListener('click', async () => {
    if (!directInput) return;
    if (directInput.value.trim().length > 0) {
      directInput.value = '';
      syncDirectActionButton();
      renderDirectQrState();
      directInput.focus();
      return;
    }

    if (!navigator.clipboard?.readText) {
      setDirectError('Clipboard paste is unavailable here. Paste manually with Ctrl+V.');
      directInput.focus();
      return;
    }

    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (!text) {
        setDirectError('Your clipboard is empty.');
        directInput.focus();
        return;
      }
      directInput.value = text;
      syncDirectActionButton();
      renderDirectQrState();
      directInput.focus();
    } catch {
      setDirectError('Clipboard permission denied. Paste manually into the field.');
      directInput.focus();
    }
  });

  directDownloadSvgBtn?.addEventListener('click', () => {
    triggerSvgDownload(directSvg, 'shadowlink-direct.svg');
  });

  directDownloadPngBtn?.addEventListener('click', () => {
    triggerPngDownload(directMatrix, activeQrTheme, 'shadowlink-direct-1024px.png');
  });

  // --- Shared Contrast Switcher Event Wiring ---
  contrastPills.forEach((pill) => {
    pill.addEventListener('click', () => {
      activeQrTheme = pill.getAttribute('data-qr-theme') || 'ivory';
      syncContrastButtons();
      renderShortQrPreview();
      if (directMatrix) {
        renderDirectQrState();
      } else {
        directQrHost?.setAttribute('data-theme', activeQrTheme);
      }
    });
  });

  // Terms Dialog Progressive Enhancement (Invoker Commands + Light-Dismiss Fallback)
  const termsBtn = document.getElementById('terms-btn');
  const termsDialog = document.getElementById('terms-dialog');

  if (termsBtn && termsDialog) {
    if (!('commandForElement' in HTMLButtonElement.prototype)) {
      termsBtn.addEventListener('click', () => {
        if (!termsDialog.open) termsDialog.showModal();
      });
    }

    if (!('closedBy' in HTMLDialogElement.prototype)) {
      const outside = (e, dialog) => {
        const r = dialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      let pressedOutside = false;
      termsDialog.addEventListener('pointerdown', (e) => {
        pressedOutside = outside(e, termsDialog);
      });
      termsDialog.addEventListener('pointerup', (e) => {
        if (pressedOutside && outside(e, termsDialog)) termsDialog.close();
      });
    }
  }

  syncUrlActionButton();
  syncDirectActionButton();
  syncShortModeDisplay();
  renderDirectQrState();
  initTurnstile();
})();
