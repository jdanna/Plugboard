// Applies the cached color scheme before first paint (src/theme/engine.ts writes the cache). A separate file because
// the CSP (script-src 'self') blocks inline scripts.
(function () {
  try {
    var root = document.documentElement;
    var raw = localStorage.getItem("plugboard:appearance");
    if (!raw) {
      if (localStorage.getItem("plugboard:theme") === "light") root.dataset.theme = "light";
      return;
    }
    var cache = JSON.parse(raw);
    var mode = cache.mode === "system" ? (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark") : cache.mode;
    var scheme = cache[mode];
    if (!scheme) return;
    root.dataset.theme = mode;
    for (var k in scheme.vars) root.style.setProperty(k, scheme.vars[k]);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", scheme.bg);
  } catch (e) {
    /* storage blocked or cache unreadable: tokens.css defaults apply */
  }
})();
