// Cleans a drawn page for reading: white paper, dark letters, straight lines, without the black edges and
// the dirt of the scanner. Runs by itself in a worker, see pdf_viewer.js.
// It only gets scans. Colors stay colors, and photos are left as they are. So are whole pages that were designed in
// color: clean() gives those back with untouched: true.
//
// t is how light a pixel is next to the paper around it: 1 = paper, 0 = black.
(() => {
  const SIZE = 1600000; // the page is examined with this many pixels, so it comes out the same at every zoom
  const CELL = 28; // px of that, for what changes slowly over the page: paper, photos, how dark the ink is
  const NONE = -1;

  // ---- looking at the page ----

  function shrink({ data, width, height }, size) {
    const w = Math.min(width, Math.round(Math.sqrt(size * width / height)));
    const h = Math.max(1, Math.round(height * w / width));
    const small = { width: w, height: h, r: new Float32Array(w * h), g: new Float32Array(w * h), b: new Float32Array(w * h) };
    for (let y = 0; y < h; y++) {
      const top = Math.floor(y * height / h), bottom = Math.max(top + 1, Math.floor((y + 1) * height / h));
      for (let x = 0; x < w; x++) {
        const left = Math.floor(x * width / w), right = Math.max(left + 1, Math.floor((x + 1) * width / w));
        let r = 0, g = 0, b = 0;
        for (let j = top; j < bottom; j++) {
          for (let i = (j * width + left) * 4, end = (j * width + right) * 4; i < end; i += 4) {
            r += data[i]; g += data[i + 1]; b += data[i + 2];
          }
        }
        const n = (bottom - top) * (right - left), at = y * w + x;
        small.r[at] = r / n; small.g[at] = g / n; small.b[at] = b / n;
      }
    }
    return small;
  }

  const light = (r, g, b) => 0.3 * r + 0.59 * g + 0.11 * b;

  function makeGrid({ width, height }) {
    const cols = Math.max(2, Math.round(width / CELL)), rows = Math.max(2, Math.round(height / CELL));
    const cells = Array.from({ length: cols * rows }, (_, i) => {
      const col = i % cols, row = Math.floor(i / cols);
      return {
        left: Math.floor(col * width / cols), right: Math.floor((col + 1) * width / cols),
        top: Math.floor(row * height / rows), bottom: Math.floor((row + 1) * height / rows)
      };
    });
    const around = (i, reach = 1) => {
      const list = [], col = i % cols, row = Math.floor(i / cols);
      for (let y = Math.max(0, row - reach); y <= Math.min(rows - 1, row + reach); y++) {
        for (let x = Math.max(0, col - reach); x <= Math.min(cols - 1, col + reach); x++) {
          if (y !== row || x !== col) list.push(y * cols + x);
        }
      }
      return list;
    };
    return { cols, rows, cells, around };
  }

  // The color of the paper in every cell. Starts where the page is lightest and goes on to the cells next to it, as
  // long as it changes slowly. That way a shadow is paper, and a photo or a gray box isn't. Null when there's no paper,
  // like a cover that's all color.
  function findPaper(small, grid) {
    const { width, r, g, b } = small;
    const found = grid.cells.map(({ left, right, top, bottom }) => {
      const counts = new Uint32Array(256);
      for (let y = top; y < bottom; y++) for (let i = y * width + left; i < y * width + right; i++) counts[Math.round(light(r[i], g[i], b[i]))]++;
      const total = (right - left) * (bottom - top);
      let level = 255;
      for (let sum = 0; level > 0; level--) if ((sum += counts[level]) >= total * 0.12) break;
      let n = 0, rr = 0, gg = 0, bb = 0;
      for (let y = top; y < bottom; y++) {
        for (let i = y * width + left; i < y * width + right; i++) {
          if (Math.abs(light(r[i], g[i], b[i]) - level) > level * 0.08) continue;
          n++; rr += r[i]; gg += g[i]; bb += b[i];
        }
      }
      return { level, r: rr / n, g: gg / n, b: bb / n, share: n / total };
    });
    // old paper is yellow or brown, never blue or green
    const isPaperColor = (c) => c.b > c.r * 0.55 && c.r >= c.g * 0.97 && c.g >= c.b * 0.95;
    const possible = found.map((c, i) => i).filter((i) => found[i].share > 0.3 && found[i].level > 70 && isPaperColor(found[i]));
    if (possible.length < found.length * 0.12) return null;
    const levels = possible.map((i) => found[i].level).sort((x, y) => x - y);
    const usual = levels[Math.floor(levels.length * 0.7)];
    if (usual < 130) return null;

    const paper = found.map(() => null);
    const queue = possible.filter((i) => found[i].level >= usual * 0.94);
    queue.forEach((i) => { paper[i] = found[i]; });
    const allowed = new Set(possible);
    for (let at = 0; at < queue.length; at++) {
      const from = found[queue[at]];
      grid.around(queue[at]).forEach((i) => {
        if (paper[i] || !allowed.has(i) || found[i].level < from.level * 0.87) return;
        paper[i] = found[i];
        queue.push(i);
      });
    }
    return spreadPaper(grid, paper);
  }

  // where there's no paper it gets the color of the closest paper
  function spreadPaper(grid, paper) {
    if (paper.every((c) => !c)) return null;
    const isPaper = paper.map((c) => !!c), found = paper.slice();
    for (let left = true; left;) {
      left = false;
      const next = paper.slice();
      paper.forEach((c, i) => {
        if (c) return;
        const near = grid.around(i).map((j) => paper[j]).filter((one) => one);
        if (near.length) next[i] = { r: mean(near.map((n) => n.r)), g: mean(near.map((n) => n.g)), b: mean(near.map((n) => n.b)) };
        else left = true;
      });
      next.forEach((c, i) => { paper[i] = c; });
    }
    return { isPaper, found, r: smooth(grid, paper.map((c) => c.r)), g: smooth(grid, paper.map((c) => c.g)), b: smooth(grid, paper.map((c) => c.b)) };
  }

  const mean = (list) => list.reduce((sum, one) => sum + one, 0) / list.length;

  function smooth(grid, values) {
    return Float32Array.from(values, (value, i) => (value * 2 + mean(grid.around(i).map((j) => values[j])) * 2) / 4);
  }

  // Between the middles of the cells, for a page of any size: calls each(at, from, to, share) for a whole line, faster
  function lineOf(grid, values, y, width, height, line) {
    const row = Math.min(grid.rows - 1, Math.max(0, (y + 0.5) * grid.rows / height - 0.5));
    const up = Math.floor(row), down = Math.min(grid.rows - 1, up + 1), low = row - up;
    const at = (col) => values[up * grid.cols + col] * (1 - low) + values[down * grid.cols + col] * low;
    const step = grid.cols / width;
    let col = 0, here = at(0), next = here;
    for (let x = 0, place = 0.5 * step - 0.5; x < width; x++, place += step) {
      if (place <= 0) { line[x] = here; if (x === 0) next = at(Math.min(1, grid.cols - 1)); continue; }
      while (place >= col + 1 && col < grid.cols - 1) { col++; here = next; next = at(Math.min(col + 1, grid.cols - 1)); }
      line[x] = here + (next - here) * Math.min(1, place - col);
    }
  }

  function lightness(small, grid, paper) {
    const { width, height, r, g, b } = small;
    const t = new Float32Array(width * height);
    const level = Float32Array.from(paper.r, (_, i) => light(paper.r[i], paper.g[i], paper.b[i]));
    const line = new Float32Array(width);
    for (let y = 0, i = 0; y < height; y++) {
      lineOf(grid, level, y, width, height, line);
      for (let x = 0; x < width; x++, i++) t[i] = Math.min(1, light(r[i], g[i], b[i]) / line[x]);
    }
    return t;
  }

  // Which cells are part of a photo: a lot of grays, over a large enough area
  function findPhotos(t, small, grid, paper) {
    const { width } = small;
    const grays = grid.cells.map(({ left, right, top, bottom }) => {
      let n = 0;
      for (let y = top; y < bottom; y++) for (let i = y * width + left; i < y * width + right; i++) if (t[i] > 0.15 && t[i] < 0.82) n++;
      return n / ((right - left) * (bottom - top));
    });
    const maybe = grays.map((share, i) => share > 0.5 || (!paper.isPaper[i] && share > 0.12));
    const photo = new Float32Array(maybe.length);
    const mark = (i) => { photo[i] = 1; grid.around(i).forEach((j) => { photo[j] = 1; }); };
    // photos are rectangles, so the light parts of one belong to it too
    let boxes = [];
    groups(maybe, grid).forEach((group) => {
      if (group.length < 9 || mean(group.map((i) => grays[i])) < 0.35) return;
      const cols = group.map((i) => i % grid.cols), rows = group.map((i) => Math.floor(i / grid.cols));
      const box = { left: Math.min(...cols), right: Math.max(...cols), top: Math.min(...rows), bottom: Math.max(...rows) };
      if (group.length < (box.right - box.left + 1) * (box.bottom - box.top + 1) * 0.3) return group.forEach(mark);
      // two parts of one photo
      const touches = (other) => other.left <= box.right + 2 && other.right >= box.left - 2 && other.top <= box.bottom + 2 && other.bottom >= box.top - 2;
      for (let other; (other = boxes.find(touches));) {
        boxes = boxes.filter((one) => one !== other);
        box.left = Math.min(box.left, other.left); box.right = Math.max(box.right, other.right);
        box.top = Math.min(box.top, other.top); box.bottom = Math.max(box.bottom, other.bottom);
      }
      boxes.push(box);
    });
    boxes.forEach(({ left, right, top, bottom }) => {
      for (let row = top; row <= bottom; row++) for (let col = left; col <= right; col++) mark(row * grid.cols + col);
    });
    return photo;
  }

  // A page from a magazine or an album, on a colored background with a colored strip along the edge or a color photo.
  // Old paper is colored too, but it has neither.
  function isDesigned({ width, height, r, g, b }, grid, photo) {
    const color = (i) => Math.max(r[i], g[i], b[i]) - Math.min(r[i], g[i], b[i]);
    let colored = 0;
    for (let i = 0; i < r.length; i++) if (color(i) > 25) colored++;
    if (colored < r.length * 0.15) return false;

    const deep = Math.round(height * 0.012), wide = Math.round(width * 0.012);
    const isStrip = (left, right, top, bottom) => {
      let dark = 0;
      for (let y = top; y < bottom; y++) {
        for (let i = y * width + left; i < y * width + right; i++) if (light(r[i], g[i], b[i]) < 130 && color(i) > 8) dark++;
      }
      return dark > (right - left) * (bottom - top) * 0.6;
    };
    if (isStrip(0, width, 0, deep) || isStrip(0, width, height - deep, height)) return true;
    if (isStrip(0, wide, 0, height) || isStrip(width - wide, width, 0, height)) return true;

    let inPhoto = 0, inColor = 0;
    grid.cells.forEach(({ left, right, top, bottom }, cell) => {
      if (!photo[cell]) return;
      for (let y = top; y < bottom; y++) for (let i = y * width + left; i < y * width + right; i++) { inPhoto++; if (color(i) > 25) inColor++; }
    });
    return inPhoto > r.length * 0.05 && inColor > inPhoto * 0.15;
  }

  function groups(marked, grid) {
    const seen = new Set(), list = [];
    marked.forEach((is, start) => {
      if (!is || seen.has(start)) return;
      const group = [start];
      seen.add(start);
      for (let at = 0; at < group.length; at++) {
        grid.around(group[at]).forEach((i) => { if (marked[i] && !seen.has(i)) { seen.add(i); group.push(i); } });
      }
      list.push(group);
    });
    return list;
  }

  // every separate thing on the page that's darker than the limit: { area, left, right, top, bottom, pixels }
  function findShapes(t, width, height, limit) {
    const label = new Int32Array(width * height).fill(NONE);
    const shapes = [];
    const stack = [];
    for (let start = 0; start < t.length; start++) {
      if (t[start] >= limit || label[start] !== NONE) continue;
      const shape = { area: 0, left: width, right: 0, top: height, bottom: 0, start };
      const id = shapes.push(shape) - 1;
      label[start] = id;
      stack.push(start);
      while (stack.length) {
        const i = stack.pop(), x = i % width, y = (i - x) / width;
        shape.area++;
        if (x < shape.left) shape.left = x;
        if (x > shape.right) shape.right = x;
        if (y < shape.top) shape.top = y;
        if (y > shape.bottom) shape.bottom = y;
        for (let yy = Math.max(0, y - 1); yy <= Math.min(height - 1, y + 1); yy++) {
          for (let xx = Math.max(0, x - 1); xx <= Math.min(width - 1, x + 1); xx++) {
            const j = yy * width + xx;
            if (t[j] < limit && label[j] === NONE) { label[j] = id; stack.push(j); }
          }
        }
      }
    }
    return { shapes, label };
  }

  // ---- what to remove ----

  // The black around a page that was smaller than the scanner, and lines along its edge. They run along the edge and
  // don't go far in. A photo up to the edge does go in, and a frame that's part of the page goes all the way around.
  // A page that was turned or moved has its edge a bit inside, so what's outside of it counts as black too.
  function findEdges(t, width, height, { angle, move }) {
    const erase = new Uint8Array(width * height);
    t = t.slice();
    if (angle || move) {
      const cos = Math.cos(angle * Math.PI / 180), sin = Math.sin(angle * Math.PI / 180);
      for (let i = 0, y = 0.5 - height / 2; y < height / 2; y++) {
        for (let x = 0.5 - width / 2 - move * width; x < width / 2 - move * width; x++, i++) {
          if (Math.abs(x * cos - y * sin) > width / 2 - 1.5 || Math.abs(x * sin + y * cos) > height / 2 - 1.5) t[i] = 0;
        }
      }
    }
    const sides = [
      { length: height, depth: width, at: (a, d) => a * width + d, box: (s) => [s.top, s.bottom, s.left, s.right] },
      { length: height, depth: width, at: (a, d) => a * width + width - 1 - d, box: (s) => [s.top, s.bottom, width - 1 - s.right, width - 1 - s.left] },
      { length: width, depth: height, at: (a, d) => d * width + a, box: (s) => [s.left, s.right, s.top, s.bottom] },
      { length: width, depth: height, at: (a, d) => (height - 1 - d) * width + a, box: (s) => [s.left, s.right, height - 1 - s.bottom, height - 1 - s.top] }
    ];
    // more than once, as what's left of one can be another one
    for (let time = 0, more = true; more && time < 4; time++) {
      const { shapes, label } = findShapes(t, width, height, 0.55);
      const words = findWhiteWords(t, width, height, label);
      more = false;
      sides.forEach(({ length, depth, at, box }) => {
        const far = Math.round(depth * 0.14), long = length * 0.08;
        const remove = (a, from, to) => {
          for (let d = Math.max(0, from); d <= Math.min(depth - 1, to); d++) { erase[at(a, d)] = 1; t[at(a, d)] = 1; }
          more = true;
        };
        shapes.forEach((shape, id) => {
          const [first, last, near, end] = box(shape);
          if (last - first < long) return; // a letter or a drawing that happens to be at the edge
          if (words.has(id)) return; // a printed strip, with a title in it

          if (end <= far) { // a line or a band along the edge
            // closer than words ever are, or too long to be underlining them
            if (near > depth * 0.01 && (near > depth * 0.04 || last - first < length * (depth === height ? 0.25 : 0.12))) return;
            // everything between it and the edge goes too, unless that could be words
            let letters = 0;
            const lines = [];
            for (let a = first; a <= last; a++) {
              let to = end;
              while (to >= near && label[at(a, to)] !== id) to--;
              if (to < near) continue;
              lines.push([a, to]);
              for (let d = 0; d < to; d++) { const other = label[at(a, d)]; if (other !== id && other !== NONE && shapes[other].area > 9 && !erase[at(a, d)]) letters++; }
            }
            if (letters > shape.area * 0.3) lines.forEach(([a, to]) => { for (let d = near; d <= to; d++) if (label[at(a, d)] === id) remove(a, d - 1, d + 1); });
            else even(lines).forEach(([a, to]) => remove(a, 0, to + 3));
            return;
          }

          if (near > 2) return;
          const lines = [];
          for (let a = first; a <= last; a++) {
            if (label[at(a, 0)] !== id && label[at(a, 1)] !== id && label[at(a, 2)] !== id) continue;
            let to = 0;
            for (let gap = 0, d = 0; d < depth && gap < 4; d++) {
              if (label[at(a, d)] === id) { to = d; gap = 0; } else gap++;
            }
            lines.push([a, to]);
          }
          const ends = lines.map(([, to]) => to).filter((to) => to <= far).sort((x, y) => x - y);
          if (lines.length < long || ends.length < lines.length * 0.65) return;
          const most = ends[Math.floor(ends.length * 0.95)];
          even(lines).forEach(([a, to]) => remove(a, 0, Math.min(to, most) + 3));
        });
      });
    }
    return erase;
  }

  // Which of the dark shapes have white letters in them: a row of light things of about the same height, close together
  function findWhiteWords(t, width, height, label) {
    const inside = new Map();
    findShapes(t.map((one) => 1 - one), width, height, 0.45).shapes.forEach(({ area, left, right, top, bottom }) => {
      const tall = bottom - top + 1, across = right - left + 1;
      if (tall < 6 || tall > 60 || across > 90 || area < 14 || area > tall * across * 0.8 || !left || !top || right === width - 1 || bottom === height - 1) return;
      const y = (top + bottom) >> 1; // the shape has to be all around it
      const id = label[y * width + left - 1];
      if (id === NONE || label[y * width + right + 1] !== id || label[(top - 1) * width + ((left + right) >> 1)] !== id) return;
      if (!inside.has(id)) inside.set(id, []);
      inside.get(id).push({ left, right, middle: y, tall });
    });
    const found = new Set();
    inside.forEach((letters, id) => {
      const isWord = letters.some((one) => letters.filter((other) => Math.abs(other.middle - one.middle) < one.tall * 0.5 &&
        other.tall > one.tall * 0.6 && other.tall < one.tall * 1.7 && Math.abs(other.left - one.left) < one.tall * 12).length >= 6);
      if (isWord) found.add(id);
    });
    return found;
  }

  // a letter that touches a black edge sticks out of it, that part has to stay
  function even(lines) {
    return lines.map(([a, to], i) => {
      const near = lines.slice(Math.max(0, i - 40), i + 41).map(([, other]) => other).sort((x, y) => x - y);
      return [a, Math.min(to, near[near.length >> 1] + 4)];
    });
  }

  // Dirt: tiny, with nothing around it, or what's left next to a black edge. Dots that belong to letters have the
  // letters next to them. When the letters are broken that's other small pieces, so a few of those together stay too,
  // unless there are no letters at all anywhere near.
  function findSpecks(t, width, height, erase, photo, grid) {
    const { shapes, label } = findShapes(t, width, height, 0.72);
    const isLeft = ({ area, left, right, top, bottom }) => {
      if (area > 30) return false;
      for (let y = Math.max(0, top - 8); y <= Math.min(height - 1, bottom + 8); y += 2) {
        for (let x = Math.max(0, left - 8); x <= Math.min(width - 1, right + 8); x += 2) if (edges[y * width + x]) return true;
      }
      return false;
    };
    const edges = erase.slice();
    const tiny = shapes.filter((shape) => shape.area <= 9 || isLeft(shape));
    const isTiny = shapes.map((shape) => shape.area <= 9);
    // how many pixels of real things are above and left of each place, to count them in any box at once
    const sums = new Int32Array((width + 1) * (height + 1));
    for (let y = 0; y < height; y++) {
      for (let x = 0, line = 0; x < width; x++) {
        const i = y * width + x;
        if (label[i] !== NONE && !isTiny[label[i]] && !erase[i]) line++;
        sums[(y + 1) * (width + 1) + x + 1] = sums[y * (width + 1) + x + 1] + line;
      }
    }
    const inBox = (left, top, right, bottom) => {
      left = Math.max(0, left); top = Math.max(0, top); right = Math.min(width, right + 1); bottom = Math.min(height, bottom + 1);
      return sums[bottom * (width + 1) + right] - sums[top * (width + 1) + right] - sums[bottom * (width + 1) + left] + sums[top * (width + 1) + left];
    };
    // the small ones, by where they are
    const places = new Map(), PLACE = 32;
    tiny.forEach((shape) => {
      const place = (shape.top >> 5) * 1000 + (shape.left >> 5);
      if (!places.has(place)) places.set(place, []);
      places.get(place).push(shape);
    });
    const alone = ({ left, top }) => {
      let others = -1; // it finds itself too
      for (let y = (top >> 5) - 1; y <= (top >> 5) + 1; y++) {
        for (let x = (left >> 5) - 1; x <= (left >> 5) + 1; x++) {
          (places.get(y * 1000 + x) || []).forEach((other) => { if (Math.abs(other.left - left) < PLACE && Math.abs(other.top - top) < PLACE / 2) others++; });
        }
      }
      return others < 2;
    };
    tiny.forEach((shape) => {
      const { left, right, top, bottom } = shape;
      if (inBox(left - 32, top - 14, right + 32, bottom + 14)) return;
      if (!alone(shape) && !isLeft(shape) && inBox(left - 80, top - 50, right + 80, bottom + 50)) return;
      const cell = Math.min(grid.rows - 1, Math.floor(top * grid.rows / height)) * grid.cols + Math.min(grid.cols - 1, Math.floor(left * grid.cols / width));
      if (photo[cell]) return;
      for (let y = Math.max(0, top - 2); y <= Math.min(height - 1, bottom + 2); y++) {
        for (let x = Math.max(0, left - 2); x <= Math.min(width - 1, right + 2); x++) erase[y * width + x] = 1;
      }
    });
  }

  // How dark the ink is around every cell, so faint letters can be made as dark as the others
  function findInk(t, small, grid, photo, erase) {
    const { width } = small, bins = 32;
    const counts = grid.cells.map(({ left, right, top, bottom }, cell) => {
      const list = new Uint32Array(bins);
      if (photo[cell]) return list;
      for (let y = top; y < bottom; y++) {
        for (let i = y * width + left; i < y * width + right; i++) if (t[i] < 0.75 && !erase[i]) list[Math.floor(t[i] * bins)]++;
      }
      return list;
    });
    const darkness = (cells) => {
      const all = new Uint32Array(bins);
      cells.forEach((cell) => counts[cell].forEach((n, i) => { all[i] += n; }));
      const total = all.reduce((sum, n) => sum + n, 0);
      let sum = 0;
      const bin = all.findIndex((n) => (sum += n) >= total * 0.25);
      return { total, level: bin < 0 ? 0 : bin / bins };
    };
    const page = darkness(grid.cells.map((_, i) => i)).level;
    const ink = grid.cells.map((_, i) => {
      const { total, level } = darkness([i, ...grid.around(i, 3)]);
      const sure = Math.min(1, total / 600);
      return Math.min(0.5, page + 0.2, level * sure + page * (1 - sure));
    });
    return smooth(grid, ink);
  }

  // how uneven the paper is: 0 for a page straight from a computer
  function findNoise(t, small, grid, paper, photo) {
    const { width } = small;
    const list = [];
    grid.cells.forEach(({ left, right, top, bottom }, cell) => {
      if (!paper.isPaper[cell] || photo[cell]) return;
      let n = 0, sum = 0;
      for (let y = top; y < bottom; y++) for (let i = y * width + left; i < y * width + right; i++) if (t[i] > 0.75) { n++; sum += (1 - t[i]) ** 2; }
      if (n) list.push(Math.sqrt(sum / n));
    });
    list.sort((a, b) => a - b);
    return list.length ? list[Math.floor(list.length / 2)] : 0;
  }

  function examine(small, turned) {
    const grid = makeGrid(small);
    let paper = findPaper(small, grid);
    if (!paper) return null;
    let t = lightness(small, grid, paper);
    const photo = findPhotos(t, small, grid, paper);
    if (isDesigned(small, grid, photo)) return null;
    if (photo.some((is) => is)) { // a light part of a photo can look like paper, so only go by what's around it
      const cells = paper.found.map((c, i) => (photo[i] ? null : c));
      paper = spreadPaper(grid, cells);
      if (!paper) return null;
      t = lightness(small, grid, paper);
    }
    const erase = findEdges(t, small.width, small.height, turned);
    return { grid, paper, t, photo, erase };
  }

  // ---- cleaning ----

  // turned: what straighten() found, the page is already drawn that way
  function clean(image, turned) {
    const { data, width, height } = image;
    const small = shrink(image, SIZE);
    const page = examine(small, turned);
    if (!page) return Object.assign(image, { untouched: true });
    const { grid, paper, t, photo, erase } = page;
    findSpecks(t, small.width, small.height, erase, photo, grid);
    const ink = findInk(t, small, grid, photo, erase);
    const white = 1 - Math.min(0.16, findNoise(t, small, grid, paper, photo) * 3.2); // from here on it's just paper
    const photos = smooth(grid, photo);

    const lines = [paper.r, paper.g, paper.b, ink, photos].map((values) => [values, new Float32Array(width)]);
    const [[, red], [, green], [, blue], [, dark], [, isPhoto]] = lines;
    for (let y = 0, i = 0; y < height; y++) {
      lines.forEach(([values, line]) => lineOf(grid, values, y, width, height, line));
      const row = Math.min(small.height - 1, Math.floor(y * small.height / height)) * small.width;
      for (let x = 0; x < width; x++, i += 4) {
        if (erase[row + Math.floor(x * small.width / width)]) { data[i] = data[i + 1] = data[i + 2] = 255; continue; }
        const r = Math.min(1, data[i] / red[x]), g = Math.min(1, data[i + 1] / green[x]), b = Math.min(1, data[i + 2] / blue[x]);
        const now = light(r, g, b);
        if (now >= 0.999) { data[i] = data[i + 1] = data[i + 2] = 255; continue; }
        let wanted = Math.min(1, Math.max(0, (now - dark[x]) / (white - dark[x])));
        const top = Math.max(r, g, b), color = top - Math.min(r, g, b);
        const keep = Math.max(isPhoto[x], Math.min(1, Math.max(0, (color - 0.12) / 0.15))); // photos and colors as they are
        wanted += (now - wanted) * keep;
        const change = now ? wanted / now : 0;
        data[i] = 255 * Math.min(1, r * change);
        data[i + 1] = 255 * Math.min(1, g * change);
        data[i + 2] = 255 * Math.min(1, b * change);
      }
    }
    return image;
  }

  // ---- straightening ----

  // How to turn and move the page, so its lines are straight and it's in the middle: { angle (degrees), move (part of the width) }
  function straighten(image) {
    const small = shrink(image, SIZE / 2);
    const page = examine(small, { angle: 0, move: 0 });
    if (!page) return { angle: 0, move: 0 };
    const { width, height } = small, { t, photo, erase, grid } = page;
    findSpecks(t, width, height, erase, photo, grid);
    const points = [];
    for (let y = 0, i = 0; y < height; y++) {
      const row = Math.floor(y * grid.rows / height) * grid.cols;
      for (let x = 0; x < width; x++, i++) {
        if (t[i] < 0.6 && !erase[i] && !photo[row + Math.floor(x * grid.cols / width)]) points.push(x - width / 2, y - height / 2);
      }
    }
    if (points.length < 3000) return { angle: 0, move: 0 };

    // when the lines are straight, the rows of the page are either full or empty
    const rows = new Float32Array(height * 2);
    const sharpness = (angle) => {
      rows.fill(0);
      const slope = Math.tan(angle * Math.PI / 180);
      for (let i = 0; i < points.length; i += 2) {
        const place = points[i + 1] - points[i] * slope + height, row = Math.floor(place);
        rows[row] += row + 1 - place; rows[row + 1] += place - row;
      }
      let sum = 0;
      for (let i = 1; i < rows.length; i++) sum += (rows[i] - rows[i - 1]) ** 2;
      return sum;
    };
    const best = (from, to, step) => {
      let angle = 0, most = -1;
      for (let a = from; a <= to + 1e-9; a += step) { const s = sharpness(a); if (s > most) { most = s; angle = a; } }
      return angle;
    };
    let angle = best(-4, 4, 0.25);
    angle = best(angle - 0.25, angle + 0.25, 0.05);
    if (Math.abs(angle) < 0.12 || Math.abs(angle) > 3.9 || sharpness(angle) < sharpness(0) * 1.06) angle = 0;

    // Everything that's on the page goes in the middle, from side to side. Unless something goes up to the edge, then
    // the page is meant to be like that.
    const slope = Math.tan(angle * Math.PI / 180);
    let left = width, right = 0;
    findShapes(t.map((one, i) => (erase[i] ? 1 : one)), width, height, 0.75).shapes.forEach((shape) => {
      if (shape.area <= 30) return;
      const shift = ((shape.top + shape.bottom) / 2 - height / 2) * slope;
      left = Math.min(left, shape.left + shift);
      right = Math.max(right, shape.right + shift);
    });
    const move = (width - left - right) / 2 / width;
    const upToEdge = left < width * 0.01 || right > width * 0.99;
    return { angle, move: !upToEdge && Math.abs(move) > 0.015 && Math.abs(move) < 0.15 ? move : 0 };
  }

  const jobs = { clean, straighten };
  self.onmessage = ({ data: { id, job, image, turned } }) => {
    try {
      const result = jobs[job](image, turned);
      self.postMessage({ id, result }, result.data ? [result.data.buffer] : []);
    } catch (error) {
      self.postMessage({ id, error: String(error) });
    }
  };
})();
