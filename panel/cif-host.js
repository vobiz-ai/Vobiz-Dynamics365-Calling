// cif-host.js: finds the Dynamics org that frames this page, loads Microsoft's Channel Integration
// Framework library from that org, and hands back the Microsoft.CIFramework object.
// CIF 1.0 (Sales Hub, Customer Service Hub) and CIF 2.0 (Copilot Service workspace) both load the
// same msdyn_ciLibrary.js from the org, so one page serves both.
(function (global) {
  "use strict";

  var ORG_HOST = /\.dynamics\.com$/i; // Dynamics 365 online. Sovereign clouds (dynamics.cn, dynamics-ex) come later.

  function asDynamicsOrigin(candidate) {
    try {
      var u = new URL(candidate);
      if (u.protocol === "https:" && ORG_HOST.test(u.hostname)) return u.origin;
    } catch (e) { /* not a URL */ }
    return null;
  }

  // Order: an explicit ?base= (what Microsoft's sample uses), then the framing page's origin
  // (Chromium and Safari expose it as ancestorOrigins), then the referrer. Every candidate must be an
  // https *.dynamics.com origin, because the result decides which host we load a script from.
  function detectOrg() {
    var candidates = [];
    var fromQuery = new URLSearchParams(global.location.search).get("base");
    if (fromQuery) candidates.push(fromQuery);
    try {
      var ao = global.location.ancestorOrigins;
      if (ao) for (var i = 0; i < ao.length; i++) candidates.push(ao[i]);
    } catch (e) { /* not supported */ }
    if (global.document.referrer) candidates.push(global.document.referrer);
    for (var j = 0; j < candidates.length; j++) {
      var origin = asDynamicsOrigin(candidates[j]);
      if (origin) return origin;
    }
    return null;
  }

  function load(org, timeoutMs) {
    timeoutMs = timeoutMs || 15000;
    return new Promise(function (resolve, reject) {
      if (global.Microsoft && global.Microsoft.CIFramework) return resolve(global.Microsoft.CIFramework);
      var s = global.document.createElement("script");
      s.src = org + "/webresources/Widget/msdyn_ciLibrary.js";
      s.setAttribute("data-crmurl", org);
      s.setAttribute("data-cifid", "CIFMainLibrary");
      s.onerror = function () { reject(new Error("could not download msdyn_ciLibrary.js from " + org)); };
      global.document.head.appendChild(s);
      var started = Date.now();
      (function poll() {
        var cif = global.Microsoft && global.Microsoft.CIFramework;
        if (cif && typeof cif.addHandler === "function") return resolve(cif);
        if (Date.now() - started > timeoutMs) return reject(new Error("the library loaded but did not initialise within " + timeoutMs + " ms"));
        global.setTimeout(poll, 200);
      })();
    });
  }

  // CIF 1.0 passes event data as a JSON string; CIF 2.0 passes an object. Accept both.
  function parseEvent(data) {
    if (typeof data !== "string") return data || {};
    try { return JSON.parse(data); } catch (e) { return { value: data }; }
  }

  global.VobizCifHost = { detectOrg: detectOrg, load: load, parseEvent: parseEvent };
})(window);
