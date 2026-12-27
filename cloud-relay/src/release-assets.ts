const releases = 'https://github.com/dharantej1/JetPrint/releases';
type Release = { tag_name: string; assets: { name: string; browser_download_url: string }[] };

async function publishedAssets(): Promise<Release> {
  const latest = await fetch(releases + '/latest', { redirect: 'manual', signal: AbortSignal.timeout(5000) });
  const location = latest.headers.get('location') || '';
  const prefix = releases + '/tag/';
  if (!location.startsWith(prefix)) throw new Error('Release tag unavailable');
  const tag = location.slice(prefix.length);
  const response = await fetch(releases + '/expanded_assets/' + encodeURIComponent(decodeURIComponent(tag)), {
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error('Asset list unavailable');
  const html = await response.text();
  const assets: Release['assets'] = [];
  for (const match of html.matchAll(/href="(\/dharantej1\/JetPrint\/releases\/download\/[^"]+)"/g)) {
    const url = new URL(match[1], releases);
    if (!url.href.startsWith(releases + '/download/' + tag + '/')) continue;
    assets.push({ name: decodeURIComponent(url.pathname.slice(url.pathname.lastIndexOf('/') + 1)), browser_download_url: url.href });
  }
  if (!assets.length) throw new Error('Empty release');
  return { tag_name: decodeURIComponent(tag), assets };
}

// Share lookups across visitors when GitHub's API is rate-limited.
let lookup: Promise<Release> | undefined;
let refreshAt = 0;
export function getPublishedAssets() {
  if (!lookup || Date.now() >= refreshAt) {
    refreshAt = Date.now() + 300_000;
    lookup = publishedAssets().catch(error => {
      refreshAt = Date.now() + 15_000;
      throw error;
    });
  }
  return lookup;
}
