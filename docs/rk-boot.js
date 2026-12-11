/* RenderKit v11 — boot shim. MUST be loaded BEFORE app.js.
 *
 * v11 SECURITY: the v10 shim decoded an XOR-obfuscated GitHub PAT out of
 * config.js and wrote it PLAINTEXT into localStorage — a token anyone could
 * recover from view-source (full write access to the repo). That path is gone.
 * The GUI now works with:
 *   1. YOUR OWN token pasted once in Settings → GitHub (localStorage, your
 *      browser only) — this is the recommended agent/human path.
 *   2. The zero-token relay (worker/relay.js) when RK_CONFIG.relayUrl is set.
 * This shim only sets the "needs setup" flag the GUI uses to show guidance.
 */
(function () {
  'use strict';
  var LS_KEY = 'renderkit.settings.v2';
  var hasToken = false;
  var hasRelay = false;
  try {
    var s = JSON.parse(localStorage.getItem(LS_KEY) || '{}');
    hasToken = !!(s.token && /^(gh[pousr]_|github_pat_|github_oauth_)/.test(s.token));
  } catch (e) {}
  try {
    var cfg = window.RK_CONFIG || {};
    hasRelay = !!(cfg.relayUrl && /^https?:\/\//.test(String(cfg.relayUrl)));
  } catch (e) {}
  window.RK_PRESET_KEY_ACTIVE = hasToken || hasRelay; // compat flag: true when submit is possible
  window.RK_NEEDS_SETUP = !window.RK_PRESET_KEY_ACTIVE; // GUI shows a setup hint when true
})();
