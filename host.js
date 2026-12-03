// Masomo School Analytic: hosted layer.
// Connects the app to Supabase (real accounts, shared database, M-Pesa, SMS, AI, result links).
(() => {
  const C = window.MASOMO || {};
  if (!C.SUPABASE_URL || !C.SUPABASE_ANON_KEY) {
    document.body.innerHTML = '<p style="padding:20px;font:16px system-ui">Missing config.js. Copy config.example.js to config.js and fill it in.</p>';
    return;
  }
  const SU = C.SUPABASE_URL.replace(/\/$/, ""), AK = C.SUPABASE_ANON_KEY, FN = SU + "/functions/v1", DOM = C.AUTH_DOMAIN || "users.masomo.app";
  window.BLOBBASE = SU + "/storage/v1/object/public/materials/";
  let SES = null, ROLE = "", TM = null;
  try { SES = JSON.parse(sessionStorage.getItem("masomo_ses")); } catch (e) { /* none */ }
  const saveSes = (s) => { SES = s; try { s ? sessionStorage.setItem("masomo_ses", JSON.stringify(s)) : sessionStorage.removeItem("masomo_ses"); } catch (e) { /* ignore */ } };

  async function authReq(path, body) {
    const r = await fetch(SU + "/auth/v1/" + path, { method: "POST", headers: { apikey: AK, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error_description || j.msg || "Sign-in failed");
    return j;
  }
  const setSes = (j) => saveSes({ access: j.access_token, refresh: j.refresh_token, exp: Date.now() + (j.expires_in - 60) * 1000 });
  async function token() {
    if (!SES) throw { code: "unauthorized" };
    if (Date.now() > SES.exp) {
      try { setSes(await authReq("token?grant_type=refresh_token", { refresh_token: SES.refresh })); } catch (e) { saveSes(null); throw { code: "unauthorized" }; }
    }
    return SES.access;
  }
  async function call(url, body, auth = true) {
    const h = { "Content-Type": "application/json", apikey: AK };
    if (auth) h.Authorization = "Bearer " + (await token());
    const r = await fetch(url, { method: "POST", headers: h, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      const e = new Error(j.error || "Request failed");
      e.code = r.status === 403 ? "invalid_argument" : r.status === 401 ? "unauthorized" : r.status === 429 ? "rate_limited" : "error";
      throw e;
    }
    return j;
  }
  const api = (b) => call(FN + "/api", b);
  const hook = (p, b) => call(FN + "/hook" + p, b || {}, false);

  // Database adapter: same shape the app already uses (collection().get(), doc().set()).
  function dba() {
    let cache = null;
    const ro = () => ROLE === "parent" || ROLE === "learner";
    return {
      collection(n) {
        return { async get() {
          if (n === "cfg" || !cache) cache = (await api({ op: "state" })).state;
          const rows = cache[n] || [];
          return { empty: !rows.length, docs: rows.map((r) => ({ id: r.id, data: () => r.data })) };
        } };
      },
      doc(path) {
        const i = path.indexOf("/"), c = path.slice(0, i), id = path.slice(i + 1);
        return {
          async set(d) { if (ro() && c !== "chat") return; await api({ op: "set", c, id, data: d }); },
          async delete() { if (ro()) return; await api({ op: "del", c, id }); },
        };
      },
    };
  }

  const MIME = { pdf: "application/pdf", html: "text/html", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation", csv: "text/csv", txt: "text/plain", md: "text/markdown" };
  const DOWNLOADS = { async save({ filename, data }) {
    const ext = (filename.split(".").pop() || "").toLowerCase();
    const b = data instanceof Blob ? data : new Blob([data], { type: MIME[ext] || "application/octet-stream" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(b); a.download = filename; document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
    return { saved: true };
  } };
  const SAMPLE = Object.assign(
    async (prompt, o = {}) => { const r = await api({ op: "ai", prompt }); if (o.onText) o.onText({ text: r.text }); return { text: r.text }; },
    { json: async (prompt) => { const r = await api({ op: "ai", prompt }); const m = r.text.match(/\{[\s\S]*\}/); return JSON.parse(m ? m[0] : r.text); } },
  );
  const ASSETS = {
    async upload(file, o) {
      const ext = (file.name.split(".").pop() || "bin").toLowerCase().replace(/[^a-z0-9]/g, "");
      const id = crypto.randomUUID().replace(/-/g, "") + "." + ext;
      const r = await fetch(SU + "/storage/v1/object/materials/" + id, { method: "POST", headers: { apikey: AK, Authorization: "Bearer " + (await token()), "Content-Type": (o && o.type) || file.type || "application/octet-stream" }, body: file });
      if (!r.ok) throw { code: "upload_failed" };
      return { id, url: BLOBBASE + id, sizeBytes: file.size };
    },
    async delete(id) { await fetch(SU + "/storage/v1/object/materials/" + id, { method: "DELETE", headers: { apikey: AK, Authorization: "Bearer " + (await token()) } }); },
  };
  window.claude = { use: async (n) => (n === "downloads" ? DOWNLOADS : n === "sample" ? (SES ? SAMPLE : null) : n === "assets" ? (["admin", "teacher"].includes(ROLE) ? ASSETS : null) : n === "db" ? (SES ? dba() : null) : null) };

  function startTimer() {
    clearInterval(TM);
    TM = setInterval(async () => {
      if (!DB || !U || syncing || pt || $("#modal").style.display === "flex") return;
      const a = document.activeElement;
      if (a && /INPUT|SELECT|TEXTAREA/.test(a.tagName)) return;
      try { if ((await pull()) === "changed") { go(); setStatus("Connected · updated"); } } catch (e) { /* ignore */ }
    }, 45000);
  }

  async function afterLogin() {
    try {
      const me = await api({ op: "me" });
      ROLE = me.role; DB = dba();
      let r; try { r = await pull(); } catch (e) { r = false; }
      U = { role: me.role, id: me.uid, sid: me.sid || null, name: me.name, cls: me.cls };
      if (r === false) {
        if (me.role === "admin") { firstRun(); go(); return; }
        toast("The school has not been set up yet. Please ask the administrator."); saveSes(null); U = null; DB = null; go(); return;
      }
      if (me.sid) { const s = S.students.find((x) => x.id === me.sid); if (s) { U.cls = s.cls; U.name = me.role === "parent" ? "Parent of " + s.name.split(" ")[0] : s.name; } }
      ui.v = "dash"; ui.th = ""; if (U.cls) ui.cls = U.cls;
      ready = true; setStatus("Connected"); go(); startTimer();
    } catch (e) {
      toast(e.message === "pending" ? "Your account is waiting for the administrator to approve it." : "Could not sign in. Please try again.");
      saveSes(null); U = null; DB = null; go();
    }
  }

  window.doLogin = async function () {
    const e = $("#l_e").value.trim(), p = $("#l_p").value;
    if (!e || !p) return toast("Enter your details");
    const pl = lt === "parent" || lt === "learner";
    const email = pl ? e.toLowerCase() + "-" + lt + "@" + DOM : e.toLowerCase();
    try { setSes(await authReq("token?grant_type=password", { email, password: p })); } catch (x) { return toast("Those details do not match. Check them, or register first."); }
    await afterLogin();
  };
  window.doRegister = async function () {
    const p = $("#r_p").value;
    if (p.length < 6) return toast("Use a password of 6 or more characters");
    try {
      if (lt === "parent" || lt === "learner") { await hook("/register", { role: lt, adm: $("#r_a").value.trim(), verify: $("#r_v").value.trim(), password: p }); toast("Account created. You can sign in now."); }
      else { await hook("/register", { role: $("#r_r").value, name: $("#r_n").value.trim(), email: $("#r_e").value.trim(), password: p }); toast("Request sent. The administrator will approve your account."); }
      lm = "in"; go();
    } catch (e) { toast(e.message || "Could not register"); }
  };
  const _login = window.login;
  window.login = function () { return _login().replace(/<details class="demo">[\s\S]*?<\/details>/, ""); };

  window.hostLogout = async function () {
    saveSes(null); DB = null; ROLE = ""; U = null; clearInterval(TM); S = seed("junior");
    try { const i = await hook("/info"); if (i && i.name) S.school.name = i.name; } catch (e) { /* ignore */ }
    go();
  };

  // First sign-in of the administrator on an empty school.
  window.firstRun = function () {
    showM(`<h3>Set up your school</h3><label>School name</label><input id="fr_n" style="width:100%"><label>School category</label><select id="fr_l" style="width:100%">${Object.keys(LV).map((k) => `<option value="${k}">${esc(LV[k].name)} (${LV[k].range})</option>`).join("")}</select><p><button class="pri wide" onclick="doFirstRun()">Create my school</button></p>`);
  };
  window.doFirstRun = async function () {
    const n = $("#fr_n").value.trim(), k = $("#fr_l").value;
    if (!n) return toast("Enter the school name");
    const me = (S.users || []).find((x) => x.id === U.id);
    const D = seed(k); D.school.name = n;
    D.users = [{ id: U.id, name: U.name, role: "admin", email: me ? me.email : "", cls: "", status: "active" }];
    D.students = []; D.pays = []; D.marks = {}; D.att = {}; D.msgs = []; D.log = [];
    resetWork(D); D.tt = {}; genTT(D);
    S = D; snap = { b: {}, l: {}, m: {} }; closeM(); toast("Setting up your school…");
    await push(); ready = true; setStatus("Connected"); ui.v = "dash"; go(); startTimer();
  };

  // Users: real accounts are created on the server.
  window.addUser = async function () {
    const n = $("#u_n").value.trim(), e = $("#u_e").value.trim(), p = $("#u_p").value;
    if (!n || !e || p.length < 6) return toast("Enter a name, an email and a password of 6 or more characters");
    try { await api({ op: "createUser", name: n, role: $("#u_r").value, email: e, password: p, cls: $("#u_c").value }); await pull(); go(); toast("User added"); } catch (x) { toast(x.message || "Could not add the user"); }
  };
  window.approveUser = async function (id) { try { await api({ op: "approve", uid: id }); await pull(); go(); toast("Account approved"); } catch (x) { toast("Could not approve the account"); } };
  window.saveUser = async function (id) {
    const u = S.users.find((x) => x.id === id); if (!u) return;
    const n = $("#e_n").value.trim(), e = $("#e_e").value.trim();
    if (!n || !e) return toast("Name and email are needed");
    const r = u.id === U.id ? u.role : $("#e_r").value;
    if (u.role === "admin" && r !== "admin" && S.users.filter((x) => x.role === "admin").length < 2) return toast("Keep at least one administrator");
    const pw = $("#e_p").value;
    if (pw) { if (pw.length < 6) return toast("Use 6 or more characters"); try { await api({ op: "setPassword", uid: id, password: pw }); } catch (x) { return toast("Could not change the password"); } }
    const old = u.name; u.name = n; u.role = r; u.cls = $("#e_c").value; // sign-in email cannot be changed here
    if (u.id === U.id) { U.name = n; U.cls = u.cls; }
    closeM(); sv("Edited user " + old); go(); toast("User updated");
  };

  // M-Pesa (STK push), SMS sending and result links.
  window.hostStk = async function (sid, pre = "mp") {
    const a = +$("#" + pre + "_a").value, p = $("#" + pre + "_p").value.trim();
    if (!(a >= 1)) return toast("Enter the amount");
    try { const r = await api({ op: "mpesaStk", sid, phone: p, amount: a }); toast(r.message || "Check the phone and enter the M-Pesa PIN"); } catch (e) { toast(e.message || "Could not start the payment"); }
  };
  window.hostFill = function () { const s = S.students.find((x) => x.id === $("#mq_s").value); if (s) { $("#mq_p").value = s.phone || ""; $("#mq_a").value = Math.max(0, bal(s)); } };
  const _pf = V.pfees, _fin = V.fin, _sms = V.sms;
  V.pfees = function () {
    const s = me(), b = bal(s);
    return _pf() + `<div class="box"><h3>Pay fees with M-Pesa</h3><p class="mut">You will get a prompt on your phone. Enter your M-Pesa PIN to pay. Your balance updates after the payment is confirmed.</p><div class="row"><input id="mp_p" value="${esc(s.phone || "")}" inputmode="tel" placeholder="M-Pesa phone number"><input id="mp_a" type="number" value="${b > 0 ? b : ""}" placeholder="Amount"><button class="pri" onclick="hostStk('${s.id}')">Pay with M-Pesa</button></div></div>`;
  };
  V.fin = function () {
    setTimeout(() => { if ($("#mq_s")) hostFill(); }, 0);
    return _fin() + `<div class="box"><h3>Request payment by M-Pesa</h3><div class="row"><select id="mq_s" onchange="hostFill()">${stuOpts(act())}</select><input id="mq_p" placeholder="Parent phone"><input id="mq_a" type="number" placeholder="Amount"><button class="pri" onclick="hostStk($('#mq_s').value,'mq')">Send request</button></div><p class="mut">Payments made to the paybill with the admission number as the account are recorded automatically.</p></div>`;
  };
  window.hostSend = async function () {
    const q = mineSms().filter((m) => !m.sent);
    if (!q.length) return toast("Nothing queued");
    toast("Sending…");
    try {
      const r = await api({ op: "sendSms", items: q.map((m) => ({ id: m.id, phone: m.phone, text: m.text })) });
      const ok = r.results.filter((x) => x.ok).length;
      await pull(); go(); toast(ok + " of " + q.length + " sent");
    } catch (e) { toast(e.message || "Could not send"); }
  };
  window.hostLinks = async function () {
    const R = U.role, pool = R === "teacher" ? (U.cls ? cst(U.cls) : []) : act().filter((s) => ui.sc === "All" || s.cls === ui.sc);
    const g = pool.filter((s) => s.phone && mean(s, ui.ex) != null);
    if (!g.length) return toast("No learners with marks and a phone number");
    try {
      const r = await api({ op: "makeLinks", sids: g.map((s) => s.id), exam: ui.ex });
      S.sms = S.sms || []; let n = 0;
      g.forEach((s) => { const u = r.links[s.id]; if (!u) return; S.sms.push({ id: uid(), sid: s.id, name: s.name, guardian: s.guardian || "Parent", phone: s.phone, text: "Dear " + (s.guardian || "Parent") + ", " + s.name + "'s " + ui.ex + " report card: " + u + " - " + S.school.name, type: "link", date: today(), by: U.id, sent: 0 }); n++; });
      sv("Queued " + n + " result links"); go(); toast(n + " result links queued");
    } catch (e) { toast(e.message || "Could not create the links"); }
  };
  V.sms = function () { return _sms() + `<div class="box"><h3>Send now</h3><p class="mut">Sends the queued messages through your SMS provider. Result links open the report card in any phone browser. For basic phones, use the “Results with all subjects” message, which carries the marks in the text itself.</p><div class="row"><button class="pri" onclick="hostSend()">Send queued messages</button><button class="ghost" onclick="hostLinks()">Queue result links for this class</button></div></div>`; };

  // Public report card (opened from the SMS link).
  async function publicView(t) {
    try {
      const r = await hook("/link", { t }), st = r.state;
      DB = { collection(n) { const rows = st[n] || []; return { get: async () => ({ empty: !rows.length, docs: rows.map((x) => ({ id: x.id, data: () => x.data })) }) }; } };
      await pull(); DB = null;
      const s = S.students.find((x) => x.id === r.sid);
      U = { role: "parent", id: r.sid, sid: r.sid, name: "Parent", cls: s.cls }; ui.ex = r.exam;
      $("#app").innerHTML = `<div style="max-width:900px;margin:0 auto;padding:12px"><div class="row" style="margin-bottom:10px">${mlogo(34)}<b style="font-size:18px">Masomo School Analytic</b></div><div class="box row"><button class="pri" onclick="pdfCards([me()],'ReportCard_'+me().adm+'.pdf')">Download PDF</button></div>${rcHTML(s, r.exam)}</div>`;
    } catch (e) {
      $("#app").innerHTML = '<div style="padding:30px;text-align:center"><h2>This link is not valid</h2><p class="mut">It may have expired. Please ask the school for a new one.</p></div>';
    }
  }

  window.hostBoot = async function () {
    ready = true;
    const t = new URLSearchParams(location.search).get("t");
    try { const i = await hook("/info"); if (i && i.name) { S.school.name = i.name; if (i.level) S.school.level = i.level; if (i.motto) S.school.motto = i.motto; if (i.logo) S.theme = { color: i.color || "#1f6fd8", logo: i.logo }; } } catch (e) { /* ignore */ }
    if (t) return publicView(t);
    if (SES) { try { await afterLogin(); return; } catch (e) { /* fall through */ } }
    setStatus(""); go();
  };
  if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("sw.js").catch(() => {});
})();
