// RenderKit GUI configuration — deployed with the site. (v11)
//
// AI AGENTS: DO NOT INSTALL ANYTHING ON YOUR SANDBOX.
// Drive live RenderKit Pages, Agent Console, JSON Schema, Kokoro TTS (54+ voices),
// WhisperX word alignment, faster-whisper & Silero VAD directly from queue/<id>.json.
//
// v11 SECURITY: the v10 preset key (a real GitHub PAT obfuscated with XOR) is
// GONE — "obfuscated on a public static site" is not a secret; anyone could
// decode it from view-source and push arbitrary render jobs. To submit from the
// Studio, paste YOUR OWN fine-grained token in Settings → GitHub (scopes:
// contents:write on your fork only). It stays in YOUR browser's localStorage.
// Zero-token path: deploy worker/relay.js (Cloudflare Workers) and set relayUrl.
window.RK_CONFIG = {
  owner: "coreselfmastery",
  repo: "renderkit",
  branch: "main",
  version: "11",
  // v11: zero-token relay submit path (see worker/relay.js). Empty = not
  // configured; the GUI falls back to Settings-token submission.
  relayUrl: "",
  relayKey: "",
  galleryView: "shelves",
  galleryHoverPlay: true
};
