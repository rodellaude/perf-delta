/**
 * Confluence Cloud & Data Center REST API Client (`dashboard-api/confluenceClient.js`)
 *
 * Uses Node.js 20+ native `fetch`, `FormData`, and `Blob` with zero external dependencies.
 * Supports:
 *  - Confluence Cloud (`https://<org>.atlassian.net/wiki`, Email + API Token Basic Auth)
 *  - Confluence Data Center / Server (PAT Bearer or Basic Auth)
 *  - Creating/updating sub-pages in Confluence Storage Format (XHTML)
 *  - Uploading PNG chart snapshots and `.html`/`.xlsx` attachments
 */

import net from 'node:net';

function isBlockedHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '0.0.0.0') {
    return true;
  }
  const ipVer = net.isIP(host);
  if (ipVer === 4) {
    const [a, b] = host.split('.').map(Number);
    if (a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
  } else if (ipVer === 6) {
    if (host === '::1' || host.startsWith('fe80:')) return true;
  }
  return false;
}

export function normalizeConfluenceBaseUrl(rawUrl, deploymentType = 'cloud') {
  const trimmed = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (deploymentType === 'cloud') {
    try {
      const u = new URL(trimmed);
      if (u.hostname.toLowerCase().endsWith('.atlassian.net') && (!u.pathname || u.pathname === '/')) {
        return `${u.origin}/wiki`;
      }
    } catch {
      // handled in assertSafeConfluenceUrl
    }
  }
  return trimmed;
}

export function assertSafeConfluenceUrl(rawUrl, deploymentType = 'cloud') {
  const normalized = normalizeConfluenceBaseUrl(rawUrl, deploymentType);
  if (!normalized) {
    throw new Error('Confluence Base URL is required.');
  }
  let parsed;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error('Invalid Confluence Base URL.');
  }
  const allowHttp = String(process.env.PERF_DELTA_ALLOW_HTTP_CONFLUENCE || '').toLowerCase() === 'true';
  if (parsed.protocol !== 'https:' && !(allowHttp && parsed.protocol === 'http:')) {
    throw new Error('Confluence Base URL must use https:// (set PERF_DELTA_ALLOW_HTTP_CONFLUENCE=true only for internal HTTP servers).');
  }
  if (isBlockedHost(parsed.hostname)) {
    throw new Error(`Blocked Confluence host "${parsed.hostname}" (loopback/metadata addresses are not permitted).`);
  }
  return normalized;
}

export function parseConfluenceUrl(rawUrl) {
  const str = String(rawUrl || '').trim();
  if (!str) return null;
  let u;
  try {
    u = new URL(str);
  } catch {
    return null;
  }
  const isCloud = u.hostname.toLowerCase().endsWith('.atlassian.net') || u.pathname.startsWith('/wiki');
  const deploymentType = isCloud ? 'cloud' : 'datacenter';
  const baseUrl = isCloud ? `${u.origin}/wiki` : u.origin;

  let spaceKey = '';
  let parentPageId = '';

  const cloudMatch = u.pathname.match(/\/spaces\/([^/]+)\/pages\/(\d+)/i);
  if (cloudMatch) {
    spaceKey = decodeURIComponent(cloudMatch[1]);
    parentPageId = cloudMatch[2];
  } else {
    const spaceOnly = u.pathname.match(/\/spaces\/([^/]+)/i);
    if (spaceOnly) spaceKey = decodeURIComponent(spaceOnly[1]);
    const pageIdParam = u.searchParams.get('pageId');
    if (pageIdParam && /^\d+$/.test(pageIdParam)) {
      parentPageId = pageIdParam;
    }
  }

  return { baseUrl, deploymentType, spaceKey, parentPageId };
}

export function buildConfluenceAuthHeaders({ deploymentType = 'cloud', authType = 'basic', email = '', token = '' }) {
  const cleanToken = String(token || '').trim();
  const cleanEmail = String(email || '').trim();
  if (!cleanToken) {
    throw new Error('Confluence API token / PAT is required.');
  }
  if (deploymentType !== 'cloud' && authType === 'pat') {
    return {
      Authorization: /^bearer\s+/i.test(cleanToken) ? cleanToken : `Bearer ${cleanToken}`,
    };
  }
  if (!cleanEmail) {
    throw new Error('Atlassian email / username is required for Basic / API Token authentication.');
  }
  const encoded = Buffer.from(`${cleanEmail}:${cleanToken}`, 'utf8').toString('base64');
  return {
    Authorization: `Basic ${encoded}`,
  };
}

async function confluenceJsonFetch(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs || 25000);
  try {
    const resp = await fetch(url, {
      method: options.method || 'GET',
      headers: {
        Accept: 'application/json',
        ...(options.headers || {}),
      },
      body: options.body,
      signal: controller.signal,
    });
    const text = await resp.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!resp.ok) {
      const msg =
        json?.message ||
        json?.data?.errors?.[0]?.message?.translation ||
        (Array.isArray(json?.errors) && json.errors[0]?.title) ||
        text.slice(0, 260) ||
        `HTTP ${resp.status}`;
      const err = new Error(`Confluence API error (${resp.status}): ${msg}`);
      err.status = resp.status;
      throw err;
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

export async function testConfluenceConnection({
  baseUrl,
  deploymentType = 'cloud',
  authType = 'basic',
  email = '',
  token = '',
  spaceKey = '',
  parentPageId = '',
}) {
  const safeBase = assertSafeConfluenceUrl(baseUrl, deploymentType);
  const authHeaders = buildConfluenceAuthHeaders({ deploymentType, authType, email, token });

  const user = await confluenceJsonFetch(`${safeBase}/rest/api/user/current`, { headers: authHeaders });

  let spaceName = '';
  if (spaceKey && String(spaceKey).trim()) {
    const sk = String(spaceKey).trim();
    const space = await confluenceJsonFetch(`${safeBase}/rest/api/space/${encodeURIComponent(sk)}`, {
      headers: authHeaders,
    });
    spaceName = String(space?.name || sk);
  }

  let parentTitle = '';
  if (parentPageId && String(parentPageId).trim()) {
    const pid = String(parentPageId).trim();
    const page = await confluenceJsonFetch(`${safeBase}/rest/api/content/${encodeURIComponent(pid)}?expand=space,version`, {
      headers: authHeaders,
    });
    parentTitle = String(page?.title || pid);
  }

  const userLabel = user?.displayName || user?.publicName || user?.username || email || 'Authenticated';
  return {
    ok: true,
    user: userLabel,
    spaceName,
    parentTitle,
    message: parentTitle
      ? `Connected as ${userLabel}. Parent page "${parentTitle}" verified.`
      : spaceName
      ? `Connected as ${userLabel}. Space "${spaceName}" verified.`
      : `Connected to Confluence as ${userLabel}.`,
  };
}

export async function publishConfluencePage({
  baseUrl,
  deploymentType = 'cloud',
  authType = 'basic',
  email = '',
  token = '',
  spaceKey,
  parentPageId = '',
  existingPageId = '',
  updateIfExists = true,
  title,
  storageXhtml,
  attachments = [],
}) {
  const safeBase = assertSafeConfluenceUrl(baseUrl, deploymentType);
  const authHeaders = buildConfluenceAuthHeaders({ deploymentType, authType, email, token });

  const cleanSpace = String(spaceKey || '').trim();
  const cleanTitle = String(title || '').trim();
  if (!cleanSpace) throw new Error('Confluence Space Key is required.');
  if (!cleanTitle) throw new Error('Confluence Page Title is required.');
  if (!storageXhtml) throw new Error('Confluence Storage XHTML body is empty.');

  let targetPage = null;
  const cleanExistingId = String(existingPageId || '').trim();
  if (cleanExistingId) {
    targetPage = await confluenceJsonFetch(
      `${safeBase}/rest/api/content/${encodeURIComponent(cleanExistingId)}?expand=version,space`,
      { headers: authHeaders }
    );
  } else if (updateIfExists) {
    const searchUrl =
      `${safeBase}/rest/api/content?spaceKey=${encodeURIComponent(cleanSpace)}` +
      `&title=${encodeURIComponent(cleanTitle)}&type=page&expand=version,ancestors`;
    const found = await confluenceJsonFetch(searchUrl, { headers: authHeaders });
    if (Array.isArray(found?.results) && found.results.length > 0) {
      targetPage = found.results[0];
    }
  }

  const cleanParentId = String(parentPageId || '').trim();
  let resultPage = null;
  let action = 'created';

  if (targetPage && targetPage.id) {
    action = 'updated';
    const nextVersion = Number(targetPage.version?.number || 1) + 1;
    const payload = {
      id: String(targetPage.id),
      type: 'page',
      title: cleanTitle,
      space: { key: targetPage.space?.key || cleanSpace },
      version: { number: nextVersion, minorEdit: false },
      body: {
        storage: {
          value: storageXhtml,
          representation: 'storage',
        },
      },
    };
    if (cleanParentId) {
      payload.ancestors = [{ id: cleanParentId }];
    }
    resultPage = await confluenceJsonFetch(
      `${safeBase}/rest/api/content/${encodeURIComponent(String(targetPage.id))}`,
      {
        method: 'PUT',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }
    );
  } else {
    const payload = {
      type: 'page',
      title: cleanTitle,
      space: { key: cleanSpace },
      body: {
        storage: {
          value: storageXhtml,
          representation: 'storage',
        },
      },
    };
    if (cleanParentId) {
      payload.ancestors = [{ id: cleanParentId }];
    }
    resultPage = await confluenceJsonFetch(`${safeBase}/rest/api/content`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }

  const pageId = String(resultPage?.id || '');
  let attachmentsUploaded = 0;

  // Set Confluence Cloud full-width page appearance (best-effort; ignored on Data Center if unsupported)
  if (pageId && deploymentType === 'cloud') {
    for (const propKey of ['content-appearance-published', 'content-appearance-draft']) {
      try {
        let existingVer = 0;
        try {
          const curProp = await confluenceJsonFetch(
            `${safeBase}/rest/api/content/${encodeURIComponent(pageId)}/property/${propKey}`,
            { headers: authHeaders }
          );
          existingVer = Number(curProp?.version?.number || 0);
        } catch {
          existingVer = 0;
        }
        if (existingVer > 0) {
          await confluenceJsonFetch(
            `${safeBase}/rest/api/content/${encodeURIComponent(pageId)}/property/${propKey}`,
            {
              method: 'PUT',
              headers: { ...authHeaders, 'Content-Type': 'application/json' },
              body: JSON.stringify({ key: propKey, value: 'full-width', version: { number: existingVer + 1 } }),
            }
          );
        } else {
          await confluenceJsonFetch(
            `${safeBase}/rest/api/content/${encodeURIComponent(pageId)}/property`,
            {
              method: 'POST',
              headers: { ...authHeaders, 'Content-Type': 'application/json' },
              body: JSON.stringify({ key: propKey, value: 'full-width' }),
            }
          );
        }
      } catch {
        // Non-fatal
      }
    }
  }

  if (pageId && Array.isArray(attachments) && attachments.length > 0) {
    for (const att of attachments) {
      if (!att || !att.filename || !att.base64) continue;
      const buf = Buffer.from(String(att.base64), 'base64');
      const form = new FormData();
      const blob = new Blob([buf], { type: att.contentType || 'application/octet-stream' });
      form.append('file', blob, String(att.filename));
      if (att.comment) form.append('comment', String(att.comment));

      await confluenceJsonFetch(
        `${safeBase}/rest/api/content/${encodeURIComponent(pageId)}/child/attachment`,
        {
          method: 'PUT',
          headers: {
            ...authHeaders,
            'X-Atlassian-Token': 'nocheck',
          },
          body: form,
          timeoutMs: 45000,
        }
      );
      attachmentsUploaded += 1;
    }
  }

  const webui = resultPage?._links?.webui || '';
  const pageUrl = webui
    ? `${safeBase}${webui.startsWith('/') ? '' : '/'}${webui}`
    : `${safeBase}/spaces/${encodeURIComponent(cleanSpace)}/pages/${pageId}`;

  return {
    ok: true,
    action,
    pageId,
    pageUrl,
    version: Number(resultPage?.version?.number || 1),
    attachmentsUploaded,
  };
}
