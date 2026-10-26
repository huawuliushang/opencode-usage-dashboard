(function () {
  try {
    var pref = localStorage.getItem('opencode-usage.theme.v1');
    if (pref !== 'light' && pref !== 'dark') pref = 'auto';
    var dark = pref === 'dark' || (pref === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
  } catch (e) {}
})();
