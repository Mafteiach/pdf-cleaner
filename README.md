# PDF cleaner

Cleans scanned PDFs so they're easier to read: white paper, dark letters, straight lines, without the black edges and
the dirt of the scanner. Pages that were made on a computer, photos and pages that were designed in color stay as they are.

Made for [Mafteiach](https://www.mafteiach.app). It takes every `pdf/NAME.pdf` in a Cloudflare R2 bucket and saves the
cleaned copy next to it. The originals are never changed.

One file on your own computer, with Node 20 or newer:

```
cd pdf_cleaner
npm ci
node run.js scan.pdf cleaned.pdf
```

- `public/page_cleaner/3.js` cleans a picture of a page. It also runs in a browser, as a worker.
- `pdf_cleaner/` finds the scanned pages of a PDF, and puts the cleaned ones back.
- `.github/workflows/clean.yml` does a whole bucket. It needs the secrets `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`,
  `R2_SECRET_ACCESS_KEY` and `R2_BUCKET`.
