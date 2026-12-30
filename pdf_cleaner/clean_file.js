// Makes the cleaned copy of a PDF. The scanned pages are cleaned by pages.js and come back as pictures, the pages that
// were made on a computer stay exactly as they are.
const { fork } = require('child_process');
const fs = require('fs');
const path = require('path');
const { PDFDocument, PDFName } = require('pdf-lib');

const PAGES_AT_ONCE = 8;
const PAGES_PER_PROCESS = 12; // then a new one starts, with an empty memory
const PATIENCE = 15 * 60 * 1000; // ms, for a few pages. Huge photos take long

// Runs pages.js, and starts it again when it crashed, got stuck or did enough
class Helper {
  ask(job) {
    if (!this.process?.connected) {
      this.process = fork(path.join(__dirname, 'pages.js'), { serialization: 'advanced', execArgv: ['--expose-gc'] });
      this.pages = 0;
    }
    const helper = this.process;
    return new Promise((resolve, reject) => {
      const fail = (reason) => { this.stop(); reject(new Error(reason)); };
      const timer = setTimeout(fail, PATIENCE, 'took too long');
      const done = () => { clearTimeout(timer); helper.removeAllListeners(); };
      helper.once('exit', (code, signal) => { done(); fail(`crashed (${signal || code})`); });
      helper.once('message', (answer) => {
        done();
        if (answer.error) return fail(answer.error);
        this.pages += answer.results.length;
        if (this.pages >= PAGES_PER_PROCESS) this.stop();
        resolve(answer);
      });
      helper.send({ ...job, count: PAGES_AT_ONCE });
    });
  }

  stop() {
    this.process?.removeAllListeners();
    this.process?.kill('SIGKILL');
    this.process = null;
  }
}

// Returns { pages, scans, pdf }, without a pdf when there's nothing to clean
async function cleanFile(file, helper) {
  const results = [];
  let pages = 1;
  while (results.length < pages) {
    const answer = await helper.ask({ path: file, from: results.length + 1 });
    pages = answer.pages;
    results.push(...answer.results);
  }
  const scans = results.filter((scan) => scan).length;
  if (!scans) return { pages, scans };

  const pdf = await PDFDocument.create();
  let typed = [];
  if (scans < pages) {
    const original = await PDFDocument.load(fs.readFileSync(file), { updateMetadata: false, ignoreEncryption: true });
    if (original.isEncrypted) throw new Error("locked, its typed pages can't be copied");
    if (original.getPageCount() !== pages) throw new Error('damaged');
    typed = await pdf.copyPages(original, results.flatMap((scan, i) => (scan ? [] : [i])));
  }
  results.forEach((scan) => (scan ? addScan(pdf, scan) : pdf.addPage(typed.shift())));
  return { pages, scans, pdf: Buffer.from(await pdf.save()) };
}

function addScan(pdf, { width, height, contents, dictionary }) {
  const page = pdf.addPage([width, height]);
  const name = page.node.newXObject('Scan', pdf.context.register(pdf.context.stream(contents, dictionary)));
  const drawing = pdf.context.stream(`q ${width} 0 0 ${height} 0 0 cm ${name} Do Q`);
  page.node.set(PDFName.of('Contents'), pdf.context.register(drawing));
}

module.exports = { Helper, cleanFile };
