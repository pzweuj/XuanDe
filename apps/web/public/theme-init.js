;(function () {
  try {
    var t = localStorage.getItem('xuande.colorTheme')
    if (!t && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
      t = 'dark'
    }
    if (t === 'dark') {
      document.documentElement.dataset.theme = 'dark'
      var m = document.querySelector('meta[name="theme-color"]')
      if (m) m.setAttribute('content', '#14161a')
    } else {
      document.documentElement.dataset.theme = 'light'
    }
  } catch (e) {}
})()
