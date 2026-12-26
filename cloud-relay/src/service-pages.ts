import { Router } from 'express';

export function servicePages(): Router {
  const router = Router();
  const pages = [
    { path: '/about', title: 'About JetPrint', body: `
      <p>JetPrint connects your phone to a nearby self-service printer. You can print a PDF or image without installing an app.</p>
      <h2>From file to print</h2><ol><li>Scan the QR code at the kiosk or enter its machine ID.</li><li>Choose your files, review the layout and check the total.</li><li>Pay online and follow the collection instructions at your kiosk.</li></ol>` },
    { path: '/pricing', title: 'Services & pricing', body: `
      <p>Shop owners set the printing prices for each kiosk. Scan the QR code on your kiosk to see its current rates before choosing your files.</p>
      <h2>How the total is calculated</h2><p>We group the selected pages using your pages-per-sheet setting and round up to a whole printed side per copy. We multiply by the number of copies and the kiosk’s rate for that document. Double-sided printing places two printed sides on one sheet.</p>
      <p>Review the total for all documents before opening checkout.</p>` },
    { path: '/delivery', title: 'Shipping & collection', body: `
      <p>Collect physical prints at the kiosk you selected. JetPrint offers on-site collection only, with no courier delivery or shipping charge.</p>
      <h2>When your prints are available</h2><p>Once payment is confirmed, the relay sends the job to the kiosk. In self-service mode, enter your six-digit print code at that kiosk. Printing time depends on the queue and printer availability.</p>
      <h2>If collection is delayed</h2><p>An offline kiosk can receive a pending job when it reconnects while the job is available. If the job expires or the printer stops, <a href="/contact">contact the operator</a> before paying again.</p>` },
    { path: '/contact', title: 'Contact us', body: `
      <p>For help with a print job or payment, speak to the operator at the kiosk you selected. You can find the machine ID beside the kiosk’s QR code or in your print job details.</p>
      <h2>Help with a payment</h2><p>Have the machine ID, payment reference, amount and approximate payment time ready. Keep your print code, banking OTP and UPI PIN private.</p>
      <h2>Document enquiries</h2><p>For a privacy or deletion request, give the operator your job reference. You can identify the job without sending another copy of your document.</p>` },
    { path: '/terms', title: 'Terms & conditions', body: `
      <h2>Placing an order</h2><p>Submit only documents you have permission to print. Confirm the kiosk, files, copies, page range, orientation and colour settings before paying the displayed total in INR.</p>
      <h2>Payment and collection</h2><p>Live payments are processed by Razorpay. Keep your print code private and collect the output at the selected kiosk. See <a href="/pricing">pricing</a> and <a href="/delivery">collection details</a> before you pay.</p>
      <h2>Problems with an order</h2><p>For a duplicate charge, failed print or cancellation request, follow the <a href="/refunds">cancellation and refund instructions</a>.</p>` },
    { path: '/privacy', title: 'Privacy policy', body: `
      <h2>Files and print settings</h2><p>The relay processes your files, filenames, page counts, settings and machine ID to calculate the price, prepare the pages and deliver them to the selected kiosk.</p>
      <h2>Payments and status</h2><p>Razorpay handles live checkout. The relay uses payment and order references, the amount and confirmation status to associate a payment with a print job.</p>
      <h2>Storage and collection</h2><p>The relay temporarily stores files and periodically removes expired jobs. The kiosk downloads a copy for printing. Your browser stores active job details and print codes locally so you can return to the status screen.</p>
      <p>After printing, your browser keeps the print code and job reference for later verification. Select Dismiss on the completed job or clear this site’s data to remove them.</p><p>For retention or deletion questions, <a href="/contact">contact the kiosk operator</a>.</p>` },
    { path: '/refunds', title: 'Cancellations & refunds', body: `
      <h2>Before payment</h2><p>You can change the settings, remove documents or leave checkout before completing payment.</p>
      <h2>After payment</h2><p>To request cancellation, speak to the kiosk operator promptly and tell them whether printing has started. Closing the browser does not cancel a paid job. Unstarted paid jobs are automatically refunded when the print session ends or the operator cancels the job. Check your job status for the refund amount and reference. A mid-print failure requires operator review.</p>
      <h2>Duplicate payments or failed prints</h2><p>Give the operator your machine ID, payment reference and a description of what happened. Ask for the applicable reprint or refund options, how the decision will be communicated and the expected credit time. <a href="/contact">Get help with an order</a>.</p>` },
  ];
  for (const page of pages) {
    router.get(page.path, (req, res) => {
      const rawMachineId = req.query.machine_id;
      const machineId = typeof rawMachineId === 'string' ? rawMachineId.trim() : '';
      const suffix = machineId ? `?machine_id=${encodeURIComponent(machineId)}` : '';
      const nav = pages.map(({ path, title }) =>
        `<a href="${path}${suffix}"${path === page.path ? ' aria-current="page"' : ''}>${title}</a>`).join('');
      const body = suffix
        ? page.body.replace(/href="(\/(?:contact|pricing|delivery|refunds))"/g, `href="$1${suffix}"`)
        : page.body;
      res.type('html').send(`<!doctype html>
      <html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
      <title>${page.title} | JetPrint</title>
      <link rel="icon" type="image/png" href="/jetprint.png" />
      <link rel="apple-touch-icon" href="/jetprint.png" />
      <link rel="stylesheet" href="/styles.css"></head>
      <body><div class="app-shell"><header class="topbar"><a class="brand brand-link" href="/upload${suffix}"><img class="brand-logo" src="/jetprint.png" width="38" height="38" alt=""><div><span class="brand-title">JetPrint</span><p class="subtitle">Self-Service Cloud Print</p></div></a><a href="/upload${suffix}">Start a print job</a></header>
      <main class="service-layout"><article class="service-article"><h1>${page.title}</h1>${body}</article><nav class="service-nav" aria-label="Service information">${nav}</nav></main></div></body></html>`);
    });
  }
  return router;
}
