/**
 * Settings drawer controller built on Modern Web Guidance's native <dialog>
 * scroll-snap drawer recipe with progressive-enhancement fallbacks and
 * accessible blur/submit form validation.
 */

export function initSettingsDrawer({
  drawer,
  openBtn,
  closeBtn,
  coordForm,
  latInput,
  lonInput,
  latError,
  lonError,
  coordStatus,
  searchForm,
  searchInput,
  searchResults,
  searchStatus,
  presetContainer,
  unitsFieldset,
  autoRefreshInput,
  onSaveCoords,
  onSearchCities,
  onSelectCity,
  onPresetAuto,
  onUnitsChange,
  onAutoRefreshChange,
}) {
  const scroller = drawer.querySelector('.Drawer-scroller');
  const sheet = drawer.querySelector('.Drawer-sheet');

  let isOpen = false;

  // Fallback for browsers without scroll-driven animation-timeline support.
  if (!CSS.supports('animation-timeline: scroll()')) {
    scroller.addEventListener('scroll', () => {
      const maxScroll = Math.max(1, sheet.offsetWidth);
      const ratio = Math.max(0, Math.min(1, 1 - scroller.scrollLeft / maxScroll));
      drawer.style.setProperty('--drawer-backdrop', String(ratio));
    }, { passive: true });
  }

  async function openDrawer() {
    if (drawer.open) return;
    drawer.showModal();

    if (!CSS.supports('scroll-initial-target', 'nearest')) {
      // Jump-scroll to the closed stop so scrollTo below animates in from off-screen.
      scroller.scrollTo({ left: sheet.offsetWidth || scroller.offsetWidth, behavior: 'instant' });
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    }

    scroller.scrollTo({ left: 0, behavior: 'auto' });
  }

  function closeDrawer() {
    if (!drawer.open) return;
    const closedOffset = Math.max(sheet.offsetWidth, scroller.scrollWidth - scroller.clientWidth);
    scroller.scrollTo({ left: closedOffset, behavior: 'auto' });
  }

  function onDrawerOpened() {
    isOpen = true;
    openBtn.setAttribute('aria-expanded', 'true');
  }

  function onDrawerClosed() {
    if (!drawer.open) return;
    isOpen = false;
    drawer.close();
    openBtn.setAttribute('aria-expanded', 'false');
  }

  const visibleThreshold = Math.max(0.001, 1 / Math.max(1, window.innerWidth));
  const observer = new IntersectionObserver(
    (entries) => {
      const entry = entries.at(-1);
      if (!entry) return;
      if (entry.intersectionRatio < visibleThreshold && isOpen) {
        onDrawerClosed();
      } else if (entry.intersectionRatio < visibleThreshold && drawer.open && !isOpen) {
        // Ignore the initial off-screen tick right after showModal() before sliding in.
      } else if (entry.intersectionRatio >= 0.99) {
        onDrawerOpened();
      }
    },
    { root: drawer, threshold: [visibleThreshold, 0.99, 1] }
  );
  observer.observe(sheet);

  openBtn.addEventListener('click', openDrawer);
  closeBtn.addEventListener('click', closeDrawer);

  // Light-dismiss when tapping outside the sheet.
  drawer.addEventListener('click', (event) => {
    if (!sheet.contains(event.target)) {
      closeDrawer();
    }
  });

  // Escape key animates drawer closed instead of snapping away.
  drawer.addEventListener('cancel', (event) => {
    if (event.cancelable) {
      event.preventDefault();
      closeDrawer();
    }
  });

  // Safety sync if browser forces close on repeated Esc presses.
  drawer.addEventListener('close', () => {
    isOpen = false;
    openBtn.setAttribute('aria-expanded', 'false');
  });

  // Coordinate validation helpers (validate on blur/submit, clear on input).
  function validateCoord(input, errorEl, min, max, label) {
    const raw = input.value.trim();
    if (!raw) {
      const msg = `${label} is required.`;
      input.setCustomValidity(msg);
      input.setAttribute('aria-invalid', 'true');
      errorEl.textContent = msg;
      return null;
    }
    const num = Number(raw);
    if (!Number.isFinite(num) || num < min || num > max) {
      const msg = `Enter a valid ${label.toLowerCase()} between ${min} and ${max}.`;
      input.setCustomValidity(msg);
      input.setAttribute('aria-invalid', 'true');
      errorEl.textContent = msg;
      return null;
    }
    input.setCustomValidity('');
    input.removeAttribute('aria-invalid');
    errorEl.textContent = '';
    return num;
  }

  function clearCoordError(input, errorEl) {
    input.setCustomValidity('');
    input.removeAttribute('aria-invalid');
    errorEl.textContent = '';
    coordStatus.textContent = '';
  }

  let latTouched = false;
  let lonTouched = false;

  latInput.addEventListener('input', () => {
    latTouched = true;
    clearCoordError(latInput, latError);
  });
  lonInput.addEventListener('input', () => {
    lonTouched = true;
    clearCoordError(lonInput, lonError);
  });

  latInput.addEventListener('blur', () => {
    if (latTouched) validateCoord(latInput, latError, -90, 90, 'Latitude');
  });
  lonInput.addEventListener('blur', () => {
    if (lonTouched) validateCoord(lonInput, lonError, -180, 180, 'Longitude');
  });

  coordForm.addEventListener('submit', (event) => {
    event.preventDefault();
    latTouched = true;
    lonTouched = true;
    const lat = validateCoord(latInput, latError, -90, 90, 'Latitude');
    const lon = validateCoord(lonInput, lonError, -180, 180, 'Longitude');

    if (lat === null) {
      latInput.focus();
      return;
    }
    if (lon === null) {
      lonInput.focus();
      return;
    }

    coordStatus.textContent = 'Pinned custom coordinates.';
    if (typeof onSaveCoords === 'function') {
      onSaveCoords(lat, lon);
    }
    closeDrawer();
  });

  // City search using Open-Meteo Geocoding API.
  let searchAbort = null;
  searchForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const query = searchInput.value.trim();
    if (query.length < 2) {
      searchStatus.textContent = 'Enter at least 2 characters to search.';
      searchResults.textContent = '';
      searchInput.focus();
      return;
    }

    if (searchAbort) searchAbort.abort();
    searchAbort = new AbortController();
    searchStatus.textContent = 'Searching…';
    searchResults.textContent = '';

    try {
      const results = await onSearchCities(query, searchAbort.signal);
      if (results.length === 0) {
        searchStatus.textContent = 'No matching places found.';
        return;
      }
      searchStatus.textContent = `${results.length} result${results.length === 1 ? '' : 's'}.`;
      const frag = document.createDocumentFragment();
      for (const item of results) {
        const li = document.createElement('li');
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'search-result-btn';

        const nameSpan = document.createElement('span');
        nameSpan.className = 'search-result-name';
        nameSpan.textContent = item.label;

        const coordSpan = document.createElement('span');
        coordSpan.className = 'search-result-coords';
        coordSpan.textContent = `${item.lat.toFixed(2)}, ${item.lon.toFixed(2)}`;

        btn.append(nameSpan, coordSpan);
        btn.addEventListener('click', () => {
          onSelectCity(item);
          searchResults.textContent = '';
          searchStatus.textContent = '';
          searchInput.value = '';
          closeDrawer();
        });
        li.appendChild(btn);
        frag.appendChild(li);
      }
      searchResults.appendChild(frag);
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      searchStatus.textContent = 'City search unavailable right now.';
    }
  });

  // Quick location presets.
  presetContainer.addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-preset]');
    if (!btn) return;
    if (btn.dataset.preset === 'auto') {
      if (typeof onPresetAuto === 'function') onPresetAuto();
      closeDrawer();
      return;
    }
    const lat = Number(btn.dataset.lat);
    const lon = Number(btn.dataset.lon);
    const label = btn.dataset.label || '';
    if (Number.isFinite(lat) && Number.isFinite(lon)) {
      onSelectCity({ lat, lon, label });
      closeDrawer();
    }
  });

  // Units radio buttons.
  unitsFieldset.addEventListener('change', (event) => {
    if (event.target.name === 'units') {
      onUnitsChange(event.target.value === 'metric' ? 'metric' : 'imperial');
    }
  });

  // Auto-refresh toggle.
  autoRefreshInput.addEventListener('change', () => {
    onAutoRefreshChange(autoRefreshInput.checked);
  });

  return {
    open: openDrawer,
    close: closeDrawer,
    syncState({ lat, lon, units, autoRefresh }) {
      if (Number.isFinite(lat)) latInput.value = lat.toFixed(4);
      if (Number.isFinite(lon)) lonInput.value = lon.toFixed(4);
      const radio = unitsFieldset.querySelector(`input[name="units"][value="${units}"]`);
      if (radio) radio.checked = true;
      autoRefreshInput.checked = Boolean(autoRefresh);
    },
  };
}
