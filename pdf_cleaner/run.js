// Cleans the scans among our PDFs on Cloudflare: takes every pdf/ID.pdf, and saves clean/3/ID.pdf next to it.
//
//   npm ci && node run.js            all of them. Can be stopped at any moment and run again, it goes on from there
//   LIMIT=20 node run.js             only 20
//   RETRY=1 node run.js              also the ones that failed before
//   PART=3/10 node run.js            only the third tenth of them, so ten computers can share the work
//   HOURS=5 node run.js              stops by itself after 5 hours
//   QUIET=1 node run.js              doesn't print which files failed, for a log that everybody can read
//   node run.js in.pdf out.pdf       one file on this computer, to try
//
// A PDF without scans gets an empty clean/3/ID.none, and one that can't be cleaned clean/3/ID.failed, so they aren't
// tried every night. The 3 is the number of the cleaner, see settings.js.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { AwsClient } = require('aws4fetch');
const { Helper, cleanFile } = require('./clean_file');
const { CLEANER } = require('./settings');

const KEYS = ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET'];
const FOLDER = `clean/${CLEANER}/`;
// Heroku says it has 8 processors, but they're not ours, and there isn't memory for more than one
const WORKERS = Number(process.env.WORKERS) || (process.env.DYNO ? 1 : Math.max(1, os.cpus().length - 2));

// Every file always belongs to the same part, whatever is done already
function isInPart(id) {
  if (!process.env.PART) return true;
  const [part, parts] = process.env.PART.split('/').map(Number);
  if (!(part >= 1 && part <= parts)) throw new Error('PART should look like 3/10');
  return crypto.createHash('md5').update(id).digest().readUInt32BE() % parts === part - 1;
}

// On Heroku and GitHub the keys are in the settings, on a Mac in this file
function readKeys() {
  const file = path.join(os.homedir(), '.mafteiach-r2');
  if (KEYS.some((key) => !process.env[key]) && fs.existsSync(file)) {
    fs.readFileSync(file, 'utf8').split(/\s+/).forEach((line) => {
      const [, key, value] = line.match(/^(\w+)=["']?(.*?)["']?$/) || [];
      if (KEYS.includes(key)) process.env[key] = value;
    });
  }
  const missing = KEYS.filter((key) => !process.env[key]);
  if (missing.length) throw new Error(`Not set: ${missing.join(', ')}`);
}

class Storage {
  constructor() {
    this.address = process.env.R2_ADDRESS || `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
    this.client = new AwsClient({ // tries again by itself when Cloudflare is busy
      accessKeyId: process.env.R2_ACCESS_KEY_ID, secretAccessKey: process.env.R2_SECRET_ACCESS_KEY, service: 's3', region: 'auto', retries: 6
    });
  }

  // { body, headers }
  async send(name, options = {}) {
    const url = `${this.address}/${process.env.R2_BUCKET}/${name}`;
    for (let time = 1; ; time++) {
      try {
        const response = await this.client.fetch(url, options);
        const body = Buffer.from(await response.arrayBuffer());
        if (response.ok) return { body, headers: response.headers };
        throw Object.assign(new Error(`storage ${response.status} ${body.toString().match(/<Code>(\w+)/)?.[1] || ''}`), { final: true });
      } catch (error) { // no connection
        if (error.final || time === 5) throw Object.assign(error, { storage: true });
        await new Promise((resolve) => setTimeout(resolve, 3000 * 3 ** (time - 1)));
      }
    }
  }

  async list(prefix) {
    const names = [];
    for (let more = ''; more !== undefined;) {
      const page = (await this.send(`?list-type=2&prefix=${encodeURIComponent(prefix)}${more && `&continuation-token=${encodeURIComponent(more)}`}`)).body.toString();
      names.push(...[...page.matchAll(/<Key>([^<]+)<\/Key>/g)].map(([, name]) => name.slice(prefix.length)));
      more = page.match(/<NextContinuationToken>([^<]+)</)?.[1];
    }
    return names;
  }

  save(name, body, headers = { 'content-type': 'text/plain' }) {
    return this.send(name, { method: 'PUT', body, headers: { 'cache-control': 'public, max-age=86400', ...headers } });
  }
}

async function run() {
  if (parseInt(process.versions.node, 10) < 20) throw new Error(`This needs Node 20 or newer, here it's ${process.versions.node}`);
  readKeys();
  const storage = new Storage();
  const [all, before] = await Promise.all([storage.list('pdf/'), storage.list(FOLDER)]);
  const done = new Set(before.filter((name) => !process.env.RETRY || !name.endsWith('.failed')).map((name) => name.replace(/\.\w+$/, '')));
  const ids = all.map((name) => name.replace(/\.pdf$/, '')).filter(isInPart);
  const left = ids.filter((id) => !done.has(id)).slice(0, Number(process.env.LIMIT) || undefined);
  console.log(`${ids.length} PDFs, ${ids.filter((id) => done.has(id)).length} already done. Doing ${left.length}, ${WORKERS} at once`);

  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-cleaner-'));
  process.on('exit', () => fs.rmSync(folder, { recursive: true, force: true }));
  ['SIGINT', 'SIGTERM', 'SIGHUP'].forEach((signal) => process.on(signal, () => process.exit(1)));
  const count = { cleaned: 0, none: 0, pages: 0, before: 0, after: 0 }, failed = [];
  const start = Date.now(), total = left.length;
  const end = start + (Number(process.env.HOURS) || Infinity) * 3600000;
  let finished = 0;

  const work = async () => {
    const helper = new Helper();
    for (let id; Date.now() < end && (id = left.shift());) {
      const file = path.join(folder, `${id}.pdf`);
      const { body: original, headers } = await storage.send(`pdf/${id}.pdf`);
      const name = headers.get('content-disposition'); // what it's called when it's downloaded, the same for the clean copy
      fs.writeFileSync(file, original);
      try {
        const { scans, pdf } = await cleanFile(file, helper);
        if (pdf) await storage.save(`${FOLDER}${id}.pdf`, pdf, { 'content-type': 'application/pdf', ...(name && { 'content-disposition': name }) });
        else await storage.save(`${FOLDER}${id}.none`, '');
        if (process.env.RETRY) await storage.send(`${FOLDER}${id}.failed`, { method: 'DELETE' });
        count[pdf ? 'cleaned' : 'none']++;
        count.pages += scans;
        if (pdf) { count.before += original.length; count.after += pdf.length; }
      } catch (error) {
        if (error.storage) throw error; // it's not about this file, so stop
        failed.push(process.env.QUIET ? error.message : `${id}  ${error.message}`);
        await storage.save(`${FOLDER}${id}.failed`, error.message);
      }
      fs.rmSync(file);
      if (++finished % 50 === 0 && finished < total) {
        const hours = (Date.now() - start) / finished * (total - finished) / 3600000;
        console.log(`${finished} of ${total}, about ${hours < 1 ? `${Math.ceil(hours * 60)} minutes` : `${hours.toFixed(1)} hours`} left`);
      }
    }
    helper.stop();
  };
  await Promise.all(Array.from({ length: WORKERS }, work));

  const size = (bytes) => `${(bytes / 1e6).toFixed(bytes < 1e8 ? 1 : 0)} MB`;
  console.log(`Cleaned ${count.cleaned} PDFs, ${count.pages} scanned pages, ${size(count.before)} before and ${size(count.after)} now`);
  console.log(`${count.none} without scans`);
  if (failed.length) console.log(`${failed.length} failed:\n  ${failed.join('\n  ')}`);
  if (left.length) console.log(`Time is up, ${left.length} left. Run it again to go on`);
}

async function tryOne(from, to) {
  const helper = new Helper();
  const { pages, scans, pdf } = await cleanFile(from, helper);
  helper.stop();
  if (pdf) fs.writeFileSync(to, pdf);
  console.log(`${pages} pages, ${scans} scans${pdf ? `, ${fs.statSync(from).size} bytes before and ${pdf.length} now` : ', nothing to clean'}`);
}

const [from, to] = process.argv.slice(2);
(to ? tryOne(from, to) : run()).then(() => process.exit(), (error) => {
  console.error(error.message);
  process.exit(1);
});
