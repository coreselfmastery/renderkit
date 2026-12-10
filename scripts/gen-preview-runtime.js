#!/usr/bin/env node
'use strict';
/**
 * Generates docs/preview-runtime.js from engine/src/runtime.js so the GUI
 * preview iframe runs the EXACT same virtual-clock runtime + v9 rk toolkit.
 * Run: node scripts/gen-preview-runtime.js
 */
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const src = fs.readFileSync(path.join(root, 'engine/src/runtime.js'), 'utf8');
const m = /const VIRTUAL_RUNTIME = String\.raw`([\s\S]*?)`;/.exec(src);
if (!m) throw new Error('could not extract VIRTUAL_RUNTIME from engine/src/runtime.js');
const mh = /const RK_HELPERS = String\.raw`([\s\S]*?)`;/.exec(src);
if (!mh) throw new Error('could not extract RK_HELPERS from engine/src/runtime.js');

const out = `/* AUTO-GENERATED from engine/src/runtime.js — do not edit by hand.
 * Regenerate with: node scripts/gen-preview-runtime.js */
window.__RK_RUNTIME_SRC__ = ${JSON.stringify(m[1])};
window.__RK_HELPERS_SRC__ = ${JSON.stringify(mh[1])};
`;
fs.writeFileSync(path.join(root, 'docs/preview-runtime.js'), out);
console.log('docs/preview-runtime.js regenerated (' + out.length + ' bytes)');
