#!/usr/bin/env node
/* Patch a COPY of doubao CLI's entry-cli-router/main.js to implement ACP
 * session/delete for real (the vendor build returns -32601).
 *
 * Root fix, test-branch only. It does NOT touch the installed CLI: run it
 * against a copied js_app tree, then point a test service at that copy.
 *
 * What it adds:
 *   - .onRequest("session/delete") that cancels/closes a live session, deletes
 *     the cloud conversation via the chat api, and tombstones the local
 *     acp:* store keys (dbStorage only exposes get/set, so null is the tombstone).
 *   - delete:{} in the advertised sessionCapabilities.
 *
 * Usage: node patch-doubao-cli-session-delete.js <path-to-entry-cli-router/main.js>
 */
const fs = require('fs');
const path = require('path');
const file = process.argv[2];
if (!file) { console.error('usage: node patch-doubao-cli-session-delete.js <main.js>'); process.exit(2); }
let t = fs.readFileSync(file, 'utf8');
const orig = t;

/* Single source of truth; shim/delete_handler.h is generated from this file. */
const HANDLER = fs.readFileSync(path.join(__dirname, 'delete-handler.txt'), 'utf8').trim();

const anchor = '.onRequest("session/prompt"';
const at = t.indexOf(anchor);
if (at < 0) { console.error('anchor not found: ' + anchor); process.exit(1); }
if (t.includes('.onRequest("session/delete"')) { console.error('already patched'); process.exit(1); }
t = t.slice(0, at) + HANDLER + t.slice(at);

const capFrom = 'sessionCapabilities:{list:{}}';
const capTo = 'sessionCapabilities:{list:{},delete:{}}';
if (t.includes(capFrom)) t = t.replace(capFrom, capTo);
else if (!t.includes('sessionCapabilities:{list:{},delete:{}}')) { console.error('capability anchor not found'); process.exit(1); }

/* Explicit, user-initiated opt-in. Always keep a pristine backup first so the
 * change is reversible (tools/restore-doubao-cli.js). The shim never runs this
 * automatically and never kills doubao services. */
const backup = file + '.before-session-delete';
if (!fs.existsSync(backup)) fs.writeFileSync(backup, orig);
fs.writeFileSync(file, t);
console.log('patched OK: +' + (t.length - orig.length) + ' chars -> ' + file);
console.log('backup kept at: ' + backup);
console.log('revert with:    node tools/restore-doubao-cli.js "' + file + '"');
