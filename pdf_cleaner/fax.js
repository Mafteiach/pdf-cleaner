// Packs a black and white picture the way fax machines do (CCITT group 4), a few times smaller than anything else that
// every PDF reader knows. Every line is described by how it differs from the line above it.

// codes for how long a run is: the number of zeros it starts with isn't enough, so they're written out in full
const WHITE = ('00110101 000111 0111 1000 1011 1100 1110 1111 10011 10100 00111 01000 001000 000011 110100 110101 101010 101011 ' +
  '0100111 0001100 0001000 0010111 0000011 0000100 0101000 0101011 0010011 0100100 0011000 00000010 00000011 00011010 ' +
  '00011011 00010010 00010011 00010100 00010101 00010110 00010111 00101000 00101001 00101010 00101011 00101100 00101101 ' +
  '00000100 00000101 00001010 00001011 01010010 01010011 01010100 01010101 00100100 00100101 01011000 01011001 01011010 ' +
  '01011011 01001010 01001011 00110010 00110011 00110100').split(' ');
const BLACK = ('0000110111 010 11 10 011 0011 0010 00011 000101 000100 0000100 0000101 0000111 00000100 00000111 000011000 ' +
  '0000010111 0000011000 0000001000 00001100111 00001101000 00001101100 00000110111 00000101000 00000010111 00000011000 ' +
  '000011001010 000011001011 000011001100 000011001101 000001101000 000001101001 000001101010 000001101011 000011010010 ' +
  '000011010011 000011010100 000011010101 000011010110 000011010111 000001101100 000001101101 000011011010 000011011011 ' +
  '000001010100 000001010101 000001010110 000001010111 000001100100 000001100101 000001010010 000001010011 000000100100 ' +
  '000000110111 000000111000 000000100111 000000101000 000001011000 000001011001 000000101011 000000101100 000001011010 ' +
  '000001100110 000001100111').split(' ');
// 64, 128, 192... up to 1728
const WHITE_64 = ('11011 10010 010111 0110111 00110110 00110111 01100100 01100101 01101000 01100111 011001100 011001101 011010010 ' +
  '011010011 011010100 011010101 011010110 011010111 011011000 011011001 011011010 011011011 010011000 010011001 010011010 ' +
  '011000 010011011').split(' ');
const BLACK_64 = ('0000001111 000011001000 000011001001 000001011011 000000110011 000000110100 000000110101 0000001101100 ' +
  '0000001101101 0000001001010 0000001001011 0000001001100 0000001001101 0000001110010 0000001110011 0000001110100 ' +
  '0000001110101 0000001110110 0000001110111 0000001010010 0000001010011 0000001010100 0000001010101 0000001011010 ' +
  '0000001011011 0000001100100 0000001100101').split(' ');
// 1792 up to 2560, for both
const LONG_64 = '00000001000 00000001100 00000001101 000000010010 000000010011 000000010100 000000010101 000000010110 000000010111 000000011100 000000011101 000000011110 000000011111'.split(' ');
// the change is right under the one above, or up to 3 px before (-) or after it
const NEAR = { '-3': '0000010', '-2': '000010', '-1': '010', 0: '1', 1: '011', 2: '000011', 3: '0000011' };
const PASS = '0001', RUNS = '001', END = '000000000001'.repeat(2);

// isBlack(x, y) for every pixel
function fax(width, height, isBlack) {
  let bytes = Buffer.alloc(1 << 16), size = 0, bits = 0, count = 0;
  const write = (code) => {
    for (let i = 0; i < code.length; i++) {
      bits = (bits << 1) | (code.charCodeAt(i) - 48);
      if (++count < 8) continue;
      if (size === bytes.length) bytes = Buffer.concat([bytes, Buffer.alloc(size)]);
      bytes[size++] = bits;
      bits = count = 0;
    }
  };
  const writeRun = (length, black) => {
    for (; length >= 2560 + 64; length -= 2560) write(LONG_64[12]);
    if (length >= 1792) write(LONG_64[(length >> 6) - 28]);
    else if (length >= 64) write((black ? BLACK_64 : WHITE_64)[(length >> 6) - 1]);
    write((black ? BLACK : WHITE)[length & 63]);
  };

  let above = [width, width, width]; // where the color changes, in the line above. The even ones are where black starts
  for (let y = 0; y < height; y++) {
    const line = [];
    for (let x = 0, last = false; x < width; x++) {
      const black = isBlack(x, y);
      if (black !== last) { line.push(x); last = black; }
    }
    line.push(width, width, width);

    let at = -1, black = false, next = 0, up = 0;
    while (at < width) {
      while (line[next] <= at && line[next] < width) next++;
      const change = line[next];
      // the first change above that's after this place, and to the other color
      while (up > 0 && above[up - 1] > at) up--;
      while (above[up] < width && (above[up] <= at || (up % 2 === 1) !== black)) up++;
      const b1 = above[up], b2 = b1 < width ? above[up + 1] : width;
      if (b2 < change) { write(PASS); at = b2; continue; }
      if (Math.abs(change - b1) <= 3) {
        write(NEAR[change - b1]);
        at = change;
        black = !black;
      } else {
        const after = change < width ? line[next + 1] : width;
        write(RUNS);
        writeRun(change - Math.max(0, at), black);
        writeRun(after - change, !black);
        at = after;
      }
    }
    above = line;
  }
  write(END);
  while (count) write('0');
  return bytes.subarray(0, size);
}

module.exports = { fax };
