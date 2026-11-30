(() => {
  const button = document.getElementById('install-app');
  const dialog = document.getElementById('install-help');
  const standalone = matchMedia('(display-mode: standalone)');
  const tv = /SmartTV|SMART-TV|Tizen|Web[0O]S|HbbTV|NetCast|GoogleTV|Android TV/i.test(navigator.userAgent);
  let promptEvent;
  let installed = false;
  function update() {
    button.hidden = installed || standalone.matches || navigator.standalone === true;
  }
  update();
  standalone.addListener(update);
  window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    promptEvent = event;
  });
  window.addEventListener('appinstalled', () => {
    installed = true;
    promptEvent = null;
    update();
  });
  button.onclick = async () => {
    if (promptEvent) {
      const event = promptEvent;
      promptEvent = null;
      try {
        await event.prompt();
        await event.userChoice;
        return;
      } catch { /* Manual installation is still available in some browsers. */ }
    }
    const appleMobile = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    dialog.querySelector('p').textContent = tv
      ? 'Open your TV browser menu and choose Install if available. You can also bookmark SETAL Cinema and watch here.'
      : appleMobile ? 'In Safari, tap Share, then Add to Home Screen. If offered, turn on Open as Web App and tap Add.'
      : 'Look for Install in your browser menu or address bar. In Safari on Mac, choose File → Add to Dock. If your browser has no install option, bookmark SETAL Cinema.';
    const direct = dialog.querySelector('a');
    direct.hidden = window.top === window.self;
    direct.href = location.href;
    if (dialog.showModal) dialog.showModal();
    else dialog.setAttribute('open','');
    dialog.querySelector('button').focus();
  };
  dialog.querySelector('button').onclick = () => {
    if (dialog.close) dialog.close();
    else dialog.removeAttribute('open');
    button.focus();
  };
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  if (!tv) return;
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || !['ArrowUp','ArrowDown','ArrowLeft','ArrowRight'].includes(event.key)) return;
    const active = document.activeElement;
    if (active.closest('input,textarea,select,video,[contenteditable=true]') || document.fullscreenElement) return;
    const scope = document.querySelector('dialog[open]') || document;
    const controls = [...scope.querySelectorAll('a[href],button:not(:disabled),input:not(:disabled),select:not(:disabled),[tabindex="0"]')]
      .filter(el => el.getClientRects().length && getComputedStyle(el).visibility === 'visible');
    const center = el => { const r = el.getBoundingClientRect(); return [r.x+r.width/2,r.y+r.height/2]; };
    const [x,y] = center(active);
    const horizontal = ['ArrowRight','ArrowLeft'].includes(event.key);
    const sign = ['ArrowRight','ArrowDown'].includes(event.key) ? 1 : -1;
    let best = controls.includes(active) ? null : controls[0];
    let distance = Infinity;
    if (!best) for (const el of controls) {
      const [cx,cy] = center(el);
      const forward = sign * (horizontal ? cx-x : cy-y);
      const side = Math.abs(horizontal ? cy-y : cx-x);
      const score = forward + 3*side;
      if (forward > 2 && score < distance) { best = el; distance = score; }
    }
    if (best) { event.preventDefault(); best.focus(); best.scrollIntoView({block:'nearest',inline:'nearest'}); }
  });
})();
