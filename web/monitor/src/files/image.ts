// Check the advertised pixel count before the browser allocates a decoded bitmap.
function dimensions(data: DataView, format: string): [number, number] {
  if (format === "png") return [data.getUint32(16), data.getUint32(20)];
  if (format === "webp") {
    switch (data.getUint32(12)) {
      case 0x56503858: // VP8X
        return [1 + (data.getUint32(24, true) & 0xffffff), 1 + (data.getUint32(27, true) & 0xffffff)];
      case 0x5650384c: {
        // VP8L
        const size = data.getUint32(21, true);
        return [1 + (size & 0x3fff), 1 + ((size >>> 14) & 0x3fff)];
      }
      case 0x56503820: // VP8
        return [data.getUint16(26, true) & 0x3fff, data.getUint16(28, true) & 0x3fff];
    }
  }
  if (format === "jpeg") {
    let offset = 2;
    while (offset < data.byteLength && data.getUint8(offset++) === 255) {
      while (data.getUint8(offset) === 255) offset++;
      const marker = data.getUint8(offset++);
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return [data.getUint16(offset + 5), data.getUint16(offset + 3)];
      }
      const length = data.getUint16(offset);
      if (length < 2 || marker === 0xda) break;
      offset += length;
    }
  }
  throw Error("format");
}

export function imageForPreview(data: ArrayBuffer, ext: string) {
  const magic = String.fromCharCode(...new Uint8Array(data, 0, 12));
  const format = magic.startsWith("\x89PNG\r\n\x1a\n")
    ? "png"
    : magic.startsWith("\xff\xd8\xff")
      ? "jpeg"
      : magic.startsWith("RIFF") && magic.endsWith("WEBP")
        ? "webp"
        : "";
  if (!format || format !== (ext === "jpg" ? "jpeg" : ext)) throw Error("format");
  const [width, height] = dimensions(new DataView(data), format);
  if (!width || !height || width * height > 24_000_000 || Math.max(width, height) > 16_384) throw Error("dimensions");
  return new Blob([data], { type: "image/" + format });
}
