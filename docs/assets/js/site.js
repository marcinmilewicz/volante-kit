// volante-kit site: theme toggle (system -> light -> dark), copy buttons, the terminal preview.
(function () {
  var root = document.documentElement;

  function read(key) { try { return localStorage.getItem(key); } catch (e) { return null; } }
  function write(key, value) {
    try { if (value) localStorage.setItem(key, value); else localStorage.removeItem(key); } catch (e) {}
  }

  // Theme: the button cycles system -> light -> dark; "system" removes data-theme.
  var toggle = document.querySelector('.theme-toggle');
  function apply(mode) {
    if (mode === 'light' || mode === 'dark') root.dataset.theme = mode; else delete root.dataset.theme;
    if (toggle) {
      toggle.dataset.mode = mode;
      toggle.setAttribute('aria-label', 'Theme: ' + mode);
    }
  }
  var saved = read('vk-theme');
  apply(saved === 'light' || saved === 'dark' ? saved : 'system');
  if (toggle) {
    toggle.addEventListener('click', function () {
      var next = { system: 'light', light: 'dark', dark: 'system' }[toggle.dataset.mode] || 'system';
      apply(next);
      write('vk-theme', next === 'system' ? null : next);
    });
  }

  // Copy buttons: the command in data-copy.
  document.querySelectorAll('[data-copy]').forEach(function (button) {
    button.addEventListener('click', function () {
      var text = button.getAttribute('data-copy');
      var done = function () {
        button.classList.add('copied');
        setTimeout(function () { button.classList.remove('copied'); }, 1600);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done, function () {});
      }
    });
  });

  // The command tabs: one terminal, a pane per command; lines appear one by one once it scrolls into view.
  var term = document.querySelector('.term[data-play]');
  if (term) {
    term.querySelectorAll('.term-out').forEach(function (pane) {
      pane.querySelectorAll('.l').forEach(function (line, i) { line.style.setProperty('--i', i); });
    });
    var replay = function () { term.classList.remove('play'); void term.offsetWidth; term.classList.add('play'); };
    var show = function () { term.classList.add('in'); replay(); };
    if ('IntersectionObserver' in window) {
      var io = new IntersectionObserver(function (entries) {
        if (entries.some(function (e) { return e.isIntersecting; })) { show(); io.disconnect(); }
      }, { threshold: 0.25 });
      io.observe(term);
    } else {
      show();
    }
    var stateText = term.querySelector('.term-state-text');
    document.querySelectorAll('.tabs [data-tab]').forEach(function (tab) {
      tab.addEventListener('click', function () {
        document.querySelectorAll('.tabs [data-tab]').forEach(function (t) {
          var on = t === tab;
          t.classList.toggle('on', on);
          t.setAttribute('aria-selected', on ? 'true' : 'false');
        });
        term.querySelectorAll('.term-out').forEach(function (pane) {
          var on = pane.getAttribute('data-pane') === tab.getAttribute('data-tab');
          pane.hidden = !on;
          if (on && stateText) stateText.textContent = pane.getAttribute('data-state');
        });
        replay();
      });
    });
  }

  // The live dashboard demo: loaded when it comes near, scaled to fit, the view buttons move it around.
  var dash = document.querySelector('.dash[data-demo]');
  if (dash) {
    var frame = dash.querySelector('iframe');
    var view = dash.querySelector('.dash-view');
    var base = dash.getAttribute('data-demo');
    var fit = function () { view.style.setProperty('--s', String(view.clientWidth / 1440)); };
    fit();
    if ('ResizeObserver' in window) new ResizeObserver(fit).observe(view); else window.addEventListener('resize', fit);
    var load = function () { if (!frame.src) frame.src = base + '#/'; dash.classList.add('in'); };
    if ('IntersectionObserver' in window) {
      var near = new IntersectionObserver(function (entries) {
        if (entries.some(function (e) { return e.isIntersecting; })) { load(); near.disconnect(); }
      }, { rootMargin: '300px 0px' });
      near.observe(dash);
    } else {
      load();
    }
    var go = function (hash) {
      if (!frame.src) { frame.src = base + hash; return; }
      try { frame.contentWindow.location.hash = hash; } catch (e) { frame.src = base + hash; }
    };
    document.querySelectorAll('.views [data-view]').forEach(function (button) {
      button.addEventListener('click', function () {
        document.querySelectorAll('.views [data-view]').forEach(function (b) {
          var on = b === button;
          b.classList.toggle('on', on);
          b.setAttribute('aria-selected', on ? 'true' : 'false');
        });
        dash.classList.add('used');
        go(button.getAttribute('data-view'));
      });
    });
    view.addEventListener('pointerdown', function () { dash.classList.add('used'); });
  }

  // The nav segments follow the section in view (landing page only).
  var spies = document.querySelectorAll('.nav-seg [data-spy]');
  var targets = [];
  spies.forEach(function (a) { var el = document.getElementById(a.getAttribute('data-spy')); if (el) targets.push([el, a]); });
  if (targets.length && 'IntersectionObserver' in window) {
    var mark = function (link) { spies.forEach(function (a) { a.classList.toggle('on', a === link); }); };
    var spy = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        if (e.isIntersecting) { var hit = targets.filter(function (t) { return t[0] === e.target; })[0]; if (hit) mark(hit[1]); }
      });
    }, { rootMargin: '-45% 0px -50% 0px' });
    targets.forEach(function (t) { spy.observe(t[0]); });
    window.addEventListener('scroll', function () { if (window.scrollY < 200) mark(null); }, { passive: true });
  }
})();
