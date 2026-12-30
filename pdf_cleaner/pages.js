// Draws the scanned pages of a PDF, cleans them, and gives them back as pictures. It runs as a process of its own, as
// drawing leaves things in the memory that are only cleared when it ends. See Helper in clean_file.js.
// The cleaning itself is the same file that the viewer uses, public/page_cleaner.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const zlib = require('zlib');
const { createCanvas } = require('@napi-rs/canvas');
const { fax } = require('./fax');
const { CLEANER } = require('./settings');

const MIN_WIDTH = 1200; // px, to tell letters from dirt
const MAX_PIXELS = 8000000;
const JPEG_QUALITY = 82;
const PICTURES = [ // how pdf.js calls drawing one
  'paintImageXObject', 'paintInlineImageXObject', 'paintImageMaskXObject', 'paintSolidColorImageMask'
];

const PDFJS = path.dirname(require.resolve('pdfjs-dist/package.json'));
let pdfjs = null;
const loadPdfjs = () => (pdfjs ||= import('pdfjs-dist/legacy/build/pdf.mjs'));

// The cleaner is made to run in a browser's worker, so it gets what it needs from one
const askCleaner = (() => {
  const self = { postMessage: (answer) => { self.answer = answer; } };
  vm.runInThisContext(`(self) => {${fs.readFileSync(path.join(__dirname, `../public/page_cleaner/${CLEANER}.js`), 'utf8')}\n}`)(self);
  return (job, image, turned) => {
    self.onmessage({ data: { job, image, turned } });
    if (self.answer.error) throw new Error(self.answer.error);
    return self.answer.result;
  };
})();

// { pages: how many the file has, results: [a picture, or null for a page that stays as it is] }
async function cleanPages({ path: file, from, count }) {
  const { getDocument } = await loadPdfjs();
  const task = getDocument({
    data: new Uint8Array(fs.readFileSync(file)),
    cMapUrl: `${PDFJS}/cmaps/`, cMapPacked: true, standardFontDataUrl: `${PDFJS}/standard_fonts/`,
    isEvalSupported: false, verbosity: 0
  });
  try {
    const source = await task.promise;
    const results = [];
    for (let number = from; number < from + count && number <= source.numPages; number++) {
      const page = await source.getPage(number);
      const scan = await findScan(page);
      const { width, height } = page.getViewport({ scale: 1 });
      const image = scan && await cleanPage(page, scan);
      results.push(image && !image.untouched ? { width, height, ...pack(image, scan) } : null);
      page.cleanup();
    }
    return { pages: source.numPages, results };
  } finally {
    await task.destroy();
  }
}

// In a scan, pictures cover (nearly) the whole page, the same rule as isScan() of the viewer. Returns how sharp it is
// (px for every point of the page) and if it's only black and white, or null when it isn't one.
async function findScan(page) {
  const { OPS, Util } = await loadPdfjs();
  const { width, height, transform } = page.getViewport({ scale: 1 });
  const { fnArray, argsArray } = await page.getOperatorList();
  const PARTS = 20;
  const covered = new Set(); // which squares of the page, as a scan can be many strips
  const saved = [];
  const pictures = [];
  let matrix = transform;
  fnArray.forEach((fn, i) => {
    const args = argsArray[i];
    if (fn === OPS.save) saved.push(matrix);
    else if (fn === OPS.restore) matrix = saved.pop() || matrix;
    else if (fn === OPS.transform) matrix = Util.transform(matrix, args);
    else if (fn === OPS.paintFormXObjectBegin) {
      saved.push(matrix);
      if (args[0]) matrix = Util.transform(matrix, args[0]);
    } else if (fn === OPS.paintFormXObjectEnd) matrix = saved.pop() || matrix;
    else if (PICTURES.some((name) => fn === OPS[name])) {
      const [left, top, right, bottom] = Util.getAxialAlignedBoundingBox([0, 0, 1, 1], matrix);
      for (let y = 0; y < PARTS; y++) {
        for (let x = 0; x < PARTS; x++) {
          const middleX = (x + 0.5) * width / PARTS, middleY = (y + 0.5) * height / PARTS;
          if (middleX > left && middleX < right && middleY > top && middleY < bottom) covered.add(y * PARTS + x);
        }
      }
      pictures.push({ area: (right - left) * (bottom - top), args, isMask: fn === OPS.paintImageMaskXObject });
    }
  });
  if (covered.size / PARTS ** 2 <= 0.5) return null;

  const { ImageKind } = await loadPdfjs();
  const large = pictures.filter(({ area }) => area > width * height * 0.01).sort((a, b) => b.area - a.area);
  let density = 200 / 72, blackAndWhite = large.length > 0;
  for (const [i, { area, args: [picture, w, h], isMask }] of large.entries()) {
    // a solid color has no picture
    const { width: across, height: down, kind } = (typeof picture === 'string' ? await getPicture(page, picture) : picture) || {};
    if (!isMask && kind !== ImageKind.GRAYSCALE_1BPP) blackAndWhite = false;
    if (i === 0 && area) density = Math.sqrt((across || w) * (down || h) / area);
  }
  return { density, blackAndWhite };
}

// Some never come, when they're damaged
function getPicture(page, name) {
  return new Promise((resolve) => {
    setTimeout(resolve, 20000, {}).unref();
    (name.startsWith('g_') ? page.commonObjs : page.objs).get(name, (picture) => resolve(picture || {}));
  });
}

async function cleanPage(page, { density }) {
  const { width, height } = page.getViewport({ scale: 1 });
  const smallest = MIN_WIDTH / width;
  const scale = Math.min(Math.max(density, smallest), Math.sqrt(MAX_PIXELS / (width * height)));
  const turned = askCleaner('straighten', await drawPage(page, Math.min(scale, smallest)));
  return askCleaner('clean', await drawPage(page, scale, turned), turned);
}

async function drawPage(page, scale, turned) {
  const viewport = page.getViewport({ scale });
  const canvas = createCanvas(Math.floor(viewport.width), Math.floor(viewport.height));
  const canvasContext = canvas.getContext('2d');
  await page.render({ canvasContext, viewport, transform: turned ? turning(canvas, turned) : null }).promise;
  const { width, height } = canvas;
  const { data } = canvasContext.getImageData(0, 0, width, height);
  free(canvas);
  return { data, width, height };
}

// Without this the memory of a drawing is only freed much later, and Heroku doesn't have much
function free(canvas) {
  canvas.width = canvas.height = 1;
  global.gc?.();
}

// Turned while it's drawn and not afterwards, so the letters stay sharp. The same as in the viewer.
function turning({ width, height }, { angle, move }) {
  const cos = Math.cos(angle * Math.PI / 180);
  const sin = Math.sin(angle * Math.PI / 180);
  return [
    cos, -sin, sin, cos,
    Math.round((width - width * cos - height * sin) / 2 + move * width),
    Math.round((height + width * sin - height * cos) / 2)
  ];
}

// A black and white scan stays black and white. Other scans of words are saved with 16 grays, that's sharper than a
// JPEG. Photos and colors are saved as one.
function pack(image, { blackAndWhite }) {
  const { grays, colors } = lookAt(image);
  const way = colors > 0.0005 ? jpeg : blackAndWhite ? twoColors : grays < 0.2 ? sixteenGrays : jpeg;
  const { contents, ...dictionary } = way(image);
  return { contents, dictionary: { Type: 'XObject', Subtype: 'Image', Width: image.width, Height: image.height, ...dictionary } };
}

// which part of the page is gray, and which part has a color
function lookAt({ data }) {
  let grays = 0, colors = 0;
  for (let i = 0; i < data.length; i += 4) {
    const most = Math.max(data[i], data[i + 1], data[i + 2]), least = Math.min(data[i], data[i + 1], data[i + 2]);
    if (most - least > 40) colors++;
    if (most > 40 && least < 215) grays++;
  }
  return { grays: grays * 4 / data.length, colors: colors * 4 / data.length };
}

function twoColors({ data, width, height }) {
  return {
    contents: fax(width, height, (x, y) => data[(y * width + x) * 4] < 160), ColorSpace: 'DeviceGray', BitsPerComponent: 1,
    Filter: 'CCITTFaxDecode', DecodeParms: { K: -1, Columns: width, Rows: height }
  };
}

function sixteenGrays({ data, width, height }) {
  const line = Math.ceil(width / 2);
  const plain = Buffer.alloc((line + 1) * height), changes = Buffer.alloc((line + 1) * height); // from the line above
  for (let y = 0, i = 0; y < height; y++) {
    const start = y * (line + 1) + 1;
    changes[start - 1] = 2;
    for (let x = 0; x < width; x++, i += 4) {
      const gray = Math.round((data[i] * 0.3 + data[i + 1] * 0.59 + data[i + 2] * 0.11) / 17);
      plain[start + (x >> 1)] |= x % 2 ? gray : gray << 4;
    }
    for (let at = start; at < start + line; at++) changes[at] = plain[at] - (y ? plain[at - line - 1] : 0);
  }
  const [contents] = [plain, changes].map((one) => zlib.deflateSync(one, { level: 9 })).sort((a, b) => a.length - b.length);
  return {
    contents, ColorSpace: 'DeviceGray', BitsPerComponent: 4, Filter: 'FlateDecode',
    DecodeParms: { Predictor: 15, Colors: 1, BitsPerComponent: 4, Columns: width }
  };
}

function jpeg({ data, width, height }) {
  const canvas = createCanvas(width, height);
  const context = canvas.getContext('2d');
  const image = context.createImageData(width, height);
  image.data.set(data);
  context.putImageData(image, 0, 0);
  const contents = canvas.toBuffer('image/jpeg', JPEG_QUALITY);
  free(canvas);
  return { contents, ColorSpace: 'DeviceRGB', BitsPerComponent: 8, Filter: 'DCTDecode' };
}

process.on('message', (job) => {
  cleanPages(job).then((answer) => process.send(answer), (error) => process.send({ error: `${error.name}: ${error.message}` }));
});
