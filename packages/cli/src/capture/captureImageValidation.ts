import { DOMParser } from "@hyperframes/parsers/linkedom";
import { parse, walk } from "css-tree";
import { type DefaultTreeAdapterMap, parseFragment } from "parse5";
import { loadSharp } from "../utils/optionalPackages.js";

const SVG_ELEMENTS = new Set(
  "svg g defs title desc metadata path rect circle ellipse line polyline polygon text tspan textPath use symbol image clipPath mask pattern marker linearGradient radialGradient stop filter feBlend feColorMatrix feComponentTransfer feComposite feConvolveMatrix feDiffuseLighting feDisplacementMap feDistantLight feDropShadow feFlood feFuncA feFuncB feFuncG feFuncR feGaussianBlur feImage feMerge feMergeNode feMorphology feOffset fePointLight feSpecularLighting feSpotLight feTile feTurbulence style"
    .toLowerCase()
    .split(" "),
);

function localImageReference(value: string, embedded: Set<string>): boolean {
  const ref = value.trim();
  if (ref.startsWith("#")) return true;
  if (!/^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=\s]+$/i.test(ref)) return false;
  embedded.add(ref);
  return true;
}

function passiveCss(
  source: string,
  context: "stylesheet" | "declarationList" | "value",
  embedded: Set<string>,
): boolean {
  // Escapes can disguise fetch-bearing tokens; keep the accepted spelling unambiguous.
  if (source.includes("\\")) return false;
  let safe = true;
  try {
    walk(parse(source, { context, parseCustomProperty: true }), (node) => {
      if (node.type === "Raw") safe = false;
      if (
        node.type === "Function" &&
        ["image", "image-set", "-webkit-image-set", "src", "paint"].includes(
          node.name.toLowerCase(),
        )
      )
        safe = false;
      if (node.type === "Url" && !localImageReference(node.value, embedded)) safe = false;
      if (
        node.type === "Atrule" &&
        !["media", "supports", "keyframes"].includes(node.name.toLowerCase())
      )
        safe = false;
    });
    return safe;
  } catch {
    return false;
  }
}

type PageNode = DefaultTreeAdapterMap["childNode"];
type PageElement = DefaultTreeAdapterMap["element"];
type BesideRoot = "comments" | "nothing";

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const MAX_SVG_ELEMENTS = 10000;

function passiveSvgElement(
  name: string,
  attributes: Array<[string, string]>,
  text: () => string,
  embedded: Set<string>,
): boolean {
  if (!SVG_ELEMENTS.has(name.toLowerCase())) return false;
  if (name === "style" && !passiveCss(text(), "stylesheet", embedded)) return false;
  return attributes.every(([attribute, value]) =>
    passiveSvgAttribute(attribute.toLowerCase(), value, embedded),
  );
}

function isPageElement(node: PageNode): node is PageElement {
  return "tagName" in node;
}

function pageText(element: PageElement): string {
  return element.childNodes.map((node) => ("value" in node ? node.value : "")).join("");
}

function pageElements(root: PageElement): PageElement[] {
  const elements = [root];
  for (let i = 0; i < elements.length && elements.length <= MAX_SVG_ELEMENTS; i++)
    elements.push(...elements[i]!.childNodes.filter(isPageElement));
  return elements;
}

function allowedBesideRoot(node: PageNode, besideRoot: BesideRoot): boolean {
  if (node.nodeName === "#text") return "value" in node && node.value.trim() === "";
  return besideRoot === "comments" && node.nodeName === "#comment";
}

/** The same text as a page reads it once it is pasted into HTML, where it must still be only the drawing. */
function passiveSvgInPage(source: string, embedded: Set<string>, besideRoot: BesideRoot): boolean {
  const top = parseFragment(source).childNodes;
  const roots = top.filter(isPageElement);
  const root = roots[0];
  if (roots.length !== 1 || !root || root.tagName !== "svg") return false;
  if (!top.every((node) => node === root || allowedBesideRoot(node, besideRoot))) return false;
  const elements = pageElements(root);
  if (elements.length > MAX_SVG_ELEMENTS) return false;
  return elements.every(
    (element) =>
      element.namespaceURI === SVG_NAMESPACE &&
      passiveSvgElement(
        element.tagName,
        element.attrs.map((attr) => [
          attr.prefix ? `${attr.prefix}:${attr.name}` : attr.name,
          attr.value,
        ]),
        () => pageText(element),
        embedded,
      ),
  );
}

/** Accept passive SVG without reserializing it or losing theme-dependent paint. */
function passiveSvg(
  bytes: Buffer,
  embedded: Set<string>,
  besideRoot: BesideRoot = "comments",
): boolean {
  const source = bytes.toString("utf8");
  if (/<!DOCTYPE|<!ENTITY|<\?xml-stylesheet/i.test(source)) return false;
  const document = new DOMParser().parseFromString(source, "image/svg+xml");
  const root = document.documentElement;
  if (root?.localName !== "svg") return false;
  const elements = [root, ...Array.from(root.querySelectorAll("*"))];
  if (elements.length > MAX_SVG_ELEMENTS) return false;
  const passive = elements.every((element) =>
    passiveSvgElement(
      element.localName,
      element
        .getAttributeNames()
        .map((attribute: string) => [attribute, element.getAttribute(attribute) ?? ""]),
      () => element.textContent ?? "",
      embedded,
    ),
  );
  return passive && passiveSvgInPage(source, embedded, besideRoot);
}

export function passiveInlineSvg(markup: string): boolean {
  return passiveSvg(Buffer.from(markup, "utf8"), new Set(), "nothing");
}

function passiveSvgAttribute(name: string, value: string, embedded: Set<string>): boolean {
  if (name.startsWith("on") || name === "xml:base") return false;
  if (/^data-(?:hf-original-)?composition-/.test(name)) return false;
  if (["href", "xlink:href", "src"].includes(name)) return localImageReference(value, embedded);
  if (/:(?:href|src)$/.test(name)) return false;
  if (name === "style") return passiveCss(value, "declarationList", embedded);
  return !/url\s*\(|\\/i.test(value) || passiveCss(value, "value", embedded);
}

async function validIco(bytes: Buffer): Promise<boolean> {
  if (bytes.length < 22 || bytes.readUInt32LE(0) !== 0x00010000) return false;
  const count = bytes.readUInt16LE(4);
  if (count === 0 || count > 256 || 6 + count * 16 > bytes.length) return false;
  for (let i = 0; i < count; i++) {
    const size = bytes.readUInt32LE(6 + i * 16 + 8);
    const offset = bytes.readUInt32LE(6 + i * 16 + 12);
    if (!validIconEntry(size, offset, 6 + count * 16, bytes.length)) return false;
    if (!(await validIconImage(bytes.subarray(offset, offset + size)))) return false;
  }
  return true;
}

function validIconEntry(
  size: number,
  offset: number,
  directoryEnd: number,
  length: number,
): boolean {
  return size >= 40 && offset >= directoryEnd && size <= length - offset;
}

async function validIconImage(bytes: Buffer): Promise<boolean> {
  const png = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (!png) return validIconBitmap(bytes);
  const sharp = await loadSharp("website capture");
  try {
    await sharp(bytes, { limitInputPixels: 65536 }).resize(1, 1).raw().toBuffer();
    return true;
  } catch {
    return false;
  }
}

function validIconBitmap(bytes: Buffer): boolean {
  const dibSize = bytes.readUInt32LE(0);
  if (![40, 108, 124].includes(dibSize) || bytes.length < dibSize) return false;
  const width = bytes.readInt32LE(4);
  const height = bytes.readInt32LE(8);
  const bits = bytes.readUInt16LE(14);
  if (!validIconDimensions(width, height)) return false;
  if (bytes.readUInt16LE(12) !== 1 || ![1, 4, 8, 16, 24, 32].includes(bits)) return false;
  if (bytes.readUInt32LE(16) !== 0) return false;
  const pixels = Math.ceil((width * bits) / 32) * 4 * (height / 2);
  const palette = bits <= 8 ? 4 * (1 << bits) : 0;
  return dibSize + palette + pixels <= bytes.length;
}

function validIconDimensions(width: number, height: number): boolean {
  return width > 0 && width <= 256 && height > 0 && height <= 512 && height % 2 === 0;
}

/** Choose a canonical image extension from the content, never a remote URL suffix. */
export async function captureImageExtension(bytes: Buffer): Promise<string | null> {
  if (await validIco(bytes)) return ".ico";
  const sharp = await loadSharp("website capture");
  try {
    const embedded = new Set<string>();
    // Reject active XML before passing it to an image decoder.
    if (/^\s*</.test(bytes.toString("utf8", 0, 256)) && !passiveSvg(bytes, embedded)) return null;
    const image = sharp(bytes, { limitInputPixels: 40_000_000 });
    const metadata = await image.metadata();
    if (metadata.format === "svg") {
      if (!passiveSvg(bytes, embedded) || !(await validEmbeddedImages(embedded))) return null;
      return ".svg";
    }
    const extensions: Record<string, string> = {
      jpeg: ".jpg",
      png: ".png",
      webp: ".webp",
      gif: ".gif",
      avif: ".avif",
      heif: metadata.compression === "av1" ? ".avif" : ".heic",
      tiff: ".tiff",
    };
    const extension = metadata.format && extensions[metadata.format];
    if (!extension) return null;
    await image.resize(1, 1).raw().toBuffer();
    return extension;
  } catch {
    return null;
  }
}

async function validEmbeddedImages(references: Set<string>): Promise<boolean> {
  const sharp = await loadSharp("website capture");
  let remainingBytes = 10 * 1024 * 1024;
  let remainingPixels = 40_000_000;
  for (const reference of references) {
    const comma = reference.indexOf(",");
    const type = reference.slice(11, reference.indexOf(";")).toLowerCase();
    const encoded = reference.slice(comma + 1).replace(/\s/g, "");
    if (encoded.length > Math.ceil(remainingBytes / 3) * 4) return false;
    const bytes = Buffer.from(encoded, "base64");
    remainingBytes -= bytes.length;
    if (remainingBytes < 0) return false;
    const image = sharp(bytes, { limitInputPixels: remainingPixels });
    const metadata = await image.metadata();
    if (metadata.format !== type || !metadata.width || !metadata.height) return false;
    const pixels = metadata.width * metadata.height * (metadata.pages ?? 1);
    remainingPixels -= pixels;
    if (remainingPixels < 0) return false;
    await image.resize(1, 1).raw().toBuffer();
  }
  return true;
}
