// slot-check.js: the Stage-1 page. It answers the questions the real panel depends on when Vobiz hosts it:
//  1. Does Dynamics frame a page from integrations.vobiz.ai, and can the page find the org and load CIF?
//  2. Does click-to-call reach a cross-origin page?
//  3. Can the framed page use the microphone? If not, can a pop-up window opened from it?
//  4. Can the page open a WebSocket to Vobiz's WebRTC registrar?
// Everything it learns goes into a report the tester can copy and paste.
(function () {
  "use strict";

  var $ = function (id) { return document.getElementById(id); };
  var reportEl = $("report");
  var isPopup = new URLSearchParams(location.search).get("popup") === "1";
  var channel = ("BroadcastChannel" in window) ? new BroadcastChannel("vobiz-slot-check") : null;

  function log(line) {
    var t = new Date().toISOString().slice(11, 19);
    reportEl.value += t + "  " + line + "\n";
    reportEl.scrollTop = reportEl.scrollHeight;
  }
  function setBox(id, text, cls) { var el = $(id); el.textContent = text; el.className = "box " + (cls || ""); }

  // --- 1. where are we ---------------------------------------------------------------------------
  function describeContext() {
    var inFrame = window.top !== window.self;
    var ancestors = [];
    try { var ao = location.ancestorOrigins; if (ao) for (var i = 0; i < ao.length; i++) ancestors.push(ao[i]); } catch (e) { ancestors.push("(not readable)"); }
    log("page " + location.href);
    log("secure context: " + window.isSecureContext + "; in iframe: " + inFrame + (isPopup ? "; this is the pop-up window" : ""));
    log("ancestor origins: " + (ancestors.length ? ancestors.join(", ") : "(none)"));
    log("referrer: " + (document.referrer || "(none)"));
    log("browser: " + navigator.userAgent);
    var policy = document.permissionsPolicy || document.featurePolicy;
    if (policy && typeof policy.allowsFeature === "function") {
      log("permissions policy allows microphone here: " + policy.allowsFeature("microphone"));
    } else {
      log("permissions policy: not readable in this browser");
    }
  }

  // --- 2. CIF -----------------------------------------------------------------------------------
  function onClickToAct(data) {
    var p = VobizCifHost.parseEvent(data);
    var last = $("last");
    last.innerHTML = "Click-to-call received<b class=\"big\"></b><span></span>";
    last.querySelector("b").textContent = p.value || "(no number)";
    last.querySelector("span").textContent = "field " + (p.name || "?") + " · record " + (p.entityLogicalName || "?") + " · " + (p.recordTitle || "");
    last.className = "box ok";
    log("onclicktoact: " + JSON.stringify(p));
    return Promise.resolve(true);
  }

  function startCif() {
    var org = VobizCifHost.detectOrg();
    log("detected Dynamics org: " + (org || "(none)"));
    if (!org) {
      setBox("cif", "Not inside Dynamics. Open this page from the Vobiz panel in Sales Hub.", "bad");
      return;
    }
    setBox("cif", "Dynamics found (" + org + "). Loading Microsoft's phone-slot library…", "wait");
    VobizCifHost.load(org).then(function (cif) {
      cif.addHandler("onclicktoact", onClickToAct);
      setBox("cif", "Phone slot connected to " + org + ". Ready: click a phone number on a Contact.", "ok");
      log("CIF library loaded from the org; onclicktoact registered");
      return cif.getEnvironment().then(function (res) {
        var env = VobizCifHost.parseEvent(res);
        log("getEnvironment: " + JSON.stringify(env));
      }, function (err) { log("getEnvironment failed: " + err); });
    }).catch(function (err) {
      setBox("cif", "Dynamics found but the phone-slot library did not load: " + err.message, "bad");
      log("CIF load failed: " + err.message);
    });
  }

  // --- 3. microphone ------------------------------------------------------------------------------
  function testMic() {
    setBox("mic", "Microphone: asking…", "wait");
    var where = isPopup ? "pop-up" : "panel";
    var permState = "unknown";
    var q = (navigator.permissions && navigator.permissions.query)
      ? navigator.permissions.query({ name: "microphone" }).then(function (s) { permState = s.state; }, function () {})
      : Promise.resolve();
    return q.then(function () {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error("getUserMedia is not available here");
      return navigator.mediaDevices.getUserMedia({ audio: true });
    }).then(function (stream) {
      var label = stream.getAudioTracks().map(function (t) { return t.label || "(unnamed)"; }).join(", ");
      stream.getTracks().forEach(function (t) { t.stop(); });
      setBox("mic", "Microphone: WORKS in the " + where + " (" + label + ").", "ok");
      log("microphone in the " + where + ": granted (" + label + "); permission state before asking: " + permState);
      if (channel) channel.postMessage({ from: where, mic: "granted", label: label });
    }).catch(function (err) {
      var msg = (err && err.name ? err.name + ": " : "") + (err && err.message ? err.message : String(err));
      setBox("mic", "Microphone: BLOCKED in the " + where + " (" + msg + ").", "bad");
      log("microphone in the " + where + ": blocked (" + msg + "); permission state before asking: " + permState);
      if (channel) channel.postMessage({ from: where, mic: "blocked", error: msg });
    });
  }

  // --- 4. pop-up window ---------------------------------------------------------------------------
  function testPopup() {
    var url = new URL(location.href);
    url.searchParams.set("popup", "1");
    var w = window.open(url.toString(), "vobiz-slot-check", "width=420,height=640,popup=1");
    if (!w) { log("pop-up: BLOCKED (window.open returned null)"); return; }
    log("pop-up: opened; waiting for its microphone result…");
  }
  if (channel) {
    channel.onmessage = function (ev) {
      var d = ev.data || {};
      if (d.from === "pop-up") log("pop-up reports microphone " + d.mic + (d.label ? " (" + d.label + ")" : "") + (d.error ? " (" + d.error + ")" : ""));
    };
  }

  // --- 5. Vobiz WebRTC registrar reachability ----------------------------------------------------
  function testWss() {
    var url = "wss://registrar.vobiz.ai:5063/";
    var done = false;
    var ws;
    try { ws = new WebSocket(url, "sip"); } catch (e) { log("websocket to " + url + ": cannot even start (" + e.message + ")"); return; }
    var timer = setTimeout(function () { if (!done) { done = true; log("websocket to " + url + ": no answer in 8 s"); try { ws.close(); } catch (e) {} } }, 8000);
    ws.onopen = function () { if (done) return; done = true; clearTimeout(timer); log("websocket to " + url + ": OPEN (protocol " + (ws.protocol || "none") + ")"); ws.close(); };
    ws.onerror = function () { if (done) return; done = true; clearTimeout(timer); log("websocket to " + url + ": ERROR (blocked by the browser, the sandbox or the network)"); };
    ws.onclose = function (ev) { if (!done) { done = true; clearTimeout(timer); log("websocket to " + url + ": closed before opening, code " + ev.code); } };
  }

  // --- 6. report ----------------------------------------------------------------------------------
  function copyReport() {
    var text = reportEl.value;
    var fallback = function () { reportEl.focus(); reportEl.select(); try { document.execCommand("copy"); } catch (e) {} log("report selected; press Ctrl+C"); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(function () { log("report copied to the clipboard"); }, fallback);
    else fallback();
  }

  $("btnMic").addEventListener("click", testMic);
  $("btnPopup").addEventListener("click", testPopup);
  $("btnWss").addEventListener("click", testWss);
  $("btnCopy").addEventListener("click", copyReport);

  describeContext();
  if (isPopup) {
    setBox("cif", "This is the pop-up window. Testing the microphone here…", "wait");
    testMic();
  } else {
    startCif();
  }
})();
