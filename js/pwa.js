/**
 * Progressive Web App registration & install button controller.
 * - Registers ./sw.js with scope ./
 * - Chromium: captures beforeinstallprompt and reveals #install-btn
 * - iOS/iPadOS Safari fallback: reveals #install-btn to open an instructional <dialog>
 * - Always hides #install-btn when running in standalone/fullscreen mode
 */

function isStandaloneMode() {
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    window.matchMedia('(display-mode: fullscreen)').matches ||
    window.navigator.standalone === true
  );
}

function isIosSafari() {
  const ua = window.navigator.userAgent || '';
  const platform = window.navigator.platform || '';
  const isIosDevice =
    /iPad|iPhone|iPod/.test(ua) ||
    (platform === 'MacIntel' && window.navigator.maxTouchPoints > 1);
  if (!isIosDevice) return false;
  const isOtherBrowser = /CriOS|FxiOS|EdgiOS|OPiOS|DuckDuckGo/.test(ua);
  const isSafari = /Safari/.test(ua);
  return isSafari && !isOtherBrowser;
}

function attachClosedByFallback(dialog) {
  if (!dialog || 'closedBy' in HTMLDialogElement.prototype) return;
  const isOutside = (e) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  let pressedOutside = false;
  dialog.addEventListener('pointerdown', (e) => {
    pressedOutside = isOutside(e);
  });
  dialog.addEventListener('pointerup', (e) => {
    if (pressedOutside && isOutside(e)) dialog.close();
  });
}

export function initPwa({ installBtn, iosDialog } = {}) {
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {
        // Service worker registration may fail on insecure origins or restricted contexts.
      });
    });
  }

  if (!installBtn) return;

  attachClosedByFallback(iosDialog);

  let deferredPrompt = null;
  const iosFallbackEligible = isIosSafari();

  const updateVisibility = () => {
    if (isStandaloneMode()) {
      installBtn.hidden = true;
      return;
    }
    installBtn.hidden = !(deferredPrompt || iosFallbackEligible);
  };

  // Start hidden until a prompt event arrives or iOS Safari is detected.
  updateVisibility();

  const standaloneMq = window.matchMedia('(display-mode: standalone)');
  if (typeof standaloneMq.addEventListener === 'function') {
    standaloneMq.addEventListener('change', updateVisibility);
  }

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredPrompt = event;
    updateVisibility();
  });

  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    installBtn.hidden = true;
  });

  installBtn.addEventListener('click', async () => {
    if (deferredPrompt) {
      deferredPrompt.prompt();
      try {
        const { outcome } = await deferredPrompt.userChoice;
        if (outcome === 'accepted') {
          installBtn.hidden = true;
        }
      } finally {
        deferredPrompt = null;
        updateVisibility();
      }
      return;
    }

    if (iosFallbackEligible && iosDialog && !iosDialog.open) {
      iosDialog.showModal();
    }
  });
}
