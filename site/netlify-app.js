const api = '/api';
const observers = new Set();
let activeSession = null, starting = false, authMode = 'login', invite = null, authNotice = '', authBusy = false;
const isSB = () => Boolean(window.aveIdentity);
const getAveSid = () => activeSession?.sid || '';

async function sbReq(path, options = {}) {
  const response = await fetch(api + path, {
    cache: 'no-store', credentials: 'same-origin', ...options,
    headers: { ...(typeof options.body === 'string' ? { 'Content-Type': 'application/json' } : {}), ...options.headers },
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    const failure = new Error(result?.message || 'server_unavailable');
    failure.status = response.status;
    throw failure;
  }
  if (result === null && path === '/health') throw new Error('server_unavailable');
  return result;
}

const sbRpc = (name, args = {}) => sbReq('/rpc/' + name, { method: 'POST', body: JSON.stringify(args) });

async function sbCheck() {
  try {
    const result = await sbReq('/health', { signal: AbortSignal.timeout(10000) });
    return { ok: result?.ok === true, msg: 'Server ulangan' };
  } catch { return { ok: false, msg: 'Server javob bermadi' }; }
}

function sbMake() {
  return { collection: (collection) => {
    const path = '/docs?coll=' + encodeURIComponent(collection);
    return {
      doc: (id) => ({
        get: async () => {
          const [row] = await sbReq(path + '&id=' + encodeURIComponent(id));
          return { id, exists: Boolean(row), data: () => row?.data };
        },
        set: (data) => sbRpc('put_doc', { c: collection, i: id, d: data }),
        delete: () => sbRpc('del_doc', { c: collection, i: id }),
      }),
      onSnapshot: (notify, onError) => {
        let stopped = false, timer, previous;
        const stop = () => { stopped = true; clearTimeout(timer); observers.delete(stop); };
        const poll = async () => {
          if (stopped) return;
          try {
            const rows = await sbReq(path);
            if (stopped) return;
            const stamp = JSON.stringify(rows.map(({ id, updated }) => [id, updated]));
            if (stamp !== previous) {
              previous = stamp;
              notify({ docs: rows.map(({ id, data }) => ({ id, data: () => data })) });
            }
          } catch (failure) { if (!stopped) onError?.(failure); }
          if (!stopped) timer = setTimeout(poll, document.hidden ? 30000 : collection === 'chat' || collection === 'dm' ? 5000 : 12000);
        };
        observers.add(stop);
        poll();
        return stop;
      },
    };
  } };
}

function resetObservers() {
  observers.forEach((stop) => stop());
  accUnsub = projUnsub = cfgU = chatUn = repU = null;
  accList = repList = chat = dmList = teams = trs = null;
  projList = null;
  openProjId = '';
  ct = { t: 'all', peer: null };
}

async function getAcc(id) {
  const document = await db.collection('acc').doc(id).get();
  return document.data() || null;
}

async function putAcc(id, data) {
  const saved = await db.collection('acc').doc(id).set(data);
  accs[id] = saved;
  return saved;
}

function authError(failure) {
  if (failure.status === 401) return 'Email yoki parol noto‘g‘ri.';
  if (failure.status === 429) return 'Juda ko‘p urinish. Biroz kutib qayta urinib ko‘ring.';
  if (/confirm|tasdiq/i.test(failure.message)) return 'Email manzilingizni tasdiqlang.';
  return 'Amal bajarilmadi. Ma’lumotlarni tekshirib, qayta urinib ko‘ring.';
}

function welcome() {
  if (au.set) {
    $('#app').innerHTML = `<div class="auth-wrap"><div class="auth-top"><button type="button" class="param-btn" id="bkAuth">‹ Kirishga qaytish</button><span class="mu">⚙️ Parametrlar</span></div>${setBodyHtml()}</div>`;
    on('#bkAuth', () => { au.set = false; welcome(); });
    bindSetBody(welcome);
    return;
  }
  const registering = authMode === 'register', recovery = authMode === 'request';
  const passwordOnly = ['reset', 'invite'].includes(authMode);
  const heading = { login: L('login'), register: L('reg'), request: 'Parolni tiklash', reset: 'Yangi parol', invite: 'Taklifni qabul qilish' }[authMode];
  $('#app').innerHTML = `<div class="auth-wrap"><div class="auth-top"><div class="auth-brand">
    <button type="button" class="hamb" id="wMenuBtn" aria-label="Menyu">☰</button>
    <img class="auth-logo-img" src="${AVE_LOGO}" alt=""><div><h1 class="auth-title">${esc(appTitle())}</h1><div class="auth-sub">${esc(appSub())}</div></div>
    </div><button type="button" class="param-btn" id="openSet">⚙️ Parametrlar</button></div>
    <div class="c"><div class="ave-badge ok">● Serverga ulangan</div><h2>${esc(heading)}</h2>
    ${passwordOnly ? '' : `<div class="seg"><button type="button" class="${authMode === 'login' ? 'on' : ''}" id="authLogin">${L('login')}</button><button type="button" class="${registering ? 'on' : ''}" id="authRegister">${L('reg')}</button></div>`}
    <form id="authForm">
    ${registering ? `<label class="fl" for="authName">Ismingiz</label><input id="authName" maxlength="24" autocomplete="name" required>` : ''}
    ${passwordOnly ? '' : `<label class="fl" for="authEmail">Email</label><input type="email" id="authEmail" maxlength="254" autocomplete="email" placeholder="ism@misol.uz" required>`}
    ${recovery ? '' : `<label class="fl" for="pw">Parol</label>${pwf('pw', 'Parolni kiriting', authMode === 'login' ? 'current-password' : 'new-password')}`}
    ${registering || passwordOnly ? `<label class="fl" for="authRepeat">Parolni takrorlang</label>${pwf('authRepeat', 'Parolni takrorlang', 'new-password')}` : ''}
    ${registering ? '<label class="mu"><input type="checkbox" id="authTerms" required> Qoidalar va shartlarga roziman.</label> <button type="button" class="lk" id="authTermsShow">Qoidalarni o‘qish</button>' : ''}
    <div class="auth-err ${authNotice ? 'show' : ''}" id="em" role="status">${esc(authNotice)}</div>
    <button class="b" id="authSubmit" type="submit">${recovery ? 'Tiklash havolasini yuborish' : esc(heading)}</button>
    </form>
    ${authMode === 'login' ? '<button type="button" class="lk" id="authRecover">Parolni unutdingizmi?</button>' : ''}
    ${passwordOnly ? '' : `<button type="button" class="b g" id="gst">${L('guest')}</button>`}</div></div>`;
  on('#wMenuBtn', openWelcomeDrw);
  on('#openSet', () => { au.set = true; welcome(); });
  on('#authLogin', () => changeAuthMode('login'));
  on('#authRegister', () => changeAuthMode('register'));
  on('#authRecover', () => changeAuthMode('request'));
  on('#authTermsShow', showTerms);
  on('#gst', guest);
  bindAll();
  $('#authForm').onsubmit = submitAuth;
}

function changeAuthMode(mode) {
  authMode = mode;
  authNotice = '';
  welcome();
}

async function submitAuth(event) {
  event.preventDefault();
  if (authBusy) return;
  const email = $('#authEmail')?.value.trim(), password = $('#pw')?.value || '';
  if (['register', 'reset', 'invite'].includes(authMode)) {
    const problem = pwProblem(password, '');
    if (problem || password !== $('#authRepeat')?.value) return err(problem || 'Parollar mos kelmadi.');
  }
  if (authMode === 'login' && !password) return err('Parolni kiriting.');
  const submit = $('#authSubmit');
  authBusy = true;
  submit.disabled = true;
  err('Tekshirilmoqda…');
  try {
    if (authMode === 'request') {
      await window.aveIdentity.requestPasswordRecovery(email);
      authNotice = 'Agar bu email ro‘yxatdan o‘tgan bo‘lsa, tiklash havolasi yuborildi.';
      authMode = 'login';
      return welcome();
    }
    if (authMode === 'register') {
      const name = $('#authName').value.trim();
      if (!name) return err('Ismingizni kiriting.');
      if (!$('#authTerms')?.checked) return err('Qoidalar va shartlarga rozilik bildiring.');
      const user = await window.aveIdentity.signup(email, password, { full_name: name });
      store.s('tcv', termsVer());
      if (!user.confirmedAt) {
        authMode = 'login';
        authNotice = 'Tasdiqlash havolasi emailingizga yuborildi.';
        return welcome();
      }
    } else if (authMode === 'reset') await window.aveIdentity.updateUser({ password });
    else if (authMode === 'invite') {
      await window.aveIdentity.acceptInvite(invite, password);
      invite = null;
    } else await window.aveIdentity.login(email, password);
    const state = await openSession();
    if (!state) throw new Error('auth_required');
    authMode = 'login';
    authNotice = '';
    await applySession(state);
  } catch (failure) { err(authError(failure)); }
  finally { authBusy = false; submit.disabled = false; }
}

const openSession = () => sbReq('/session', { method: 'POST', body: JSON.stringify({ device: getDeviceLabel() }) });

async function applySession(state, target) {
  resetObservers();
  if (state?.id !== activeSession?.id) {
    upFiles = [];
    upLogo = '';
    draft = { name: '', av: '', l: 1, lg: '', pw: '' };
  }
  activeSession = state;
  ADM = state?.admin === true;
  prof = state ? { key: state.id, name: state.name, av: state.av, l: state.l, bio: state.bio || '', admin: ADM } : null;
  accs = state ? { [state.id]: { ...prof, pts: state.pts, ok: state.ok, all: state.all } } : {};
  PREM_STATE = { active: false, tier: 'free', status: 'none' };
  loadSt();
  if (state) {
    Object.assign(st, { pts: +state.pts || 0, ok: +state.ok || 0, all: +state.all || 0 });
    saveSt();
  }
  view = target || (state ? 'home' : 'welcome');
  db = sbMake();
  uid = 'netlify';
  startDb();
  draw();
  termsGate();
  if (state) {
    await refreshPremium();
    if (['devs', 'qstudio'].includes(view)) draw();
  }
}

async function bootServerFirst() {
  if (starting) return;
  if (!isSB()) { renderConfigErrorGate(); return; }
  starting = true;
  SB_BOOTING = true;
  renderBootGate();
  try {
    SBST = await sbCheck();
    if (!SBST.ok) throw new Error('offline');
    SB_ONLINE = true;
    let callback = null;
    try { callback = await window.aveIdentity.handleAuthCallback(); }
    catch { authNotice = 'Havola eskirgan yoki noto‘g‘ri. Yangisini so‘rang.'; }
    if (callback?.type === 'recovery' || callback?.type === 'invite') {
      invite = callback.type === 'invite' ? callback.token : null;
      authMode = callback.type === 'invite' ? 'invite' : 'reset';
      return await applySession(null);
    }
    await window.aveIdentity.getUser();
    const state = callback?.user ? await openSession() : await sbReq('/session');
    const shareMatch = /^#avehub-([\w-]{1,128})$/.exec(location.hash);
    await applySession(state, shareMatch ? 'projects' : undefined);
    if (shareMatch) {
      openProjId = shareMatch[1];
      const shared = await db.collection('proj').doc(openProjId).get();
      if (shared.exists) {
        if (!projList?.some((project) => project.id === shared.id)) projList = [{ ...shared.data(), id: shared.id }, ...(projList || [])];
        if (view === 'projects') projectsV();
      } else { openProjId = ''; toast('Loyiha topilmadi yoki u yopiq.'); }
    }
  } catch {
    SB_ONLINE = false;
    resetObservers();
    renderOfflineGate();
  } finally { SB_BOOTING = false; starting = false; }
}

function guest() { applySession(null, 'home'); }

async function logout() {
  try { await sbReq('/session', { method: 'DELETE' }); } catch {}
  try { await window.aveIdentity.logout(); } catch {}
  authMode = 'login';
  authNotice = '';
  draft = { name: '', av: '', l: 1, lg: '', pw: '' };
  await applySession(null);
}

async function updCred() {
  const password = $('#np')?.value || '';
  const problem = pwProblem(password, '');
  if (problem || password !== $('#n2')?.value) return err(problem || 'Parollar mos kelmadi.');
  try {
    await window.aveIdentity.updateUser({ password });
    toast('Parol yangilandi.');
    $('#np').value = $('#n2').value = '';
  } catch (failure) { err(authError(failure)); }
}

function gateV() {
  $('#app').innerHTML = `<div class="top"><button class="lk" id="bkGate">‹ Orqaga</button><b>🛡 Admin</b></div><div class="c"><b>Admin huquqi kerak</b><p class="mu">Boshqaruv paneli faqat administrator roliga ega hisoblar uchun.</p>${prof ? '' : '<button type="button" class="b" id="adminLogin">Kirish</button>'}</div>`;
  on('#bkGate', () => go('home'));
  on('#adminLogin', () => go('welcome'));
}

async function saveEdit() {
  const name = draft.name.trim();
  if (!name || !prof) return;
  try {
    const saved = await putAcc(prof.key, { ...prof, name, av: draft.av, l: draft.l, pts: st.pts, ok: st.ok, all: st.all });
    prof = { ...prof, name: saved.name, av: saved.av, l: saved.l, bio: saved.bio || '' };
    sync();
    toast('Profil saqlandi.');
    draw();
  } catch (failure) { toast(safeErr(failure)); }
}

async function sbStorageUpload(path, file) {
  const result = await sbReq('/files?path=' + encodeURIComponent(path), { method: 'POST', body: file });
  return result.path;
}

const sbStorageDelete = (path) => sbReq('/files?path=' + encodeURIComponent(path), { method: 'DELETE' });

async function downloadProjectFile(project, file) {
  if (file.storagePath) {
    const url = `${api}/files?path=${encodeURIComponent(file.storagePath)}&project=${encodeURIComponent(project.id)}`;
    const response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) throw new Error('download_failed');
    return saveProjectDownload(file.name, URL.createObjectURL(await response.blob()), true);
  }
  const content = file.content || '';
  const binary = /^data:(?:image\/(?:png|jpe?g|webp)|application\/pdf);base64,[A-Za-z0-9+/=]+$/.test(content);
  saveProjectDownload(file.name, binary ? content : URL.createObjectURL(new Blob([content], { type: 'text/plain' })), !binary);
}

function saveProjectDownload(name, href, revoke) {
  const link = document.createElement('a');
  link.href = href;
  link.download = name;
  link.click();
  if (revoke) setTimeout(() => URL.revokeObjectURL(href), 1000);
}

async function projectAction(project, action, extra = {}) {
  if (!prof) return toast('Davom etish uchun tizimga kiring.');
  try {
    const updated = await sbRpc('project_action', { id: project.id, action, ...extra });
    Object.assign(project, updated);
    if (view === 'projects') projectsV();
  } catch (failure) { toast(safeErr(failure)); }
}

setInterval(async () => {
  if (!SB_ONLINE || !activeSession || document.hidden) return;
  try {
    const state = await sbReq('/session');
    if (!state) {
      await logout();
      toast('Sessiya bekor qilingan yoki muddati tugagan.');
    } else if (state.admin !== ADM) await applySession(state);
  } catch {}
}, 30000);

addEventListener('offline', () => { SB_ONLINE = false; resetObservers(); renderOfflineGate(); });
addEventListener('online', () => { if (!SB_ONLINE) bootServerFirst(); });
