const shapes = {
  printer: '<path d="M6 9V3h12v6M6 17H3V9h18v8h-3M7 14h10v7H7z"/><path d="M17 11h1"/>',
  arrow: '<path d="M4 12h15m-6-6 6 6-6 6"/>',
  download: '<path d="M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5"/>',
  shop: '<path d="M3 9l2-5h14l2 5M3 9v2a3 3 0 0 0 4.5 2 3 3 0 0 0 4.5 0 3 3 0 0 0 4.5 0 3 3 0 0 0 4.5-2V9zM5 14v7h14v-7M9 21v-6h5v6"/>',
  phone: '<rect x="6" y="2" width="12" height="20" rx="2"/><path d="M10 5h4m-3 14h2"/>',
  code: '<path d="m8 7-5 5 5 5m8-10 5 5-5 5m-3-14-2 18"/>',
  shield: '<path d="m12 2 8 3v6c0 6-8 11-8 11S4 17 4 11V5z"/><path d="m8 11 3 3 5-6"/>',
  payment: '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20M6 15h4"/>',
};
export function icon(name: keyof typeof shapes) {
  return `<svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${shapes[name]}</svg>`;
}
export const repo = 'https://github.com/dharantej1/JetPrint';
export const developer = 'Pusthakala Dharan Tej';
export const contactLinks = `<a href="https://github.com/dharantej1">GitHub profile ↗</a><a href="https://www.linkedin.com/in/dharantej1">LinkedIn ↗</a><a href="mailto:pusthakala.dharan@gmail.com">pusthakala.dharan@gmail.com</a><button type="button" data-whatsapp>Message on WhatsApp ↗</button>`;
export const sponsors = '<a href="https://github.com/sponsors/dharantej1">GitHub Sponsors ↗</a><a href="https://buymeacoffee.com/pusthakalaw">Buy Me a Coffee ↗</a><a href="https://paypal.me/dharantej1">PayPal ↗</a>';
const services = [['/about','About JetPrint'],['/pricing','Services &amp; pricing'],['/delivery','Shipping &amp; collection'],['/contact','Contact us'],['/terms','Terms &amp; conditions'],['/privacy','Privacy policy'],['/refunds','Cancellations &amp; refunds']];
const brand = `<a class="wordmark" href="/" aria-label="JetPrint home"><span class="brand-mark">${icon('printer')}</span>JetPrint</a>`;
export const header = `<header class="site-head"><div class="wrap nav-row">${brand}<nav aria-label="Primary"><a href="/how-it-works">How It Works</a><a href="/downloads">Downloads</a><a href="/pricing">Pricing</a><a href="/support">Support</a></nav><a class="action dark nav-print" href="/upload">Print Now ${icon('arrow')}</a></div></header>`;
export const footer = `<footer class="site-foot"><div class="wrap"><div class="foot-grid"><div>${brand}<p>Self-service cloud printing.</p><p>Built by ${developer}</p></div><div><h2>Product</h2><a href="/how-it-works">How It Works</a><a href="/downloads">Downloads</a><a href="/faq">FAQ</a><a href="/support">Support</a><a href="${repo}">Source code ↗</a></div><div><h2>Service information</h2><nav class="service-nav" aria-label="Service information">${services.map(([url,label]) => `<a href="${url}">${label}</a>`).join('')}</nav></div><div><h2>Developer</h2>${contactLinks}<h2>Support the project</h2>${sponsors}</div></div><div class="foot-base">JetPrint Cloud Relay <span>GNU AGPL v3</span></div></div></footer>`;
export function withMachine(html: string, rawId: unknown) {
  if (typeof rawId !== 'string' || !rawId.trim()) return html;
  return html.replace(/href="(\/[a-z-]+)"/g, (_, path: string) => `href="${path}?machine_id=${encodeURIComponent(rawId.trim())}"`);
}
const autoAdsScript = '<script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=ca-pub-1200454086061160" crossorigin="anonymous"></script>';

export function documentPage(title: string, content: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} | JetPrint Cloud Relay</title><link rel="icon" type="image/png" href="/jetprint.png"><link rel="apple-touch-icon" href="/jetprint.png"><link rel="stylesheet" href="/styles.css"><script defer src="/site.js"></script>${autoAdsScript}</head><body>${header}<main>${content}</main>${footer}</body></html>`;
}
