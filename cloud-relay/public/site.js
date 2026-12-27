(() => {
  const repository = 'https://github.com/dharantej1/JetPrint';
  const releases = repository + '/releases';
  for (const button of document.querySelectorAll('[data-whatsapp]')) {
    button.addEventListener('click', () => {
      const recipient = String.fromCharCode(57,49,57,56,52,56,50,56,50,56,51,49);
      window.open('https://wa.me/' + recipient, '_blank', 'noopener,noreferrer');
    });
  }

  const action = document.querySelector('[data-download]');
  if (!action) return;
  const status = document.querySelector('#release-status');
  const heading = document.querySelector('#recommend-title');
  const choose = (label, url) => {
    action.querySelector('span').textContent = label;
    action.href = url;
  };

  async function detectDesktop() {
    let hints;
    try {
      hints = await navigator.userAgentData?.getHighEntropyValues(['architecture', 'bitness']);
    } catch { /* Some browsers withhold client hints. */ }
    const ua = navigator.userAgent;
    if (hints?.mobile || /CrOS/i.test(ua)) return {};
    if (/Android|iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return {};
    const platform = hints?.platform || ua;
    const os = /mac/i.test(platform) ? 'macOS' : /windows/i.test(platform) ? 'Windows' : /linux/i.test(platform) ? 'Linux' : '';
    const arm = /arm64|aarch64/i;
    let arch = '';
    if (hints?.architecture && hints.bitness === '64') {
      arch = /arm/i.test(hints.architecture) ? 'ARM64' : /x86/i.test(hints.architecture) ? 'x64' : '';
    } else if (os === 'macOS') {
      // Intel-compatible user agents are common on Apple Silicon.
      try {
        const gl = document.createElement('canvas').getContext('webgl');
        const ext = gl?.getExtension('WEBGL_debug_renderer_info');
        const renderer = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : '';
        if (/Apple M\d|Apple GPU/i.test(renderer)) arch = 'ARM64';
        else if (/Intel|AMD|Radeon|NVIDIA/i.test(renderer)) arch = 'x64';
      } catch { /* Leave the architecture open for manual selection. */ }
    } else if (arm.test(ua)) arch = 'ARM64';
    else if (/x86_64|x64|Win64|amd64/i.test(ua)) arch = 'x64';
    return { os, arch };
  }

  function installer(asset) {
    const name = asset.name || '';
    if (typeof asset.browser_download_url !== 'string' || !asset.browser_download_url.startsWith(releases + '/download/')) return;
    const format = name.match(/\.(dmg|exe|msi|appimage|deb)$/i)?.[1].toLowerCase();
    if (!format) return;
    const os = format === 'dmg' ? 'macOS' : ['exe','msi'].includes(format) ? 'Windows' : 'Linux';
    const arch = /aarch64|arm64/i.test(name) ? 'ARM64' : /x86_64|amd64|x64/i.test(name) ? 'x64' : '';
    return { os, arch, format, name, url: asset.browser_download_url };
  }

  function cpuName(os, arch) {
    if (os === 'macOS') return arch === 'ARM64' ? 'Apple Silicon' : 'Intel';
    return arch;
  }

  function showPlatformList() {
    const list = document.getElementById('all-downloads');
    if (list) {
      if (!location.hash) {
        list.focus({ preventScroll: true });
        list.scrollIntoView({ block: 'start' });
      }
    } else {
      choose('Choose an installer', '/downloads#all-downloads');
    }
  }

  const releaseCacheKey = 'jetprint.github.latest-release';

  function releaseMetadata(data) {
    if (!data || typeof data.tag_name !== 'string' || !data.tag_name.trim() || !Array.isArray(data.assets)) {
      throw new Error('Invalid release metadata');
    }
    return {
      tag_name: data.tag_name,
      body: typeof data.body === 'string' ? data.body.slice(0, 1000) : '',
      assets: data.assets.filter(asset => asset && typeof asset.name === 'string' && installer(asset))
        .map(({ name, browser_download_url }) => ({ name, browser_download_url })),
    };
  }

  async function showRelease() {
    const { os, arch } = await detectDesktop();
    if (os && heading) heading.textContent = arch ? os + ' · ' + cpuName(os, arch) : 'Choose a build for ' + os;
    try {
      let release;
      let label = 'Latest release';
      try {
        const res = await fetch('https://api.github.com/repos/dharantej1/JetPrint/releases/latest', { signal: AbortSignal.timeout(8000) });
        if (!res.ok) throw new Error('Release unavailable');
        release = releaseMetadata(await res.json());
      } catch {
        try {
          release = releaseMetadata(JSON.parse(localStorage.getItem(releaseCacheKey)));
          label = 'Last fetched release';
        } catch {
          const res = await fetch('/api/release-assets');
          if (!res.ok) throw new Error('Published installers unavailable');
          release = releaseMetadata(await res.json());
        }
      }
      if (label === 'Latest release') {
        try {
          localStorage.setItem(releaseCacheKey, JSON.stringify(release));
        } catch { /* The current release remains usable without storage. */ }
      }
      const assets = release.assets.map(installer).filter(Boolean);
      for (const row of document.querySelectorAll('[data-os]')) {
        const builds = assets.filter(asset => row.dataset.os === 'Raspberry Pi'
          ? asset.os === 'Linux' && asset.arch === 'ARM64'
          : asset.os === row.dataset.os);
        if (!builds.length) {
          row.textContent = 'No installer published for this platform in this release.';
          continue;
        }
        row.replaceChildren(...builds.map(asset => {
          const link = document.createElement('a');
          link.href = asset.url;
          link.textContent = asset.arch ? cpuName(asset.os, asset.arch) + ' · ' + asset.format.toUpperCase() + ' ↓' : asset.name;
          link.title = asset.name;
          return link;
        }));
      }
      if (status) status.textContent = label + ' ' + release.tag_name + ' · Choose the package that matches your kiosk computer.';
      const notes = document.querySelector('#release-notes');
      if (notes) {
        const summary = (release.body || '').replace(/[#*`]/g, '').trim().split(/\n/).filter(Boolean).slice(0, 2).join(' ').slice(0, 280);
        notes.prepend(document.createTextNode(label + ' ' + release.tag_name + (summary ? ' — ' + summary : '') + ' '));
      }
      const matches = arch ? assets.filter(asset => asset.os === os && asset.arch === arch) : [];
      const recommended = matches.find(asset => ['appimage','exe','dmg'].includes(asset.format)) || matches[0];
      if (recommended) {
        choose('Download for ' + os, recommended.url);
        if (heading) heading.closest('.recommend').hidden = false;
        if (status) status.textContent = label + ' ' + release.tag_name + ' · ' + recommended.name;
      } else {
        showPlatformList();
      }
    } catch {
      for (const row of document.querySelectorAll('[data-os]')) row.textContent = 'Installer list temporarily unavailable.';
      document.querySelector('#release-notes')?.prepend('Installer details are unavailable. ');
      showPlatformList();
    }
  }
  void showRelease();
})();
