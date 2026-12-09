#!/usr/bin/env node
'use strict';

/**
 * gdrive.js — pushes rendered videos to Google Drive (optional v2 step).
 *
 *   node .github/scripts/gdrive.js --file out/<id>/<id>.mp4 --job queue/<id>.json
 *
 * Credentials come from the DRIVE_CREDENTIALS env (repo secret
 * GDRIVE_CREDENTIALS). Three shapes are supported:
 *   1. service account  { "type": "service_account", "private_key": "…", "client_email": "…" }
 *   2. OAuth refresh     { "client_id": "…", "client_secret": "…", "refresh_token": "…" }
 *   3. direct token      { "access_token": "…" }
 *
 * Per-job overrides live in job.publish.gdrive: { folderId, share, filename }.
 * Behavior:
 *   - upload (multipart) with optional parent folder
 *   - if share !== false: make the file readable by anyone-with-link
 *   - write out/<id>/gdrive.json (goes into the artifact) + merge into result.json
 *   - best-effort commit done/<id>.gdrive.json so agents can fetch the link
 *   - append a line to $GITHUB_STEP_SUMMARY
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function b64url(str) {
  return Buffer.from(str, 'utf8').toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : null;
}

async function getToken(creds) {
  if (creds.access_token) return creds.access_token;
  if (creds.private_key && creds.client_email) {
    const key = String(creds.private_key).replace(/\\n/g, '\n');
    const now = Math.floor(Date.now() / 1000);
    const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = b64url(JSON.stringify({
      iss: creds.client_email,
      scope: 'https://www.googleapis.com/auth/drive',
      aud: 'https://oauth2.googleapis.com/token',
      exp: now + 3600,
      iat: now
    }));
    const sig = crypto.createSign('RSA-SHA256').update(header + '.' + claims).sign(key);
    const assertion = header + '.' + claims + '.' + b64url(sig);
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=' + assertion
    });
    const j = await res.json();
    if (!res.ok) throw new Error('service-account JWT exchange failed: ' + (j.error_description || res.status));
    console.log('[gdrive] service account auth ok');
    return j.access_token;
  }
  if (creds.client_id && creds.client_secret && creds.refresh_token) {
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'client_id=' + encodeURIComponent(creds.client_id) +
        '&client_secret=' + encodeURIComponent(creds.client_secret) +
        '&refresh_token=' + encodeURIComponent(creds.refresh_token) +
        '&grant_type=refresh_token'
    });
    const j = await res.json();
    if (!res.ok) throw new Error('OAuth refresh failed: ' + (j.error_description || res.status));
    console.log('[gdrive] OAuth refresh auth ok');
    return j.access_token;
  }
  throw new Error('DRIVE_CREDENTIALS: unrecognized shape — need service account (private_key+client_email), OAuth (client_id+client_secret+refresh_token) or access_token');
}

async function gh(pathname, init = {}, token) {
  const res = await fetch('https://api.github.com' + pathname, {
    ...init,
    headers: {
      'Authorization': 'Bearer ' + token,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'renderkit-gdrive',
      ...(init.headers || {})
    }
  });
  if (res.status === 204) return null;
  if (!res.ok) throw new Error('gh ' + pathname + ' -> HTTP ' + res.status);
  return res.json();
}

async function main() {
  const file = arg('--file');
  const jobPath = arg('--job');
  const credsRaw = process.env.DRIVE_CREDENTIALS || '';
  if (!file || !fs.existsSync(file)) { console.log('[gdrive] no rendered file, skip'); process.exit(0); }
  if (!credsRaw.trim()) { console.log('[gdrive] DRIVE_CREDENTIALS not set, skip'); process.exit(0); }

  let creds;
  try { creds = JSON.parse(credsRaw); } catch (e) {
    // allow base64-encoded secret too
    try { creds = JSON.parse(Buffer.from(credsRaw.trim(), 'base64').toString('utf8')); } catch (e2) {
      throw new Error('DRIVE_CREDENTIALS is not valid JSON (or base64 JSON)');
    }
  }

  let job = {};
  const jobId = path.basename(file).replace(/\.(mp4|webm|gif)$/i, '');
  if (jobPath && fs.existsSync(jobPath)) {
    try { job = JSON.parse(fs.readFileSync(jobPath, 'utf8')); } catch (e) { console.log('[gdrive] warn: job file unreadable'); }
  }
  const pub = (job.publish && job.publish.gdrive) || {};
  const folderId = pub.folderId || process.env.DRIVE_FOLDER_ID || process.env.DRIVE_FOLDER || '';
  const share = pub.share === undefined ? (process.env.DRIVE_SHARE || 'true') !== 'false' : pub.share !== false;
  const filename = pub.filename || path.basename(file);

  const token = await getToken(creds);
  const bytes = fs.readFileSync(file);
  console.log('[gdrive] uploading ' + filename + ' (' + (bytes.length / 1048576).toFixed(1) + ' MB)' + (folderId ? ' to folder ' + folderId : ''));

  // multipart upload
  const boundary = 'rk' + crypto.randomBytes(8).toString('hex');
  const meta = Object.assign({ name: filename }, folderId ? { parents: [folderId] } : {});
  const mime = path.extname(file).toLowerCase() === '.webm' ? 'video/webm'
    : path.extname(file).toLowerCase() === '.gif' ? 'image/gif' : 'video/mp4';
  const head = Buffer.from(
    '--' + boundary + '\r\n' +
    'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
    JSON.stringify(meta) + '\r\n' +
    '--' + boundary + '\r\n' +
    'Content-Type: ' + mime + '\r\n\r\n'
  );
  const tail = Buffer.from('\r\n--' + boundary + '--\r\n');
  const body = Buffer.concat([head, bytes, tail]);
  const upRes = await fetch('https://www.googleapis.com/upload/drive/v3/files' +
    '?uploadType=multipart&supportsAllDrives=true&fields=id,name,mimeType,webViewLink,webContentLink,size', {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'multipart/related; boundary=' + boundary },
    body
  });
  const up = await upRes.json();
  if (!upRes.ok) throw new Error('Drive upload failed: HTTP ' + upRes.status + ' ' + JSON.stringify(up).slice(0, 300));

  // public link
  if (share) {
    const permRes = await fetch('https://www.googleapis.com/drive/v3/files/' + up.id + '/permissions?supportsAllDrives=true', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'reader', type: 'anyone' })
    });
    if (!permRes.ok) console.log('[gdrive] warn: share permission failed: HTTP ' + permRes.status + ' (folder may disallow sharing)');
    else console.log('[gdrive] anyone-with-link reader granted');
  }

  const record = {
    jobId,
    file: filename,
    fileId: up.id,
    webViewLink: up.webViewLink || ('https://drive.google.com/file/d/' + up.id + '/view'),
    webContentLink: up.webContentLink || ('https://drive.google.com/uc?id=' + up.id),
    downloadLink: 'https://drive.google.com/uc?export=download&id=' + up.id,
    folderId: folderId || null,
    shared: share,
    bytes: bytes.length,
    uploadedAt: new Date().toISOString()
  };

  // write gdrive.json into the artifact dir
  const dir = path.dirname(file);
  fs.writeFileSync(path.join(dir, 'gdrive.json'), JSON.stringify(record, null, 2));

  // merge into result.json
  try {
    const rp = path.join(dir, 'result.json');
    if (fs.existsSync(rp)) {
      const r = JSON.parse(fs.readFileSync(rp, 'utf8'));
      r.gdrive = record;
      fs.writeFileSync(rp, JSON.stringify(r, null, 2));
    }
  } catch (e) { console.log('[gdrive] warn: result.json merge failed: ' + e.message); }

  // step summary
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
      '\n### Google Drive\n\n**' + filename + '** → [' + (up.webViewLink || 'open in Drive') + '](' + record.webViewLink + ')\n\n' +
      '- public: ' + (share ? 'yes (anyone with link can view)' : 'no') + '\n- size: ' + (bytes.length / 1048576).toFixed(1) + ' MB\n\n');
  }

  // best-effort: commit done/<id>.gdrive.json so agents can fetch the link
  if (process.env.GITHUB_TOKEN && process.env.GITHUB_REPOSITORY) {
    try {
      const repo = process.env.GITHUB_REPOSITORY;
      const putPath = 'done/' + jobId + '.gdrive.json';
      const putBody = { message: 'renderkit: gdrive link ' + jobId, content: Buffer.from(JSON.stringify(record, null, 2)).toString('base64') };
      await gh('/repos/' + repo + '/contents/' + putPath, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(putBody) }, process.env.GITHUB_TOKEN);
      console.log('[gdrive] link recorded at ' + putPath);
    } catch (e) { console.log('[gdrive] warn: done-record commit skipped: ' + e.message.slice(0, 150)); }
  }

  console.log('[gdrive] DONE — ' + record.webViewLink);
}

main().catch((e) => { console.error('[gdrive] fatal: ' + e.message); process.exit(1); });
