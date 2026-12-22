(function(){
  "use strict";

  // Vault for Android: same data and file format as the Chrome extension.
  // Everything is kept in this browser (IndexedDB). Files move between the computer
  // and the phone with Import / Export: one .json file per profile, as on the computer.

  const ALL_ID = "__all__";
  let vault = null;               // { version, profiles: [{id, name, folders, links}], activeProfileId, security? }
  let data = null;                // the active profile
  let changed = new Set();        // ids of profiles changed since their last export
  let activeFolder = ALL_ID;
  let editingLinkId = null;
  let removeCredFlag = false;
  let searchScope = "links";      // "links": links of the selected folder · "folders": folder names
  let saveTimer = null;

  let masterKey = null;           // CryptoKey held in memory while unlocked
  let revealedCreds = {};         // { linkId: {user, pass} }
  let shownPasswords = {};
  let shownNotes = {};

  const $ = (id) => document.getElementById(id);
  const listEl = $("list");

  function uid(){ return Date.now().toString(36) + Math.random().toString(36).slice(2,7); }
  function escapeHtml(s){ return String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c])); }
  function sameName(a, b){ return String(a).trim().toLowerCase() === String(b).trim().toLowerCase(); }

  // Alphabetical order, ignoring case and accents ("Item 2" before "Item 10")
  function compareNames(a, b){ return String(a || "").trim().localeCompare(String(b || "").trim(), undefined, { sensitivity: "base", numeric: true }); }
  function addFolder(profile, folder){
    profile.folders.push(folder);
    profile.folders.sort((a, b) => compareNames(a.name, b.name));
  }

  function toast(msg){
    const t = $("toast");
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(toast._t);
    toast._t = setTimeout(()=> t.classList.remove("show"), 1800);
  }

  // ===== Data =====
  function newProfile(name){ return { id: uid(), name, folders: [{ id: uid(), name: "General" }], links: [] }; }
  function newVault(){ const p = newProfile("Perso"); return { version: 2, profiles: [p], activeProfileId: p.id }; }

  // Accepts a vault file (with profiles) or an older single-profile file ({folders, links})
  function normalizeVault(parsed, legacyName){
    const notOurs = "Unrecognized file format (not a Vault file).";
    if(!parsed || typeof parsed !== "object") throw new Error(notOurs);
    let v;
    if(Array.isArray(parsed.profiles)){
      if(parsed.profiles.some(p => !p || (!Array.isArray(p.folders) && !Array.isArray(p.links)))) throw new Error(notOurs);
      v = {
        version: 2,
        profiles: parsed.profiles.map(p => ({ id: p.id || uid(), name: p.name || "Profile", folders: p.folders || [], links: p.links || [] })),
        activeProfileId: parsed.activeProfileId,
        security: parsed.security
      };
    }else if(Array.isArray(parsed.folders) || Array.isArray(parsed.links)){
      v = { version: 2, profiles: [{ id: uid(), name: legacyName || "Perso", folders: parsed.folders || [], links: parsed.links || [] }], security: parsed.security };
    }else{
      throw new Error(notOurs);
    }
    if(!v.profiles.length) v.profiles.push(newProfile("Perso"));
    if(!v.profiles.some(p => p.id === v.activeProfileId)) v.activeProfileId = v.profiles[0].id;
    if(!v.security) delete v.security;
    return v;
  }

  function selectProfile(id){
    const p = vault.profiles.find(x => x.id === id) || vault.profiles[0];
    vault.activeProfileId = p.id;
    data = p;
    activeFolder = ALL_ID;
  }

  function allLinks(){ return vault.profiles.flatMap(p => p.links); }

  // Same content as a profile file of the Chrome extension
  function profileFileContent(p){
    const out = { version: 2, profiles: [{ id: p.id, name: p.name, folders: p.folders, links: p.links }], activeProfileId: p.id };
    if(vault.security) out.security = vault.security;
    return out;
  }

  function flattenImport(imp){
    if(imp.profiles.length === 1) return imp.profiles[0];
    return { id: uid(), name: imp.profiles[0].name, folders: imp.profiles.flatMap(p => p.folders), links: imp.profiles.flatMap(p => p.links) };
  }

  function safeFileName(name){ return String(name || "profile").replace(/[\\/:*?"<>|]+/g, "_").trim() || "profile"; }
  function fileBaseName(name){ return String(name || "").replace(/\.json$/i, "") || "Imported"; }

  function uniqueProfileName(name){
    let n = name, i = 2;
    while(vault.profiles.some(p => sameName(p.name, n))) n = name + " (" + i++ + ")";
    return n;
  }

  // ===== Local storage (IndexedDB) =====
  function idbOpen(){
    return new Promise((resolve, reject)=>{
      const req = indexedDB.open("vault-android", 1);
      req.onupgradeneeded = () => req.result.createObjectStore("kv");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function kvGet(key){
    const db = await idbOpen();
    return new Promise((resolve, reject)=>{
      const req = db.transaction("kv", "readonly").objectStore("kv").get(key);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => reject(req.error);
    });
  }
  async function kvSet(key, value){
    const db = await idbOpen();
    return new Promise((resolve, reject)=>{
      const tx = db.transaction("kv", "readwrite");
      tx.objectStore("kv").put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function saveNow(){
    clearTimeout(saveTimer); saveTimer = null;
    try{
      await kvSet("vault", JSON.parse(JSON.stringify(vault)));
      await kvSet("changed", [...changed]);
    }catch(e){
      console.error(e);
      alert("Could not save on this phone: " + (e.message || e));
    }
  }

  // A change in the active profile (all=true: in every profile, e.g. a new master password)
  function scheduleSave(all){
    if(all) vault.profiles.forEach(p => changed.add(p.id));
    else changed.add(data.id);
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 300);
  }
  document.addEventListener("visibilitychange", ()=>{ if(document.visibilityState === "hidden" && saveTimer) saveNow(); });

  // ===== Layers (drawer, menu, windows): the Android back button closes the top one =====
  const layers = [];
  let popWaiters = [];

  function showLayer(id, on){
    $(id).classList.toggle("show", on);
    if(id === "drawer" || id === "menu") $("scrim").classList.toggle("show", on);
  }
  function openLayer(id){
    showLayer(id, true);
    layers.push(id);
    history.pushState({ vaultLayer: layers.length }, "");
  }
  // Closes the top layer; resolves once the browser has gone back
  function closeTop(){
    if(!layers.length) return Promise.resolve();
    return new Promise(resolve => { popWaiters.push(resolve); history.back(); });
  }
  window.addEventListener("popstate", ()=>{
    const id = layers.pop();
    if(id){
      showLayer(id, false);
      if(id === "pwOverlay" && pwResolver){ const r = pwResolver; pwResolver = null; r(null); }
      if(id === "linkOverlay") editingLinkId = null;
      if(id === "importOverlay") pendingImport = null;
    }
    const w = popWaiters; popWaiters = [];
    w.forEach(r => r());
  });
  $("scrim").addEventListener("click", closeTop);
  ["linkOverlay","importOverlay","pwOverlay"].forEach(id=>{
    $(id).addEventListener("click", (e)=>{ if(e.target.id === id) closeTop(); });
  });

  // ===== Crypto (credentials) — same format as the Chrome extension =====
  function b64enc(buf){ return btoa(String.fromCharCode(...new Uint8Array(buf))); }
  function b64dec(str){ return Uint8Array.from(atob(str), c=>c.charCodeAt(0)).buffer; }

  async function deriveKey(password, saltB64){
    const salt = new Uint8Array(b64dec(saltB64));
    const baseKey = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]);
    return crypto.subtle.deriveKey({ name:"PBKDF2", salt, iterations:250000, hash:"SHA-256" }, baseKey, { name:"AES-GCM", length:256 }, false, ["encrypt","decrypt"]);
  }
  async function encryptJSON(key, obj){
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({name:"AES-GCM", iv}, key, new TextEncoder().encode(JSON.stringify(obj)));
    return { iv: b64enc(iv), data: b64enc(ct) };
  }
  async function decryptJSON(key, payload){
    const pt = await crypto.subtle.decrypt({name:"AES-GCM", iv: new Uint8Array(b64dec(payload.iv))}, key, b64dec(payload.data));
    return JSON.parse(new TextDecoder().decode(pt));
  }

  let pwResolver = null;
  function promptMasterPassword(mode){
    return new Promise((resolve)=>{
      pwResolver = resolve;
      const needsConfirm = mode === "create" || mode === "change";
      $("pwModalTitle").textContent =
        mode === "unlock" ? "Master password" :
        mode === "import" ? "Master password of the imported file" :
        mode === "change" ? "Set new master password" : "Create a master password";
      $("pwHint").style.display = needsConfirm ? "block" : "none";
      $("pwConfirmField").style.display = needsConfirm ? "block" : "none";
      $("pwInput").value = ""; $("pwConfirmInput").value = "";
      $("pwOverlay").dataset.mode = mode;
      openLayer("pwOverlay");
      setTimeout(()=> $("pwInput").focus(), 50);
    });
  }
  async function submitPassword(){
    const mode = $("pwOverlay").dataset.mode;
    const pw = $("pwInput").value;
    if(!pw){ alert("Password required."); return; }
    if((mode === "create" || mode === "change") && pw !== $("pwConfirmInput").value){ alert("Passwords do not match."); return; }
    const r = pwResolver; pwResolver = null;
    await closeTop();
    if(r) r(pw);
  }
  $("pwSaveBtn").addEventListener("click", submitPassword);
  $("pwInput").addEventListener("keydown", (e)=>{ if(e.key === "Enter" && $("pwConfirmField").style.display === "none") submitPassword(); });
  $("pwConfirmInput").addEventListener("keydown", (e)=>{ if(e.key === "Enter") submitPassword(); });
  $("pwCancel").addEventListener("click", closeTop);

  async function ensureMasterKey(){
    if(masterKey) return masterKey;
    if(vault.security){
      const pw = await promptMasterPassword("unlock");
      if(pw === null) return null;
      const key = await deriveKey(pw, vault.security.salt);
      try{ await decryptJSON(key, vault.security.verifier); }
      catch(e){ alert("Incorrect password."); return ensureMasterKey(); }
      masterKey = key;
      render();
      return key;
    }
    const pw = await promptMasterPassword("create");
    if(pw === null) return null;
    const saltB64 = b64enc(crypto.getRandomValues(new Uint8Array(16)));
    const key = await deriveKey(pw, saltB64);
    vault.security = { salt: saltB64, verifier: await encryptJSON(key, {check:"ok"}) };
    masterKey = key;
    scheduleSave(true);
    render();
    return key;
  }

  async function changeMasterPassword(){
    const oldKey = await ensureMasterKey();
    if(!oldKey) return;
    const toReencrypt = [], unreadable = [];
    for(const l of allLinks()){
      if(!l.cred) continue;
      try{ toReencrypt.push({ link: l, plain: await decryptJSON(oldKey, l.cred) }); }
      catch(e){ unreadable.push(l); }
    }
    if(unreadable.length && !confirm(unreadable.length + " credential(s) could not be decrypted with the current password and will be discarded if you continue.\n\nDiscard them and proceed?")) return;
    const newPw = await promptMasterPassword("change");
    if(newPw === null) return;
    const saltB64 = b64enc(crypto.getRandomValues(new Uint8Array(16)));
    const newKey = await deriveKey(newPw, saltB64);
    for(const {link, plain} of toReencrypt) link.cred = await encryptJSON(newKey, plain);
    for(const l of unreadable){ delete l.cred; delete l.pendingCred; }
    vault.security = { salt: saltB64, verifier: await encryptJSON(newKey, {check:"ok"}) };
    masterKey = newKey; revealedCreds = {}; shownPasswords = {};
    scheduleSave(true);
    render();
    alert("Master password updated. " + toReencrypt.length + " credential(s) re-encrypted" +
      (unreadable.length ? ", " + unreadable.length + " discarded." : ".") +
      "\n\nUse the same password on your computer: export the profiles and import them there.");
  }

  function pendingCreds(){ return allLinks().filter(l => l.pendingCred && !l.cred); }

  async function encryptAllPending(){
    const pending = pendingCreds();
    if(!pending.length) return;
    const key = await ensureMasterKey();
    if(!key) return;
    for(const l of pending){ l.cred = await encryptJSON(key, l.pendingCred); delete l.pendingCred; }
    scheduleSave(true);
    render();
  }

  function lock(){
    masterKey = null; revealedCreds = {}; shownPasswords = {};
    render();
    toast("Credentials locked");
  }

  // ===== Import: as a new profile, merged into the current one, or replacing it =====
  let pendingImport = null;

  async function readImport(file){
    let imp;
    try{ imp = normalizeVault(JSON.parse(await file.text()), fileBaseName(file.name)); }
    catch(err){ alert(err instanceof SyntaxError ? "This file isn't valid JSON." : err.message); return; }
    pendingImport = imp;
    const src = flattenImport(imp);
    $("importFileName").textContent = file.name;
    $("importNewHint").textContent = "Adds the profile \"" + src.name + "\" (" + src.links.length + " link(s)) next to your other profiles.";
    $("importMergeHint").textContent = "Its folders and links are added to the profile " + data.name + ". Links already present are skipped.";
    $("importReplaceHint").textContent = "The folders and links of the profile " + data.name + " are replaced. Other profiles don't change.";
    openLayer("importOverlay");
  }

  // Credentials encrypted with another master password: decrypted with it, then
  // re-encrypted with this vault's password. Returns false if the user cancels.
  async function adoptImportedCreds(imp){
    const withCred = imp.profiles.flatMap(p => p.links).filter(l => l.cred);
    if(!withCred.length) return true;
    if(!vault.security){ if(imp.security) vault.security = imp.security; return true; }
    if(imp.security && imp.security.salt === vault.security.salt) return true;
    while(true){
      const pw = imp.security ? await promptMasterPassword("import") : null;
      if(pw === null){
        if(!confirm(withCred.length + " saved credential(s) in this file can't be read without its master password.\n\nImport the links without them?")) return false;
        withCred.forEach(l => { delete l.cred; });
        return true;
      }
      const key = await deriveKey(pw, imp.security.salt);
      try{ await decryptJSON(key, imp.security.verifier); }
      catch(e){ alert("Incorrect password."); continue; }
      for(const l of withCred){
        try{ l.pendingCred = await decryptJSON(key, l.cred); }catch(e){ console.error(e); }
        delete l.cred;
      }
      return true;
    }
  }

  async function encryptPendingOf(p){
    if(!masterKey) return;
    for(const l of p.links){
      if(l.pendingCred && !l.cred){ l.cred = await encryptJSON(masterKey, l.pendingCred); delete l.pendingCred; }
    }
  }

  function mergeProfileInto(target, src, stats){
    const folderMap = {};
    for(const f of src.folders){
      let t = target.folders.find(x => x.id === f.id) || target.folders.find(x => sameName(x.name, f.name));
      if(!t){ t = { id: f.id || uid(), name: f.name }; addFolder(target, t); stats.folders++; }
      folderMap[f.id] = t.id;
    }
    const takenIds = new Set(allLinks().map(l => l.id));
    for(const l of src.links){
      if(target.links.some(x => x.id === l.id)){ stats.skipped++; continue; }
      const copy = { ...l, folderId: folderMap[l.folderId] || null };
      if(!copy.id || takenIds.has(copy.id)) copy.id = uid();
      takenIds.add(copy.id);
      target.links.push(copy);
      stats.links++;
    }
  }

  // The default profile, still empty: an imported profile takes its place
  function isBlankProfile(p){
    return !p.links.length && p.folders.length <= 1 && (!p.folders[0] || p.folders[0].name === "General");
  }

  async function importAsNewProfile(imp){
    if(!(await adoptImportedCreds(imp))) return;
    const src = flattenImport(imp);
    const blank = vault.profiles.length === 1 && isBlankProfile(vault.profiles[0]) ? vault.profiles[0] : null;
    if(blank) vault.profiles = [];
    const takenIds = new Set(allLinks().map(l => l.id));
    src.links.forEach(l => { if(!l.id || takenIds.has(l.id)){ l.id = uid(); } takenIds.add(l.id); });
    const p = {
      id: vault.profiles.some(x => x.id === src.id) ? uid() : src.id,
      name: uniqueProfileName(src.name),
      folders: src.folders.length ? src.folders : [{ id: uid(), name: "General" }],
      links: src.links
    };
    vault.profiles.push(p);
    selectProfile(p.id);
    const hadPending = p.links.some(l => l.pendingCred);
    await encryptPendingOf(p);
    if(hadPending) changed.add(p.id); else changed.delete(p.id); // same content as the file, unless re-encrypted
    await saveNow();
    render();
    toast("Profile " + p.name + " imported: " + p.links.length + " link(s)");
  }

  async function mergeImport(imp){
    if(!(await adoptImportedCreds(imp))) return;
    const stats = { folders: 0, links: 0, skipped: 0 };
    mergeProfileInto(data, flattenImport(imp), stats);
    await encryptPendingOf(data);
    scheduleSave(); render();
    alert("Merged into " + data.name + ": " + stats.links + " link(s) and " + stats.folders + " folder(s) added." +
      (stats.skipped ? "\n" + stats.skipped + " link(s) already present were skipped." : ""));
  }

  async function replaceWithImport(imp){
    if(!(await adoptImportedCreds(imp))) return;
    const src = flattenImport(imp);
    if(!confirm("Replace the " + data.links.length + " link(s) of " + data.name + " with the " + src.links.length + " link(s) of this file?")) return;
    data.links.forEach(l => { delete revealedCreds[l.id]; delete shownPasswords[l.id]; });
    data.folders = src.folders.length ? src.folders : [{ id: uid(), name: "General" }];
    data.links = src.links;
    activeFolder = ALL_ID;
    await encryptPendingOf(data);
    scheduleSave(); render();
  }

  $("importInput").addEventListener("change", (e)=>{
    const file = e.target.files[0];
    e.target.value = "";
    if(file) readImport(file);
  });
  async function runImport(fn){
    const imp = pendingImport;
    await closeTop();
    if(imp) await fn(imp);
  }
  $("importNewBtn").addEventListener("click", ()=> runImport(importAsNewProfile));
  $("importMergeBtn").addEventListener("click", ()=> runImport(mergeImport));
  $("importReplaceBtn").addEventListener("click", ()=> runImport(replaceWithImport));
  $("importCancel").addEventListener("click", closeTop);

  // ===== Export: the active profile's file, same format as on the computer =====
  function profileFile(){
    const json = JSON.stringify(profileFileContent(data), null, 2);
    return new File([json], safeFileName(data.name) + ".json", { type: "application/json" });
  }
  function exportDownload(){
    const f = profileFile();
    const url = URL.createObjectURL(f);
    const a = document.createElement("a");
    a.href = url; a.download = f.name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(()=> URL.revokeObjectURL(url), 2000);
    changed.delete(data.id); saveNow(); render();
    toast(f.name + " saved in Downloads");
  }
  async function exportShare(){
    const f = profileFile();
    try{
      await navigator.share({ files: [f], title: f.name });
      changed.delete(data.id); saveNow(); render();
    }catch(e){
      if(e.name !== "AbortError"){ console.error(e); exportDownload(); }
    }
  }
  let canShareFiles = false;
  try{ canShareFiles = !!navigator.canShare && navigator.canShare({ files: [new File(["{}"], "t.json", { type: "application/json" })] }); }catch(e){}

  // ===== Rendering =====
  function render(){ renderHeader(); renderMenu(); renderProfiles(); renderFolders(); renderScope(); renderList(); }

  function folderName(id){ const f = data.folders.find(x => x.id === id); return f ? f.name : "No folder"; }

  function renderHeader(){
    $("titleFolder").textContent = activeFolder === ALL_ID ? "All links" : folderName(activeFolder);
    $("titleProfile").textContent = data.name + (changed.has(data.id) ? " · changes not exported" : "");
    $("btnLockQuick").style.display = masterKey ? "inline-block" : "none";
    $("btnMenu").classList.toggle("has-badge", changed.has(data.id) || pendingCreds().length > 0);
  }

  function renderMenu(){
    $("mExportNote").textContent = changed.has(data.id) ? "Changes not exported yet" : "";
    $("mShare").style.display = canShareFiles ? "flex" : "none";
    const n = pendingCreds().length;
    $("mEncryptPending").style.display = n ? "flex" : "none";
    $("mEncryptPendingText").textContent = "Encrypt " + n + " imported credential" + (n > 1 ? "s" : "");
    $("mUnlock").style.display = vault.security && !masterKey ? "flex" : "none";
    $("mLock").style.display = masterKey ? "flex" : "none";
    $("mInstall").style.display = installPrompt ? "flex" : "none";
  }

  function renderProfiles(){
    const sel = $("profileSelect");
    sel.innerHTML = vault.profiles.map(p => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join("");
    sel.value = data.id;
    $("btnDeleteProfile").disabled = vault.profiles.length < 2;
  }

  function renderFolders(){
    const el = $("folderList");
    const items = [{ id: ALL_ID, name: "All links" }, ...data.folders];
    el.innerHTML = items.map(f => {
      const count = f.id === ALL_ID ? data.links.length : data.links.filter(l => l.folderId === f.id).length;
      return `<div class="folder-item${activeFolder === f.id ? " active" : ""}" data-folder="${f.id}">
        ${f.id !== ALL_ID ? `<span class="grip-h" data-grip="${f.id}" aria-hidden="true">⠿</span>` : `<span class="grip-sp"></span>`}
        <span class="name">${escapeHtml(f.name)}</span>
        <span class="count">${count}</span>
        ${f.id !== ALL_ID ? `<button class="ibtn" data-rename="${f.id}" aria-label="Rename ${escapeHtml(f.name)}">✎</button>
        <button class="ibtn" data-delfolder="${f.id}" aria-label="Delete ${escapeHtml(f.name)}">&times;</button>` : `<span style="width:72px"></span>`}
      </div>`;
    }).join("");
  }

  // ===== Reorder folders: drag the ⠿ handle up or down (All links stays first) =====
  let drag = null; // { id, el, pointerId, targetId, after, scrollTimer }
  const folderBox = $("folderList");

  function clearDrop(){ folderBox.querySelectorAll(".drop-before,.drop-after").forEach(el => el.classList.remove("drop-before","drop-after")); }

  function dragTargetAt(x, y){
    const el = document.elementFromPoint(x, y);
    const item = el && el.closest(".folder-item[data-folder]");
    if(!item || !folderBox.contains(item)) return null;
    return item;
  }

  function updateDrop(x, y){
    clearDrop();
    drag.targetId = null;
    let item = dragTargetAt(x, y);
    if(!item) return;
    let after;
    if(item.dataset.folder === ALL_ID){
      // Above the first folder: drop before it
      item = folderBox.querySelector(`.folder-item[data-folder]:not([data-folder="${ALL_ID}"])`);
      if(!item) return;
      after = false;
    }else{
      const r = item.getBoundingClientRect();
      after = y >= r.top + r.height / 2;
    }
    if(item.dataset.folder === drag.id) return;
    drag.targetId = item.dataset.folder;
    drag.after = after;
    item.classList.add(after ? "drop-after" : "drop-before");
  }

  // Near the top or bottom of the list: scroll it while dragging
  function autoScroll(y){
    clearInterval(drag.scrollTimer); drag.scrollTimer = null;
    const r = folderBox.getBoundingClientRect();
    const step = y < r.top + 40 ? -8 : y > r.bottom - 40 ? 8 : 0;
    if(!step) return;
    drag.scrollTimer = setInterval(()=>{
      folderBox.scrollTop += step;
      if(drag) updateDrop(drag.x, drag.y);
    }, 16);
  }

  function endDrag(apply){
    if(!drag) return;
    clearInterval(drag.scrollTimer);
    const { id, targetId, after } = drag;
    drag = null;
    folderBox.classList.remove("reordering");
    clearDrop();
    if(apply && targetId && targetId !== id){
      const from = data.folders.findIndex(x => x.id === id);
      if(from >= 0){
        const [moved] = data.folders.splice(from, 1);
        const to = data.folders.findIndex(x => x.id === targetId);
        data.folders.splice(to + (after ? 1 : 0), 0, moved);
        scheduleSave();
      }
    }
    render();
  }

  folderBox.addEventListener("pointerdown", (e)=>{
    const grip = e.target.closest("[data-grip]");
    if(!grip || drag) return;
    e.preventDefault();
    const el = grip.closest(".folder-item");
    drag = { id: grip.dataset.grip, el, pointerId: e.pointerId, targetId: null, after: false, scrollTimer: null, x: e.clientX, y: e.clientY };
    try{ grip.setPointerCapture(e.pointerId); }catch(err){}
    el.classList.add("dragging");
    folderBox.classList.add("reordering");
    if(navigator.vibrate) try{ navigator.vibrate(15); }catch(err){}
  });
  folderBox.addEventListener("pointermove", (e)=>{
    if(!drag || e.pointerId !== drag.pointerId) return;
    e.preventDefault();
    drag.x = e.clientX; drag.y = e.clientY;
    updateDrop(e.clientX, e.clientY);
    autoScroll(e.clientY);
  });
  folderBox.addEventListener("pointerup", (e)=>{ if(drag && e.pointerId === drag.pointerId) endDrag(true); });
  folderBox.addEventListener("pointercancel", (e)=>{ if(drag && e.pointerId === drag.pointerId) endDrag(false); });

  $("folderList").addEventListener("click", async (e)=>{
    if(e.target.closest("[data-grip]")) return; // the handle only reorders
    const ren = e.target.closest("[data-rename]");
    const del = e.target.closest("[data-delfolder]");
    if(ren){
      const f = data.folders.find(x => x.id === ren.dataset.rename);
      const name = (prompt("Rename folder:", f.name) || "").trim();
      if(name && name !== f.name){ f.name = name; scheduleSave(); render(); }
      return;
    }
    if(del){
      const id = del.dataset.delfolder;
      const f = data.folders.find(x => x.id === id);
      if(!confirm("Delete the folder \"" + f.name + "\"? Its links stay in All links.")) return;
      data.folders = data.folders.filter(x => x.id !== id);
      data.links.forEach(l => { if(l.folderId === id) l.folderId = null; });
      if(activeFolder === id) activeFolder = ALL_ID;
      scheduleSave(); render();
      return;
    }
    const item = e.target.closest("[data-folder]");
    if(item){
      activeFolder = item.dataset.folder;
      render();
      await closeTop();
    }
  });

  function renderScope(){
    document.querySelectorAll(".scope [data-scope]").forEach(b=>{
      const on = b.dataset.scope === searchScope;
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", on);
    });
    $("search").placeholder = searchScope === "folders" ? "Search a folder…" : "Search a link, a tag…";
  }

  function renderList(){
    const q = $("search").value.trim().toLowerCase();

    // Folders mode: the folders whose name matches
    if(searchScope === "folders" && q){
      const found = data.folders.filter(f => f.name.toLowerCase().includes(q));
      listEl.innerHTML = found.length
        ? found.map(f => `<div class="folder-card" data-openfolder="${f.id}">📁 <span>${escapeHtml(f.name)}</span><span class="count">${data.links.filter(l => l.folderId === f.id).length}</span></div>`).join("")
        : `<div class="empty"><div class="big">No folder found</div><p>No folder of ${escapeHtml(data.name)} contains “${escapeHtml(q)}”.</p></div>`;
      return;
    }

    const lq = searchScope === "links" ? q : "";
    let items = data.links.filter(l => activeFolder === ALL_ID || l.folderId === activeFolder);
    if(lq){
      items = items.filter(l =>
        (l.title||"").toLowerCase().includes(lq) || (l.url||"").toLowerCase().includes(lq) ||
        (l.tags||[]).some(t => t.toLowerCase().includes(lq)) || (l.note||"").toLowerCase().includes(lq));
    }
    items.sort((a,b) => compareNames(a.title || a.url, b.title || b.url));

    if(!items.length){
      listEl.innerHTML = `<div class="empty">
        <div class="big">${data.links.length ? "No links here" : "No links yet"}</div>
        <p>${data.links.length ? "No results for this search or folder." :
          "Import a profile's .json file from your computer (menu ⋮ → Import), or add a link with the + button."}</p>
      </div>`;
      return;
    }

    listEl.innerHTML = items.map(l => {
      let host = "";
      try{ host = new URL(l.url).hostname; }catch(e){}
      const rev = revealedCreds[l.id];
      return `<div class="card">
        <div class="card-top">
          <div class="favicon">${host ? `<img src="https://www.google.com/s2/favicons?sz=64&domain=${encodeURIComponent(host)}" alt="" loading="lazy">` : "?"}</div>
          <div class="link-info">
            <a class="link-title" href="${escapeHtml(l.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(l.title || l.url)}</a>
            <div class="link-url">${escapeHtml(l.url)}</div>
          </div>
        </div>
        ${(l.tags && l.tags.length) ? `<div class="link-tags">${l.tags.map(t => `<span class="tag">${escapeHtml(t)}</span>`).join("")}</div>` : ""}
        ${(l.note && shownNotes[l.id]) ? `<div class="link-note">${escapeHtml(l.note)}</div>` : ""}
        ${rev ? `<div class="cred-row">
          <div class="cred-line">👤 <b>${escapeHtml(rev.user || "—")}</b><button class="btn small" data-copyuser="${l.id}">Copy</button></div>
          <div class="cred-line">🔒 <b>${shownPasswords[l.id] ? escapeHtml(rev.pass || "—") : "•".repeat(Math.max((rev.pass||"").length, 1))}</b>
            <button class="btn small" data-togglepass="${l.id}">${shownPasswords[l.id] ? "Hide" : "Show"}</button>
            <button class="btn small" data-copypass="${l.id}">Copy</button></div>
        </div>` : ""}
        <div class="card-actions">
          ${(l.cred || l.pendingCred) ? `<button class="btn small" data-cred="${l.id}">🔑 ${rev ? "Hide" : (l.pendingCred && !l.cred ? "Encrypt & view" : "Credentials")}</button>` : ""}
          ${l.note ? `<button class="btn small" data-tognote="${l.id}">📝 ${shownNotes[l.id] ? "Hide note" : "Note"}</button>` : ""}
          <button class="btn small" data-edit="${l.id}" style="margin-left:auto">Edit</button>
        </div>
      </div>`;
    }).join("");
  }

  listEl.addEventListener("click", async (e)=>{
    const b = e.target.closest("[data-openfolder],[data-edit],[data-cred],[data-tognote],[data-togglepass],[data-copyuser],[data-copypass]");
    if(!b) return;
    const d = b.dataset;
    if(d.openfolder){
      activeFolder = d.openfolder;
      $("search").value = "";
      render();
    }else if(d.edit){
      openLinkModal(d.edit);
    }else if(d.tognote){
      shownNotes[d.tognote] = !shownNotes[d.tognote]; renderList();
    }else if(d.togglepass){
      shownPasswords[d.togglepass] = !shownPasswords[d.togglepass]; renderList();
    }else if(d.copyuser){
      await copy(revealedCreds[d.copyuser]?.user, "Username copied");
    }else if(d.copypass){
      await copy(revealedCreds[d.copypass]?.pass, "Password copied");
    }else if(d.cred){
      const id = d.cred;
      if(revealedCreds[id]){ delete revealedCreds[id]; delete shownPasswords[id]; renderList(); return; }
      const link = data.links.find(l => l.id === id);
      const key = await ensureMasterKey();
      if(!key) return;
      try{
        if(link.pendingCred && !link.cred){
          link.cred = await encryptJSON(key, link.pendingCred);
          revealedCreds[id] = link.pendingCred;
          delete link.pendingCred;
          scheduleSave();
        }else{
          revealedCreds[id] = await decryptJSON(key, link.cred);
        }
      }catch(err){ alert("Could not decrypt (wrong password?)."); return; }
      render();
    }
  });

  async function copy(text, msg){
    try{ await navigator.clipboard.writeText(text || ""); toast(msg); }
    catch(e){ alert("Could not copy: " + (e.message || e)); }
  }

  // ===== Search =====
  $("search").addEventListener("input", renderList);
  document.querySelectorAll(".scope [data-scope]").forEach(b=>{
    b.addEventListener("click", ()=>{
      searchScope = b.dataset.scope;
      try{ localStorage.setItem("searchScope", searchScope); }catch(e){}
      renderScope(); renderList();
    });
  });
  $("search").addEventListener("keydown", (e)=>{
    if(e.key !== "Enter") return;
    $("search").blur(); // closes the keyboard
    if(searchScope !== "folders") return;
    const q = $("search").value.trim().toLowerCase();
    const f = q && data.folders.find(x => x.name.toLowerCase().includes(q));
    if(f){ activeFolder = f.id; $("search").value = ""; render(); }
  });

  // ===== Profiles =====
  $("profileSelect").addEventListener("change", (e)=>{
    selectProfile(e.target.value);
    saveNow(); render();
  });
  $("btnAddProfile").addEventListener("click", ()=>{
    const name = (prompt("New profile name:") || "").trim();
    if(!name) return;
    if(vault.profiles.some(p => sameName(p.name, name))){ alert("A profile named \"" + name + "\" already exists."); return; }
    const p = newProfile(name);
    vault.profiles.push(p);
    selectProfile(p.id);
    scheduleSave(); render();
  });
  $("btnRenameProfile").addEventListener("click", ()=>{
    const name = (prompt("Rename profile:", data.name) || "").trim();
    if(!name || name === data.name) return;
    if(vault.profiles.some(p => p !== data && sameName(p.name, name))){ alert("A profile named \"" + name + "\" already exists."); return; }
    data.name = name;
    scheduleSave(); render();
  });
  $("btnDeleteProfile").addEventListener("click", ()=>{
    if(vault.profiles.length < 2) return;
    if(!confirm("Delete the profile \"" + data.name + "\" with its " + data.folders.length + " folder(s) and " + data.links.length + " link(s) from this phone?" +
      (changed.has(data.id) ? "\n\nIts latest changes were never exported: they will be lost." : "\n\nYour files on the computer don't change."))) return;
    const id = data.id;
    data.links.forEach(l => { delete revealedCreds[l.id]; delete shownPasswords[l.id]; });
    vault.profiles = vault.profiles.filter(p => p.id !== id);
    changed.delete(id);
    selectProfile(vault.profiles[0].id);
    saveNow(); render();
  });

  $("btnAddFolder").addEventListener("click", ()=>{
    const name = (prompt("New folder name:") || "").trim();
    if(!name) return;
    addFolder(data, { id: uid(), name });
    scheduleSave(); render();
  });

  // ===== Link window: edit, move to another profile or folder, delete =====
  function renderFolderSelect(profile){
    const p = profile || data;
    $("linkFolderInput").innerHTML = p.folders.length
      ? p.folders.map(f => `<option value="${f.id}">${escapeHtml(f.name)}</option>`).join("")
      : `<option value="">General (new folder)</option>`;
  }
  function chosenProfile(){ return vault.profiles.find(p => p.id === $("linkProfileInput").value) || data; }

  function openLinkModal(id){
    editingLinkId = id || null;
    removeCredFlag = false;
    const link = id ? data.links.find(l => l.id === id) : null;
    $("linkModalTitle").textContent = link ? "Edit link" : "New link";
    $("linkTitleInput").value = link ? link.title : "";
    $("linkUrlInput").value = link ? link.url : "";
    $("linkTagsInput").value = link ? (link.tags || []).join(", ") : "";
    $("linkNoteInput").value = link ? (link.note || "") : "";
    $("linkUserInput").value = ""; $("linkPassInput").value = "";
    $("credRemoveWrap").style.display = "none";
    if(link && link.cred){
      const rev = revealedCreds[link.id];
      if(rev){ $("linkUserInput").value = rev.user || ""; $("linkPassInput").value = rev.pass || ""; }
      else{ $("linkUserInput").placeholder = "•••• (saved — leave blank to keep)"; $("linkPassInput").placeholder = "•••• (saved)"; }
      $("credRemoveWrap").style.display = "block";
    }else{
      $("linkUserInput").placeholder = "Username"; $("linkPassInput").placeholder = "Password";
    }
    $("linkProfileInput").innerHTML = vault.profiles.map(p => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join("");
    $("linkProfileInput").value = data.id;
    renderFolderSelect();
    $("linkFolderInput").value = link ? (link.folderId || data.folders[0]?.id || "") : (activeFolder !== ALL_ID ? activeFolder : data.folders[0]?.id || "");
    $("linkMoveHint").style.display = "none";
    $("linkDeleteBtn").style.display = link ? "inline-block" : "none";
    openLayer("linkOverlay");
    if(!link) setTimeout(()=> $("linkTitleInput").focus(), 50);
  }

  $("linkProfileInput").addEventListener("change", ()=>{
    const p = chosenProfile();
    const cur = data.folders.find(f => f.id === $("linkFolderInput").value);
    renderFolderSelect(p);
    const same = cur && p.folders.find(f => sameName(f.name, cur.name));
    if(same) $("linkFolderInput").value = same.id;
    const hint = $("linkMoveHint");
    hint.textContent = p !== data ? (editingLinkId ? "The link will move to the profile " : "The link will be added to the profile ") + p.name + "." : "";
    hint.style.display = p !== data ? "block" : "none";
  });

  $("btnRemoveCred").addEventListener("click", ()=>{
    removeCredFlag = true;
    $("linkUserInput").value = ""; $("linkUserInput").placeholder = "Username";
    $("linkPassInput").value = ""; $("linkPassInput").placeholder = "Password";
    $("credRemoveWrap").style.display = "none";
  });

  $("linkCancel").addEventListener("click", closeTop);

  $("linkDeleteBtn").addEventListener("click", async ()=>{
    const id = editingLinkId;
    const link = data.links.find(l => l.id === id);
    if(!link || !confirm("Delete the link \"" + (link.title || link.url) + "\"?")) return;
    data.links = data.links.filter(l => l.id !== id);
    delete revealedCreds[id]; delete shownPasswords[id]; delete shownNotes[id];
    await closeTop();
    scheduleSave(); render();
    toast("Link deleted");
  });

  $("linkSaveBtn").addEventListener("click", async ()=>{
    let url = $("linkUrlInput").value.trim();
    const title = $("linkTitleInput").value.trim();
    if(!url){ alert("URL is required."); return; }
    if(!/^https?:\/\//i.test(url)) url = "https://" + url;
    const tags = $("linkTagsInput").value.split(",").map(t => t.trim()).filter(Boolean);
    const note = $("linkNoteInput").value.trim();
    const target = chosenProfile();
    let folderId = $("linkFolderInput").value;
    const userVal = $("linkUserInput").value;
    const passVal = $("linkPassInput").value;
    const id = editingLinkId;
    const existing = id ? data.links.find(l => l.id === id) : null;
    let cred = existing ? existing.cred : undefined;

    if(removeCredFlag){
      cred = undefined;
      if(id) delete revealedCreds[id];
    }else if(userVal || passVal){
      const key = await ensureMasterKey();
      if(!key) return;
      cred = await encryptJSON(key, { user: userVal, pass: passVal });
      if(id) revealedCreds[id] = { user: userVal, pass: passVal };
    }

    if(!folderId){
      const f = { id: uid(), name: "General" };
      addFolder(target, f);
      folderId = f.id;
    }
    if(existing){
      Object.assign(existing, { title: title || url, url, tags, note, folderId, cred });
      if(!cred) delete existing.cred;
      if(target !== data){
        data.links = data.links.filter(l => l !== existing);
        target.links.push(existing);
      }
    }else{
      const l = { id: uid(), title: title || url, url, tags, note, folderId, createdAt: Date.now() };
      if(cred) l.cred = cred;
      target.links.push(l);
    }
    await closeTop();
    if(target !== data){ changed.add(target.id); toast("Moved to " + target.name); }
    scheduleSave(); render();
  });

  // ===== Header, drawer and menu =====
  $("btnDrawer").addEventListener("click", ()=> openLayer("drawer"));
  $("btnMenu").addEventListener("click", ()=> { renderMenu(); openLayer("menu"); });
  $("btnLockQuick").addEventListener("click", lock);
  $("btnAddLink").addEventListener("click", ()=> openLinkModal(null));

  async function fromMenu(fn){ await closeTop(); fn(); }
  $("mImport").addEventListener("click", ()=> fromMenu(()=> $("importInput").click()));
  $("mExport").addEventListener("click", ()=> fromMenu(exportDownload));
  $("mShare").addEventListener("click", ()=> fromMenu(exportShare));
  $("mEncryptPending").addEventListener("click", ()=> fromMenu(encryptAllPending));
  $("mUnlock").addEventListener("click", ()=> fromMenu(ensureMasterKey));
  $("mLock").addEventListener("click", ()=> fromMenu(lock));
  $("mPassword").addEventListener("click", ()=> fromMenu(async ()=>{
    if(!vault.security){ if(await ensureMasterKey()) alert("Master password set."); }
    else await changeMasterPassword();
  }));

  // ===== Install on the home screen =====
  let installPrompt = null;
  window.addEventListener("beforeinstallprompt", (e)=>{ e.preventDefault(); installPrompt = e; renderMenu(); });
  window.addEventListener("appinstalled", ()=>{ installPrompt = null; renderMenu(); });
  $("mInstall").addEventListener("click", ()=> fromMenu(async ()=>{
    if(!installPrompt) return;
    installPrompt.prompt();
    await installPrompt.userChoice;
    installPrompt = null; renderMenu();
  }));

  // ===== Start =====
  async function init(){
    try{ if(localStorage.getItem("searchScope") === "folders") searchScope = "folders"; }catch(e){}
    let stored = null;
    try{
      stored = await kvGet("vault");
      changed = new Set((await kvGet("changed")) || []);
    }catch(e){ console.error(e); }
    try{ vault = stored ? normalizeVault(stored) : newVault(); }
    catch(e){ console.error(e); vault = newVault(); }
    selectProfile(vault.activeProfileId);
    history.replaceState({ vaultLayer: 0 }, "");
    render();
    // Asks Chrome to keep this data even when the phone runs low on space
    try{ if(navigator.storage && navigator.storage.persist) navigator.storage.persist(); }catch(e){}
    if("serviceWorker" in navigator && location.protocol !== "file:"){
      navigator.serviceWorker.register("sw.js").catch(console.error);
    }
  }
  init();
})();
