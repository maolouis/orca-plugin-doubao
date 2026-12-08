#!/usr/bin/env node
/* Revert an opt-in session/delete patch of doubao CLI's entry-cli-router/main.js
 * by restoring the pristine backup made by patch-doubao-cli-session-delete.js.
 *
 * Usage: node restore-doubao-cli.js <path-to-entry-cli-router/main.js>
 * No backup present => nothing to revert (exit 0, message).
 */
const fs = require('fs');
const file = process.argv[2];
if (!file) { console.error('usage: node restore-doubao-cli.js <main.js>'); process.exit(2); }
const backup = file + '.before-session-delete';
if (!fs.existsSync(backup)) { console.log('no backup found; nothing to revert: ' + backup); process.exit(0); }
fs.copyFileSync(backup, file);
fs.unlinkSync(backup);
console.log('restored pristine main.js from backup: ' + file);