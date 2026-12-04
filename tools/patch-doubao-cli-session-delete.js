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
const file = process.argv[2];
if (!file) { console.error('usage: node patch-doubao-cli-session-delete.js <main.js>'); process.exit(2); }
let t = fs.readFileSync(file, 'utf8');
const orig = t;

const HANDLER = '.onRequest("session/delete",async({params:e})=>{' +
  'if("string"!=typeof e.sessionId||!e.sessionId)throw l.GI.invalidParams();w();' +
  'let st=i.store(),sid=e.sessionId,rec=null;' +
  'try{rec=await st.read(sid)}catch(err){if(!(err instanceof l.GI)||err.code!==l.GI.sessionNotFound().code)throw err}' +
  'let ctx=Q.get(sid);if(ctx&&(ctx.cancel||ctx.configuring))throw(0,h.G9)();' +
  'let chat=ctx?ctx.chat:(rec?await R(rec.cwd):null);' +
  'if(rec&&rec.conversationId&&chat&&chat.deleteConversation)await chat.deleteConversation(rec.conversationId);' +
  'if(ctx){try{ctx.mcp&&ctx.mcp.close&&ctx.mcp.close()}catch(_){}try{ctx.off&&ctx.off()}catch(_){}Q.delete(sid);' +
  'try{ctx.chat&&ctx.chat.api&&ctx.chat.api.closeSession&&await ctx.chat.api.closeSession({sessionId:ctx.chat.id})}catch(_){}}' +
  'let keys=["acp:session:"+sid,"acp:choices:"+sid,"acp:compact:"+sid,"acp:questions:"+sid,"acp:profile-command:"+sid];' +
  'if(rec&&rec.conversationId)keys.push("acp:conversation:"+rec.conversationId,"acp:failed-conversation:"+rec.conversationId);' +
  'for(let k of keys){try{await st.db.set({key:k,value:null,isGlobal:!1})}catch(_){}}' +
  'try{st.unbound&&st.unbound.delete(sid)}catch(_){}return{}})';

const anchor = '.onRequest("session/prompt"';
const at = t.indexOf(anchor);
if (at < 0) { console.error('anchor not found: ' + anchor); process.exit(1); }
if (t.includes('.onRequest("session/delete"')) { console.error('already patched'); process.exit(1); }
t = t.slice(0, at) + HANDLER + t.slice(at);

const capFrom = 'sessionCapabilities:{list:{}}';
const capTo = 'sessionCapabilities:{list:{},delete:{}}';
if (t.includes(capFrom)) t = t.replace(capFrom, capTo);
else if (!t.includes('sessionCapabilities:{list:{},delete:{}}')) { console.error('capability anchor not found'); process.exit(1); }

fs.writeFileSync(file, t);
console.log('patched OK: +' + (t.length - orig.length) + ' chars -> ' + file);
