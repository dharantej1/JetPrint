import { Router } from 'express';

import { documentPage, withMachine } from './site-layout.js';
import { about, downloads, faq, guide, home, support } from './product-pages.js';

export function servicePages(): Router {
  const router = Router();
  const pages = [
    { path: '/', title: 'Self-service printing', body: home },
    { path: '/about', title: 'About JetPrint', body: about },
    { path: '/support', title: 'Project support', body: support },
    { path: '/downloads', title: 'Downloads', body: downloads },
    { path: '/how-it-works', title: 'How it works', body: guide },
    { path: '/faq', title: 'Frequently asked questions', body: faq },
    { path: '/pricing', title: 'Services & pricing', body: `
      <p>The kiosk and relay core are free, open-source software licensed under GNU AGPL v3.</p><p>Each shop owner sets the per-page rates for their kiosk. Scan the QR code on your kiosk to see its current rates before choosing your files.</p>
      <h2>Printed sides and physical sheets</h2><p>The kiosk charges for each printed side at its B&amp;W or colour rate. Copies multiply the number of billable sides. On a double-sided job, two printed sides can share one physical sheet.</p>
      <p>For example, a three-photo collage at two photos per side needs two printed sides. It uses two sheets if printed single-sided or one sheet if printed double-sided. Leaving the spare grid space blank or repeating a photo costs the same because the order still uses two printed sides.</p>
      <p>Check the physical sheet count, billable sides and final total in the <a href="/upload">print workspace</a> before paying.</p>` },
    { path: '/delivery', title: 'Shipping & collection', body: `
      <p>Collect physical prints at the kiosk you selected. JetPrint offers on-site collection only, with no courier delivery or shipping charge.</p>
      <h2>When your prints are available</h2><p>Once payment is confirmed, the relay sends the job to the kiosk. In self-service mode, enter your six-digit print code at that kiosk. Printing time depends on the queue and printer availability.</p>
      <h2>Sent to printer</h2><p>The operating system accepted the job. An enabled queue can hold it while the printer is offline. Wait for the printer to finish or ask the operator to check the queue.</p>
      <h2>Job on hold</h2><p>The kiosk could not submit the job with the selected settings. The operator can restore a compatible queue and retry. If double-sided printing is unavailable and a compatible single-sided option exists, the kiosk can show the revised sheet count and ask for your approval.</p>
      <h2>If collection is delayed</h2><p>If the kiosk was disconnected from the relay, it can receive a pending job after reconnecting while the job is available. <a href="/contact">Contact the operator</a> before making another payment.</p>` },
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
      <p>After printing, your browser keeps the print code and job reference for later verification. Select Dismiss on the completed job or clear this site’s data to remove them.</p><p>For retention or deletion questions, <a href="/contact">contact the kiosk operator</a>.</p>
      <h2>Advertising and your choices</h2>
      <p>When a page shows Google ads, Google and its advertising partners may receive your IP address and read or set browser cookies to deliver and measure ads. They may use advertising cookies to personalize ads based on earlier visits to JetPrint and other websites.</p>
      <p>You can turn off personalized Google ads in <a href="https://myadcenter.google.com/">My Ad Center</a> and manage preferences for other participating companies through <a href="https://optout.aboutads.info/">YourAdChoices</a>. Learn more about <a href="https://policies.google.com/technologies/partner-sites">how Google uses data from partner sites</a>.</p>` },
    { path: '/refunds', title: 'Cancellations & refunds', body: `
      <h2>Before payment</h2><p>You can change the settings, remove documents or leave checkout before completing payment.</p>
      <h2>After payment</h2><p>To request cancellation, speak to the kiosk operator promptly and tell them whether printing has started. Closing the browser does not cancel a paid job. Unstarted paid jobs are automatically refunded when the print session ends or the operator cancels the job. Check your job status for the refund amount and reference. A mid-print failure requires operator review.</p>
      <h2>Duplicate payments or failed prints</h2><p>Give the operator your machine ID, payment reference and a description of what happened. Ask for the applicable reprint or refund options, how the decision will be communicated and the expected credit time. <a href="/contact">Get help with an order</a>.</p>` },
  ];
  for (const page of pages) {
    const content = page.path === '/' ? page.body : `<div class="wrap inner-page"><div class="page-heading"><p class="eyebrow">JETPRINT / CLOUD RELAY</p><h1>${page.title}</h1></div><article class="service-article">${page.body}</article></div>`;
    const html = documentPage(page.title, content);
    router.get(page.path === '/how-it-works' ? [page.path, '/guide'] : page.path, (req, res) => {
      res.type('html').send(withMachine(html, req.query.machine_id));
    });
  }
  return router;
}
