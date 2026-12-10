// Runs before first paint (see index.html). Kept in sync with src/theme.ts.
(function () {
  try {
    var t = localStorage.getItem('faro.theme');
    if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
  } catch (e) {
    // Storage can be unavailable (private mode, blocked cookies): the system theme applies.
  }
})();
