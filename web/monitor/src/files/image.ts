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

// Only static drawing primitives. Never place a file's markup into the document.
// The serialized drawing is used exclusively as an image, never as a frame or link.
const svgNamespace = "http://www.w3.org/2000/svg";
const drawingTags = new Set([
  "svg", "title", "desc", "g", "defs", "path", "rect", "circle", "ellipse", "polygon", "polyline", "line",
  "text", "tspan", "linearGradient", "radialGradient", "stop", "clipPath", "mask", "pattern", "marker",
]);

export function svgForPreview(text: string): Blob | undefined {
  if (text.length > 2_000_000 || /<!DOCTYPE|<!ENTITY|<\?(?!xml\s)/i.test(text)) return;
  const doc = new DOMParser().parseFromString(text, "image/svg+xml");
  const svg = doc.documentElement;
  if (svg.localName !== "svg" || doc.getElementsByTagName("*").length > 12_000) return;
  for (const node of doc.getElementsByTagName("*")) {
    if (node.namespaceURI !== svgNamespace || !drawingTags.has(node.localName)) return;
    for (const attr of node.attributes) {
      if (/^(on|base$)/i.test(attr.localName)) return;
      if (attr.localName === "href" && !attr.value.startsWith("#")) return;
      // Permit paint servers in this drawing (gradients, clips) but no external resources.
      const value = attr.value.replace(/url\(\s*['"]?#[\w.:-]+['"]?\s*\)/gi, "");
      if (/url\s*\(|@import|\\|\/\*/i.test(value)) return;
    }
  }
  const box = svg.getAttribute("viewBox")?.trim().split(/[\s,]+/).map(Number);
  for (const [index, name] of ["width", "height"].entries()) {
    const attr = svg.getAttribute(name);
    const length = attr && /^\d+(\.\d+)?(px)?$/.test(attr) ? parseFloat(attr) : box?.[index + 2];
    if (!length || !Number.isFinite(length) || length <= 0 || length > 16384) return;
    svg.setAttribute(name, String(length));
  }
  if (Number(svg.getAttribute("width")) * Number(svg.getAttribute("height")) > 24_000_000) return;
  return new Blob([new XMLSerializer().serializeToString(svg)], { type: "image/svg+xml" });
}
