#!/usr/bin/env node
'use strict';
/**
 * Generates docs/preview-runtime.js from engine/src/runtime.js so the GUI
 * preview iframe runs the EXACT same virtual-clock runtime as the engine.
 * Run: node scripts/gen-preview-runtime.js   (from repo root)
 */
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const src = fs.readFileSync(path.join(root, 'engine/src/runtime.js'), 'utf8');
const m = /const VIRTUAL_RUNTIME = String\.raw`([\s\S]*?)`;/.exec(src);
if (!m) throw new Error('could not extract VIRTUAL_RUNTIME from engine/src/runtime.js');

const out = `/* AUTO-GENERATED from engine/src/runtime.js — do not edit by hand.
 * The preview player injects this exact virtual-clock runtime into the
 * preview iframe, so play/pause/seek behave identically to the render farm.
 * Regenerate with: node scripts/gen-preview-runtime.js */
window.__RK_RUNTIME_SRC__ = String.raw\`${m[1]}\`;
`;
fs.writeFileSync(path.join(root, 'docs/preview-runtime.js'), out);
console.log('docs/preview-runtime.js regenerated (' + out.length + ' bytes)');
