(function () {
  var rawPort = new URLSearchParams(window.location.search).get("apiPort");
  var fallbackPort = (window.location.protocol === "http:" || window.location.protocol === "https:") && window.location.port
    ? window.location.port
    : "8000";
  var apiPort = fallbackPort;
  if (rawPort && /^\d{1,5}$/.test(rawPort)) {
    var parsedPort = parseInt(rawPort, 10);
    if (parsedPort >= 1 && parsedPort <= 65535) {
      apiPort = String(parsedPort);
    }
  }
  var host = window.location.hostname;
  var apiHost = (host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1") ? host : "localhost";
  window.QuingApp = window.QuingApp || {};
  window.QuingApp.apiBase = "http://" + apiHost + ":" + apiPort;

  document.addEventListener("DOMContentLoaded", function () {
    var logo = document.querySelector(".brand-logo");
    if (logo) {
      logo.addEventListener("error", function () {
        logo.style.display = "none";
      });
    }
  });
})();
