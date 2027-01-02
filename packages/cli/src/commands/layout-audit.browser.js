(function () {
  const IGNORE_TAGS = new Set(["SCRIPT", "STYLE", "TEMPLATE", "NOSCRIPT", "META", "LINK"]);

  function toRect(rect) {
    return {
      left: round(rect.left),
      top: round(rect.top),
      right: round(rect.right),
      bottom: round(rect.bottom),
      width: round(rect.width),
      height: round(rect.height),
    };
  }

  function rectFromOrigin(left, top, width, height) {
    return {
      left: round(left),
      top: round(top),
      right: round(left + width),
      bottom: round(top + height),
      width: round(width),
      height: round(height),
    };
  }

  function round(value) {
    return Math.round(value * 100) / 100;
  }

  function horizontalOverflow(subject, container, tolerance) {
    if (subject.width <= container.width + tolerance) return null;
    const overflow = overflowFor(subject, container, tolerance);
    if (!overflow) return null;
    const horizontal = {};
    if (overflow.left != null) horizontal.left = overflow.left;
    if (overflow.right != null) horizontal.right = overflow.right;
    return Object.keys(horizontal).length > 0 ? horizontal : null;
  }

  function overflowFor(subject, container, tolerance, vTolerance) {
    // Horizontal axis uses `tolerance`; vertical axis uses `vTolerance` (defaults to the same).
    // A separate vertical tolerance lets text overflow checks absorb glyph ink that exceeds a
    // snug line-height — see textOverflowIssues.
    if (vTolerance == null) vTolerance = tolerance;
    const overflow = {};
    if (subject.left < container.left - tolerance)
      overflow.left = round(container.left - subject.left);
    if (subject.right > container.right + tolerance)
      overflow.right = round(subject.right - container.right);
    if (subject.top < container.top - vTolerance) overflow.top = round(container.top - subject.top);
    if (subject.bottom > container.bottom + vTolerance)
      overflow.bottom = round(subject.bottom - container.bottom);
    return Object.keys(overflow).length > 0 ? overflow : null;
  }

  function escapeCss(value) {
    if (window.CSS && typeof window.CSS.escape === "function") return window.CSS.escape(value);
    return value.replace(/[^a-zA-Z0-9_-]/g, "\\$&");
  }

  // Hex escapes keep the value inert where the selector is later written into a style element.
  function escapeAttr(value) {
    return value
      .replace(/[\\"]/g, "\\$&")
      .replace(
        /[^\x20-\x7e\u0080-\uffff]|[<>{}]/g,
        (char) => `\\${char.charCodeAt(0).toString(16)} `,
      );
  }

  function matchCount(selector) {
    try {
      return document.querySelectorAll(selector).length;
    } catch {
      return 0;
    }
  }

  function selectorFor(element) {
    if (element.id) return `#${escapeCss(element.id)}`;
    const dataName =
      element.getAttribute("data-layout-name") ||
      element.getAttribute("data-composition-id") ||
      element.getAttribute("data-start");
    if (dataName) {
      const attr = element.hasAttribute("data-layout-name")
        ? "data-layout-name"
        : element.hasAttribute("data-composition-id")
          ? "data-composition-id"
          : "data-start";
      const attrSelector = `[${attr}="${escapeAttr(dataName)}"]`;
      if (matchCount(attrSelector) === 1) return attrSelector;
      return `${escapeCss(element.tagName.toLowerCase())}${attrSelector}`;
    }
    const classes = Array.from(element.classList).slice(0, 2);
    if (classes.length > 0) {
      return `${escapeCss(element.tagName.toLowerCase())}.${classes.map(escapeCss).join(".")}`;
    }
    const parent = element.parentElement;
    if (!parent) return escapeCss(element.tagName.toLowerCase());
    const siblings = Array.from(parent.children).filter(
      (child) => child.tagName === element.tagName,
    );
    const index = siblings.indexOf(element) + 1;
    return `${selectorFor(parent)} > ${escapeCss(element.tagName.toLowerCase())}:nth-of-type(${index})`;
  }

  function uniqueSelectorFor(subject) {
    const element = authoredElement(subject);
    const preferred = selectorFor(element);
    if (matchCount(preferred) === 1) return preferred;
    const parent = element.parentElement;
    if (!parent) return preferred;
    const siblings = Array.from(parent.children).filter(
      (child) => child.tagName === element.tagName,
    );
    const index = siblings.indexOf(element) + 1;
    return `${uniqueSelectorFor(parent)} > ${escapeCss(element.tagName.toLowerCase())}:nth-of-type(${index})`;
  }

  // Color grading paints an <img>/<video> into a canvas the runtime inserts right after it; that canvas answers
  // to the element the author wrote. ponytail: render-frame siblings sit between them only in render, not check.
  const GRADED_STAND_IN = "[data-hf-color-grading-canvas]";
  function authoredElement(element) {
    return (element.matches(GRADED_STAND_IN) && element.previousElementSibling) || element;
  }

  function hasIgnoreFlag(element) {
    return !!authoredElement(element).closest("[data-layout-ignore], [data-layout-check='ignore']");
  }

  function hasAllowOverflowFlag(element) {
    return !!authoredElement(element).closest("[data-layout-allow-overflow]");
  }

  function hasAllowCaptionZoneFlag(element) {
    return !!authoredElement(element).closest("[data-layout-allow-caption-zone]");
  }

  function hasAllowSafeZoneFlag(element) {
    return !!authoredElement(element).closest("[data-layout-allow-safe-zone]");
  }

  function hasTextClipOptOut(element) {
    return (
      hasAllowOverflowFlag(element) || authoredElement(element).hasAttribute("data-layout-bleed")
    );
  }

  function opacityChain(element) {
    let opacity = 1;
    for (let current = element; current; current = current.parentElement) {
      const parsed = Number.parseFloat(getComputedStyle(current).opacity || "1");
      if (Number.isFinite(parsed)) opacity *= parsed;
    }
    return opacity;
  }

  function hasOpacityBelow(element, floor) {
    for (let current = element; current; current = current.parentElement) {
      const parsed = Number.parseFloat(getComputedStyle(current).opacity || "1");
      if (Number.isFinite(parsed) && parsed < floor) return true;
    }
    return false;
  }

  // A clip-path can shrink an element's painted region to nothing (e.g. a
  // typewriter span pre-reveal at `inset(0 100% 0 0)`, or `circle(0px)`) while
  // its layout box, opacity, visibility and display all still read as present.
  // Such an element paints zero pixels, so flagging it for overlap/occlusion is
  // a false positive. clip-path also drives hit-testing, so an element clipped
  // to nothing is unreachable by elementFromPoint anywhere in its box; only run
  // the probe when a clip-path is actually in effect (self or ancestor) to avoid
  // mistaking a genuinely-occluded element for a clipped one.
  function hasClipPath(element) {
    for (let current = element; current; current = current.parentElement) {
      const clip = getComputedStyle(current).clipPath;
      if (clip && clip !== "none") return true;
    }
    return false;
  }

  const CLIP_PROBE_COLS = [0.05, 0.25, 0.5, 0.75, 0.95];
  const CLIP_PROBE_ROWS = [0.25, 0.5, 0.75];

  function paintsAnyProbePoint(element, rect) {
    // Probe resolution intentionally treats edge strips narrower than the
    // nearest probe point as clipped away. Use elementsFromPoint when available
    // so transparent overlays above a revealed clip-path element do not hide it.
    for (const fx of CLIP_PROBE_COLS) {
      for (const fy of CLIP_PROBE_ROWS) {
        const x = rect.left + rect.width * fx;
        const y = rect.top + rect.height * fy;
        const hits =
          typeof document.elementsFromPoint === "function"
            ? document.elementsFromPoint(x, y)
            : [document.elementFromPoint(x, y)];
        if (hits.some((hit) => hit === element || element.contains(hit))) return true;
      }
    }
    return false;
  }

  function isClippedAway(element) {
    if (typeof document.elementFromPoint !== "function") return false;
    if (!hasClipPath(element)) return false;
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0.5 || rect.height <= 0.5) return false;
    return !paintsAnyProbePoint(element, rect);
  }

  function isVisibleElement(element, opacityFloor, probeClipPath) {
    if (IGNORE_TAGS.has(element.tagName)) return false;
    if (hasIgnoreFlag(element)) return false;
    if (typeof element.checkVisibility === "function") {
      // Without a floor the plain call still drops content the page does not render, such as a closed <details>.
      const options =
        opacityFloor != null
          ? { opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true }
          : {};
      if (!element.checkVisibility(options)) return false;
    }
    const style = getComputedStyle(element);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      style.visibility === "collapse"
    ) {
      return false;
    }
    if (
      opacityFloor == null ? opacityChain(element) < 0.2 : hasOpacityBelow(element, opacityFloor)
    ) {
      return false;
    }
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0.5 || rect.height <= 0.5) return false;
    return probeClipPath === false || !isClippedAway(element);
  }

  function directTextNodes(element) {
    return Array.from(element.childNodes).filter((node) => node.nodeType === 3);
  }

  function ownText(element) {
    let text = "";
    let gap = false;
    for (const node of Array.from(element.childNodes)) {
      if (node.nodeType === 3) {
        const value = node.textContent || "";
        if (gap && /\S/.test(value)) text += " ";
        gap = gap && !/\S/.test(value);
        text += value;
      } else if (node.nodeType === 1 && !gap && /\S/.test(text) && breaksLine(node)) {
        gap = true;
      }
    }
    return text;
  }

  function breaksLine(element) {
    if (element.tagName === "BR") return true;
    const style = getComputedStyle(element);
    if (style.display === "none" || style.position === "absolute" || style.position === "fixed")
      return false;
    return style.cssFloat === "none" && !/^(inline|ruby|math|contents)/.test(style.display);
  }

  function textContentFor(element, ownTextOnly) {
    const content = ownTextOnly ? ownText(element) : element.innerText || element.textContent || "";
    return content.replace(/\s+/g, " ").trim();
  }

  function hasOwnTextCandidate(element, directOnly) {
    const text = textContentFor(element, directOnly);
    if (!text) return false;
    if (directOnly) return true;
    // Aggregate text may come exclusively from descendants (including hidden
    // captions). The container itself does not paint that text and must not be
    // audited as though it did.
    return textContentFor(element, true).length > 0;
  }

  function textClientRects(element, directOnly) {
    const subjects = directOnly ? directTextNodes(element) : [element];
    const rects = [];
    for (const subject of subjects) {
      const range = document.createRange();
      range.selectNodeContents(subject);
      rects.push(
        ...Array.from(range.getClientRects()).filter(
          (rect) => rect.width > 0.5 && rect.height > 0.5,
        ),
      );
      range.detach();
    }
    return rects;
  }

  function unionRects(rects) {
    if (rects.length === 0) return null;
    const union = rects.reduce(
      (acc, rect) => ({
        left: Math.min(acc.left, rect.left),
        top: Math.min(acc.top, rect.top),
        right: Math.max(acc.right, rect.right),
        bottom: Math.max(acc.bottom, rect.bottom),
      }),
      {
        left: Number.POSITIVE_INFINITY,
        top: Number.POSITIVE_INFINITY,
        right: Number.NEGATIVE_INFINITY,
        bottom: Number.NEGATIVE_INFINITY,
      },
    );
    return toRect({
      ...union,
      width: union.right - union.left,
      height: union.bottom - union.top,
    });
  }

  function cropRect(rect, region) {
    const left = Math.max(rect.left, region.left);
    const right = Math.min(rect.right, region.right);
    const top = Math.max(rect.top, region.top);
    const bottom = Math.min(rect.bottom, region.bottom);
    if (right - left <= 0.5 || bottom - top <= 0.5) return null;
    return toRect({ left, right, top, bottom, width: right - left, height: bottom - top });
  }

  function overflowRegion(ancestor, style) {
    const clipX = clipsOverflowValue(style.overflowX || style.overflow);
    const clipY = clipsOverflowValue(style.overflowY || style.overflow);
    if (!clipX && !clipY) return null;
    const box = ancestor.getBoundingClientRect();
    return {
      left: clipX ? box.left : -Infinity,
      right: clipX ? box.right : Infinity,
      top: clipY ? box.top : -Infinity,
      bottom: clipY ? box.bottom : Infinity,
    };
  }

  function visibleTextClientRects(element, directOnly) {
    // Range rects stay geometrically present outside an overflow clip, a clip-path or a mask.
    // Reduce them in viewport coordinates so overlap measures only paintable text.
    return cropToPainted(element, textClientRects(element, directOnly).map(toRect));
  }

  function establishesFixedContainingBlock(style) {
    const hasProp = (value) => Boolean(value) && value !== "none";
    if (
      hasProp(style.transform) ||
      hasProp(style.translate) ||
      hasProp(style.rotate) ||
      hasProp(style.scale) ||
      hasProp(style.perspective) ||
      hasProp(style.filter) ||
      hasProp(style.backdropFilter || style.webkitBackdropFilter)
    ) {
      return true;
    }
    if (/\b(paint|layout|strict|content)\b/.test(style.contain || "")) return true;
    if (
      /\b(transform|translate|rotate|scale|perspective|filter|backdrop-filter)\b/.test(
        style.willChange || "",
      )
    ) {
      return true;
    }
    return style.containerType === "size" || style.containerType === "inline-size";
  }

  function containingBlockOf(element, style) {
    const pos = style.position;
    let anc = element.parentElement;
    if (pos !== "absolute" && pos !== "fixed") return anc;
    while (anc && anc !== document.documentElement) {
      const acs = getComputedStyle(anc);
      if (pos === "absolute" && acs.position && acs.position !== "static") return anc;
      if (establishesFixedContainingBlock(acs)) return anc;
      anc = anc.parentElement;
    }
    return null;
  }

  function overflowClippingAncestors(element) {
    const ancestors = new Set();
    let cur = element;
    while (cur) {
      const cb = containingBlockOf(cur, getComputedStyle(cur));
      if (!cb) break;
      ancestors.add(cb);
      cur = cb;
    }
    return ancestors;
  }

  function cropToPainted(element, rects) {
    const overflowClippers = overflowClippingAncestors(element);
    for (let node = element; node && rects.length > 0; node = node.parentElement) {
      const style = getComputedStyle(node);
      const regions = [
        overflowClippers.has(node) ? overflowRegion(node, style) : null,
        clipPathRegion(node, style),
        maskRegion(node, style),
      ].filter(Boolean);
      for (const region of regions) {
        rects = rects.map((rect) => cropRect(rect, region)).filter(Boolean);
      }
    }
    return rects;
  }

  // Lengths in a clip-path or a gradient resolve against the border box; a scale transform scales them.
  function lengthIn(value, size, scale) {
    const text = String(value).trim();
    const number = Number.parseFloat(text);
    if (!Number.isFinite(number)) return Number.NaN;
    if (text.endsWith("%")) return (size * number) / 100;
    return text.endsWith("px") || number === 0 ? number * scale : Number.NaN;
  }

  function boxFrame(node) {
    const box = node.getBoundingClientRect();
    const scale = node.offsetWidth > 0 ? box.width / node.offsetWidth : 1;
    return { box, scale };
  }

  function insideParens(value, name) {
    const match = new RegExp(`^${name}\\((.*)\\)$`).exec(value.trim());
    return match ? match[1] : null;
  }

  function topLevelSplit(text, separator) {
    const parts = [];
    let depth = 0;
    let start = 0;
    for (let index = 0; index < text.length; index++) {
      const char = text[index];
      if (char === "(") depth++;
      else if (char === ")") depth--;
      else if (depth === 0 && char === separator) {
        parts.push(text.slice(start, index).trim());
        start = index + 1;
      }
    }
    parts.push(text.slice(start).trim());
    return parts.filter((part) => part.length > 0);
  }

  function ellipseRegion(center, radii) {
    return {
      left: center.x - radii.x,
      right: center.x + radii.x,
      top: center.y - radii.y,
      bottom: center.y + radii.y,
    };
  }

  function centerAt(position, frame) {
    const [x = "50%", y = "50%"] = position ? position.trim().split(/\s+/) : [];
    const { box, scale } = frame;
    return {
      x: box.left + lengthIn(x === "center" ? "50%" : x, box.width, scale),
      y: box.top + lengthIn(y === "center" ? "50%" : y, box.height, scale),
    };
  }

  // The bounds a clip-path lets paint, or null when its shape is not one read here (painting is then assumed).
  function clipPathRegion(node, style) {
    const value = style.clipPath;
    if (!value || value === "none") return null;
    const frame = boxFrame(node);
    const { box, scale } = frame;
    const inset = insideParens(value, "inset");
    if (inset !== null) {
      const sides = inset
        .split(/\s+round\s+/)[0]
        .trim()
        .split(/\s+/);
      const [top, right = top, bottom = top, left = right] = sides;
      const region = {
        top: box.top + lengthIn(top, box.height, scale),
        right: box.right - lengthIn(right, box.width, scale),
        bottom: box.bottom - lengthIn(bottom, box.height, scale),
        left: box.left + lengthIn(left, box.width, scale),
      };
      return Object.values(region).every(Number.isFinite) ? region : null;
    }
    const polygon = insideParens(value, "polygon");
    if (polygon !== null) {
      const points = topLevelSplit(polygon, ",")
        .filter((point) => !/^(nonzero|evenodd)$/.test(point))
        .map((point) => {
          const [x, y] = point.split(/\s+/);
          return {
            x: box.left + lengthIn(x, box.width, scale),
            y: box.top + lengthIn(y, box.height, scale),
          };
        });
      if (points.length === 0 || !points.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y)))
        return null;
      const xs = points.map((p) => p.x);
      const ys = points.map((p) => p.y);
      return {
        left: Math.min(...xs),
        right: Math.max(...xs),
        top: Math.min(...ys),
        bottom: Math.max(...ys),
      };
    }
    for (const shape of ["circle", "ellipse"]) {
      const args = insideParens(value, shape);
      if (args === null) continue;
      const [size, position] = args.split(/\s+at\s+/);
      const lengths = size.trim().split(/\s+/);
      const rx = lengthIn(lengths[0], box.width, scale);
      const ry =
        shape === "circle"
          ? lengthIn(lengths[0], box.width, scale)
          : lengthIn(lengths[1], box.height, scale);
      const center = centerAt(position, frame);
      return [rx, ry, center.x, center.y].every(Number.isFinite)
        ? ellipseRegion(center, { x: rx, y: ry })
        : null;
    }
    return null;
  }

  const MASK_PAINT_ALPHA = 0.35;
  // Every colour function a computed style or gradient can hold; colorAlpha reads its alpha.
  const COLOR_FN = "(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\\([^()]*\\)";
  let colorProbe;

  function colorAlphaOf(color) {
    colorProbe = colorProbe || document.createElement("canvas").getContext("2d");
    colorProbe.fillStyle = "#000";
    colorProbe.fillStyle = color;
    return colorAlpha(colorProbe.fillStyle);
  }

  // Gradient stops as [offset 0-1, alpha]; missing offsets are spread evenly, as the browser does.
  function gradientStops(parts, length, scale) {
    const stops = [];
    for (const part of parts) {
      const match = /^((?:[a-z-]+\([^)]*\))|#[0-9a-f]+|[a-z]+)\s*(.*)$/i.exec(part);
      if (!match) return null;
      const alpha = colorAlphaOf(match[1]);
      const offsets = match[2].trim() ? match[2].trim().split(/\s+/) : [null];
      for (const offset of offsets) {
        const at = offset === null ? null : lengthIn(offset, length, scale) / length;
        if (at !== null && !Number.isFinite(at)) return null;
        stops.push({ at, alpha });
      }
    }
    if (stops.length === 0) return null;
    if (stops[0].at === null) stops[0].at = 0;
    if (stops.at(-1).at === null) stops.at(-1).at = 1;
    for (let index = 1; index < stops.length; index++) {
      if (stops[index].at === null) {
        let next = index;
        while (stops[next].at === null) next++;
        const from = stops[index - 1].at;
        const step = (stops[next].at - from) / (next - index + 1);
        for (let fill = index; fill < next; fill++)
          stops[fill].at = from + step * (fill - index + 1);
      }
      stops[index].at = Math.max(stops[index].at, stops[index - 1].at);
    }
    return stops;
  }

  // The first and last offsets (0-1) at which the gradient paints at least MASK_PAINT_ALPHA.
  function paintedSpan(stops) {
    let first = Number.POSITIVE_INFINITY;
    let last = Number.NEGATIVE_INFINITY;
    const mark = (at) => {
      first = Math.min(first, at);
      last = Math.max(last, at);
    };
    if (stops[0].alpha >= MASK_PAINT_ALPHA) mark(Math.min(0, stops[0].at));
    if (stops.at(-1).alpha >= MASK_PAINT_ALPHA) mark(Math.max(1, stops.at(-1).at));
    for (let index = 0; index < stops.length; index++) {
      const stop = stops[index];
      if (stop.alpha >= MASK_PAINT_ALPHA) mark(stop.at);
      const next = stops[index + 1];
      if (!next || stop.alpha >= MASK_PAINT_ALPHA === next.alpha >= MASK_PAINT_ALPHA) continue;
      const share = (MASK_PAINT_ALPHA - stop.alpha) / (next.alpha - stop.alpha);
      mark(stop.at + (next.at - stop.at) * share);
    }
    return first <= last ? { first, last } : { first: 0, last: 0 };
  }

  const LINEAR_AXES = {
    "to bottom": "down",
    "180deg": "down",
    "to top": "up",
    "0deg": "up",
    "to right": "right",
    "90deg": "right",
    "to left": "left",
    "270deg": "left",
  };

  function linearMaskRegion(args, frame) {
    const parts = topLevelSplit(args, ",");
    const lead = parts[0];
    const named = /^(to |-?[\d.]+(deg|turn|rad|grad))/.test(lead);
    const axis = named ? LINEAR_AXES[lead.replace(/\s+/g, " ")] : "down";
    if (!axis) return null;
    const { box, scale } = frame;
    const vertical = axis === "down" || axis === "up";
    const length = vertical ? box.height : box.width;
    const stops = gradientStops(named ? parts.slice(1) : parts, length / scale, 1);
    if (!stops) return null;
    const { first, last } = paintedSpan(stops);
    const [from, to] = axis === "up" || axis === "left" ? [1 - last, 1 - first] : [first, last];
    return vertical
      ? {
          left: -Infinity,
          right: Infinity,
          top: box.top + from * length,
          bottom: box.top + to * length,
        }
      : {
          top: -Infinity,
          bottom: Infinity,
          left: box.left + from * length,
          right: box.left + to * length,
        };
  }

  function radialMaskRegion(args, frame) {
    const parts = topLevelSplit(args, ",");
    const [size, position] = parts[0].split(/\s+at\s+/);
    const lengths = size
      .replace(/\b(ellipse|circle)\b/g, "")
      .trim()
      .split(/\s+/);
    const { box, scale } = frame;
    const rx = lengthIn(lengths[0], box.width, scale);
    const ry = lengths.length > 1 ? lengthIn(lengths[1], box.height, scale) : rx;
    const center = centerAt(position, frame);
    if (![rx, ry, center.x, center.y].every(Number.isFinite) || rx <= 0 || ry <= 0) return null;
    const stops = gradientStops(parts.slice(1), rx / scale, 1);
    if (!stops || stops.at(-1).alpha >= MASK_PAINT_ALPHA) return null;
    const { last } = paintedSpan(stops);
    return ellipseRegion(center, { x: rx * last, y: ry * last });
  }

  // The bounds a single-layer gradient mask paints, or null when the mask is not read here (painting is then assumed).
  function maskRegion(node, style) {
    const value = style.maskImage || style.webkitMaskImage;
    if (!value || value === "none" || topLevelSplit(value, ",").length !== 1) return null;
    const size = style.maskSize || style.webkitMaskSize || "auto";
    if (size !== "auto" && size !== "auto auto") return null;
    const position = (style.maskPosition || style.webkitMaskPosition || "0% 0%").trim();
    if (!/^0(%|px)? 0(%|px)?$/.test(position)) return null;
    if ((style.maskOrigin || style.webkitMaskOrigin || "border-box") !== "border-box") return null;
    const frame = boxFrame(node);
    const linear = insideParens(value, "linear-gradient");
    if (linear !== null) return linearMaskRegion(linear, frame);
    const radial = insideParens(value, "radial-gradient");
    return radial !== null ? radialMaskRegion(radial, frame) : null;
  }

  function textRectFor(element, directOnly) {
    return unionRects(textClientRects(element, directOnly));
  }

  function parsePx(value) {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function hasMeaningfulBoxStyle(style) {
    return (
      parsePx(style.paddingTop) +
        parsePx(style.paddingRight) +
        parsePx(style.paddingBottom) +
        parsePx(style.paddingLeft) +
        parsePx(style.borderTopWidth) +
        parsePx(style.borderRightWidth) +
        parsePx(style.borderBottomWidth) +
        parsePx(style.borderLeftWidth) +
        parsePx(style.borderTopLeftRadius) +
        parsePx(style.borderTopRightRadius) +
        parsePx(style.borderBottomRightRadius) +
        parsePx(style.borderBottomLeftRadius) >
      0
    );
  }

  function hasPaint(style) {
    const backgroundColor = style.backgroundColor || "";
    const hasBackground = !isTransparentColor(backgroundColor);
    const hasImage = style.backgroundImage && style.backgroundImage !== "none";
    const hasBorder =
      parsePx(style.borderTopWidth) +
        parsePx(style.borderRightWidth) +
        parsePx(style.borderBottomWidth) +
        parsePx(style.borderLeftWidth) >
      0;
    const hasRadius =
      parsePx(style.borderTopLeftRadius) +
        parsePx(style.borderTopRightRadius) +
        parsePx(style.borderBottomRightRadius) +
        parsePx(style.borderBottomLeftRadius) >
      0;
    return hasBackground || hasImage || hasBorder || hasRadius;
  }

  function clipsOverflowValue(value) {
    return value && value !== "visible" && value !== "clip visible";
  }

  function clipsOverflow(style) {
    return [style.overflowX, style.overflowY, style.overflow].some((value) =>
      clipsOverflowValue(value),
    );
  }

  function rootRectFor(root) {
    const measured = toRect(root.getBoundingClientRect());
    const authoredWidth = Number.parseFloat(root.getAttribute("data-width") || "");
    const authoredHeight = Number.parseFloat(root.getAttribute("data-height") || "");
    const hasAuthoredSize =
      Number.isFinite(authoredWidth) &&
      authoredWidth > 0 &&
      Number.isFinite(authoredHeight) &&
      authoredHeight > 0;

    if (!hasAuthoredSize) return measured;
    if (measured.width > 0.5 && measured.height > 0.5) return measured;
    return rectFromOrigin(measured.left, measured.top, authoredWidth, authoredHeight);
  }

  function isConstraintCandidate(element, root, rootRect) {
    if (element === root) return true;
    const style = getComputedStyle(element);
    if (clipsOverflow(style)) return true;
    if (element.hasAttribute("data-layout-boundary")) return true;
    if (!hasPaint(style)) return false;
    if (!hasMeaningfulBoxStyle(style)) return false;
    const rect = element.getBoundingClientRect();
    const rootArea = rootRect.width * rootRect.height;
    const area = rect.width * rect.height;
    return area > 0 && area < rootArea * 0.95;
  }

  function nearestConstraint(element, root, rootRect) {
    for (
      let current = element;
      current && current !== document.body;
      current = current.parentElement
    ) {
      if (!isVisibleElement(current)) continue;
      if (isConstraintCandidate(current, root, rootRect)) return current;
      if (current === root) return current;
    }
    return root;
  }

  function formatPx(value) {
    return `${Math.round(value)}px`;
  }

  function maxOverflow(overflow) {
    return Math.max(...Object.values(overflow).filter((value) => typeof value === "number"));
  }

  function textOverflowFixHint(textRect, containerRect, overflow, fontSize, targetName) {
    const horizontalOverflow = (overflow.left || 0) + (overflow.right || 0);
    const verticalOverflow = (overflow.top || 0) + (overflow.bottom || 0);
    const neededWidth = containerRect.width + horizontalOverflow;
    const neededHeight = containerRect.height + verticalOverflow;
    const widthRatio = containerRect.width > 0 ? containerRect.width / textRect.width : 0;
    const heightRatio = containerRect.height > 0 ? containerRect.height / textRect.height : 0;
    const limitingRatio = Math.min(
      widthRatio > 0 ? widthRatio : Number.POSITIVE_INFINITY,
      heightRatio > 0 ? heightRatio : Number.POSITIVE_INFINITY,
    );
    const shrinkPercent =
      Number.isFinite(limitingRatio) && limitingRatio < 1
        ? Math.ceil((1 - limitingRatio) * 100)
        : 0;
    const targetFont =
      shrinkPercent > 0 && Number.isFinite(fontSize) && fontSize > 0
        ? ` or shrink font-size from ${formatPx(fontSize)} to ~${formatPx(fontSize * limitingRatio)}`
        : "";
    const sizeTarget =
      horizontalOverflow > 0 && verticalOverflow > 0
        ? `resize ${targetName} to at least ~${formatPx(neededWidth)} x ${formatPx(neededHeight)}`
        : horizontalOverflow > 0
          ? `widen ${targetName} to at least ~${formatPx(neededWidth)}`
          : `increase ${targetName} height to at least ~${formatPx(neededHeight)}`;

    return `Text is ${formatPx(textRect.width)} x ${formatPx(textRect.height)} inside ${formatPx(containerRect.width)} x ${formatPx(containerRect.height)} and overflows by up to ${formatPx(maxOverflow(overflow))}; ${sizeTarget}${targetFont}, or allow wrapping with max-width/fitTextFontSize.`;
  }

  function clippedTextIssue(element, time, tolerance) {
    if (hasTextClipOptOut(element)) return null;
    const style = getComputedStyle(element);
    if (!clipsOverflow(style)) return null;
    const overflowX = element.scrollWidth - element.clientWidth;
    const overflowY = element.scrollHeight - element.clientHeight;
    if (overflowX <= tolerance && overflowY <= tolerance) return null;
    const overflow = {};
    if (overflowX > tolerance) overflow.right = round(overflowX);
    if (overflowY > tolerance) overflow.bottom = round(overflowY);
    const selector = uniqueSelectorFor(element);
    const text = textContentFor(element);
    const rect = toRect(element.getBoundingClientRect());
    const fontSize = parsePx(style.fontSize);
    return {
      code: "clipped_text",
      severity: "error",
      time,
      selector,
      text,
      message: "Text content is clipped by its own box.",
      rect,
      overflow,
      fixHint: textOverflowFixHint(rect, rect, overflow, fontSize, "the text box"),
    };
  }

  function capitalizeWords(text) {
    const words = new Intl.Segmenter(undefined, { granularity: "word" }).segment(text);
    return Array.from(words, ({ segment, isWordLike }) => {
      if (!isWordLike) return segment;
      const [first, ...rest] = segment;
      return first.toUpperCase() + rest.join("");
    }).join("");
  }

  function horizontalTextMetrics(element, style) {
    if (style.writingMode && style.writingMode !== "horizontal-tb") return null;
    const context = document.createElement("canvas").getContext("2d");
    if (!context) return null;
    context.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    let text = textContentFor(element, true);
    if (style.textTransform === "uppercase") text = text.toUpperCase();
    if (style.textTransform === "lowercase") text = text.toLowerCase();
    if (style.textTransform === "capitalize") text = capitalizeWords(text);
    const metrics = context.measureText(text);
    return metrics.fontBoundingBoxAscent + metrics.fontBoundingBoxDescent > 0 ? metrics : null;
  }

  function intersectsTextWindow(rect, clip, tolerance) {
    return (
      Math.min(rect.right, clip.right) - Math.max(rect.left, clip.left) > tolerance &&
      Math.min(rect.bottom, clip.bottom) - Math.max(rect.top, clip.top) > tolerance
    );
  }

  // The glyphs' own extent inside a Range rect (the font's content area); font metrics scale with the rect.
  function inkRect(rect, metrics) {
    const scale = rect.height / (metrics.fontBoundingBoxAscent + metrics.fontBoundingBoxDescent);
    const top =
      rect.top + (metrics.fontBoundingBoxAscent - metrics.actualBoundingBoxAscent) * scale;
    const bottom =
      rect.bottom - (metrics.fontBoundingBoxDescent - metrics.actualBoundingBoxDescent) * scale;
    return { ...rect, top, bottom, height: bottom - top };
  }

  function visibleTextLineRects(element, rects, style, clip, tolerance) {
    const metrics = horizontalTextMetrics(element, style);
    return rects.flatMap((rect) => {
      if (!metrics) return intersectsTextWindow(rect, clip, tolerance) ? [rect] : [];
      // The glyphs' ink is what a clip cuts; a line box with negative leading hides descenders from it.
      const ink = inkRect(rect, metrics);
      return intersectsTextWindow(ink, clip, tolerance) ? [toRect(ink)] : [];
    });
  }

  function textOverflowIssues(element, root, rootRect, time, tolerance, clippedIssue) {
    const lineRects = textClientRects(element, true).map(toRect);
    const textRect = unionRects(lineRects);
    if (!textRect) return [];
    const text = textContentFor(element, true);
    const selector = uniqueSelectorFor(element);
    const issues = [];

    const container = nearestConstraint(element, root, rootRect);
    const containerRect = container === root ? rootRect : toRect(container.getBoundingClientRect());
    const elementStyle = getComputedStyle(element);
    const containerClips = clipsOverflow(
      container === root ? getComputedStyle(root) : getComputedStyle(container),
    );
    const visibleTextRect = containerClips
      ? unionRects(visibleTextLineRects(element, lineRects, elementStyle, containerRect, tolerance))
      : textRect;
    const verticalTolerance = containerClips
      ? tolerance
      : Math.max(tolerance, parsePx(elementStyle.fontSize) * 0.2);
    const containerOverflow = visibleTextRect
      ? overflowFor(visibleTextRect, containerRect, tolerance, verticalTolerance)
      : null;
    const billedAsClippedText =
      container === element &&
      clippedIssue != null &&
      containerOverflow != null &&
      containerOverflow.left == null &&
      containerOverflow.top == null;
    if (containerOverflow && !billedAsClippedText && !hasTextClipOptOut(element)) {
      const style = elementStyle;
      issues.push({
        code: "text_box_overflow",
        severity: "error",
        time,
        selector,
        containerSelector: uniqueSelectorFor(container),
        text,
        message: "Text extends outside its nearest visual/container box.",
        rect: visibleTextRect,
        containerRect,
        overflow: containerOverflow,
        fixHint: textOverflowFixHint(
          visibleTextRect,
          containerRect,
          containerOverflow,
          parsePx(style.fontSize),
          "the container",
        ),
      });
    }

    const canvasOverflow = overflowFor(textRect, rootRect, tolerance);
    if (canvasOverflow && !hasTextClipOptOut(element)) {
      issues.push({
        code: "canvas_overflow",
        severity: "info",
        time,
        selector,
        containerSelector: uniqueSelectorFor(root),
        text,
        message: "Text extends outside the composition canvas.",
        rect: textRect,
        containerRect: rootRect,
        overflow: canvasOverflow,
        fixHint:
          "Move the text inward, reduce its size, or mark intentional off-canvas animation with data-layout-allow-overflow.",
      });
    }

    return issues;
  }

  // Korean puts spaces between words, yet under the default `word-break: normal`
  // Chrome may end a line between any two Hangul syllables, or between a Hangul
  // particle and the Latin word or number it is attached to ("HyperFrames로"),
  // so a caption word wraps in half. `word-break: keep-all` keeps them together.
  // Hangul Jamo, Compatibility Jamo, Jamo Extended-A, Syllables, Jamo Extended-B.
  const HANGUL_CHAR = /[ᄀ-ᇿ㄰-㆏ꥠ-꥿가-힯ힰ-퟿]/;
  const WORD_CHAR = /[\p{L}\p{M}\p{N}]/u;
  const WORD_SPLIT_SCAN_LIMIT = 2000;

  function joinsKoreanWord(left, right) {
    return (
      WORD_CHAR.test(left) &&
      WORD_CHAR.test(right) &&
      (HANGUL_CHAR.test(left) || HANGUL_CHAR.test(right))
    );
  }

  function charRect(range, node, index) {
    range.setStart(node, index);
    range.setEnd(node, index + 1);
    const rect = range.getBoundingClientRect();
    return rect.width > 0.5 && rect.height > 0.5 ? rect : null;
  }

  // Line boxes stack vertically: two adjacent characters whose centres sit more
  // than half a glyph apart are on different lines. A font-fallback fragment on
  // the same line shifts by a few px; a small caption tilt barely moves it.
  function onLaterLine(before, after) {
    const centre = (rect) => rect.top + rect.height / 2;
    return Math.abs(centre(after) - centre(before)) > Math.max(before.height, after.height) / 2;
  }

  function wordAround(text, index) {
    let start = index;
    while (start > 0 && WORD_CHAR.test(text[start - 1])) start--;
    let end = index;
    while (end < text.length && WORD_CHAR.test(text[end])) end++;
    return `${text.slice(start, index)}|${text.slice(index, end)}`;
  }

  /** Where a line break first cuts a Korean word in this text node ("줄바꿈되는|지"), or null. */
  function splitKoreanWord(node) {
    const text = (node.textContent || "").slice(0, WORD_SPLIT_SCAN_LIMIT);
    if (!HANGUL_CHAR.test(text)) return null;
    const range = document.createRange();
    try {
      range.selectNodeContents(node);
      // One client rect per line box: a node on a single line cannot split a word.
      const lines = Array.from(range.getClientRects()).filter(
        (rect) => rect.width > 0.5 && rect.height > 0.5,
      );
      if (lines.length < 2) return null;
      let previous = null;
      for (let index = 1; index < text.length; index++) {
        if (!joinsKoreanWord(text[index - 1], text[index])) continue;
        const before =
          previous && previous.index === index - 1
            ? previous.rect
            : charRect(range, node, index - 1);
        const after = charRect(range, node, index);
        previous = { index, rect: after };
        if (before && after && onLaterLine(before, after)) return wordAround(text, index);
      }
      return null;
    } finally {
      range.detach();
    }
  }

  function koreanWordSplitIssue(element, time) {
    for (const node of directTextNodes(element)) {
      const split = splitKoreanWord(node);
      if (!split) continue;
      const keepAll = getComputedStyle(element).wordBreak === "keep-all";
      return {
        code: "text_word_split",
        severity: "warning",
        time,
        selector: uniqueSelectorFor(element),
        text: textContentFor(element, true),
        message: `A line break cuts a Korean word in two ("${split}").`,
        rect:
          unionRects(textClientRects(element, true).map(toRect)) ||
          toRect(element.getBoundingClientRect()),
        fixHint: keepAll
          ? "The word is wider than its line even with word-break: keep-all: widen the box or lower the font size."
          : "Set word-break: keep-all on the text or a parent so Korean lines break only at spaces.",
      };
    }
    return null;
  }

  function isNowrapTextChild(child) {
    if (!isVisibleElement(child) || hasAllowOverflowFlag(child)) return false;
    if (getComputedStyle(child).whiteSpace !== "nowrap") return false;
    return (child.textContent || "").trim().length > 0;
  }

  function hasNowrapTextChild(element) {
    return Array.from(element.children).some(isNowrapTextChild);
  }

  // An absolute child is sized by its own text, so a shrink-to-fit container is not an edge it can overflow.
  function isAbsoluteOrFixed(element) {
    const position = getComputedStyle(element).position;
    return position === "absolute" || position === "fixed";
  }

  const isUnset = (value) => !value || value === "none";

  // An element's own scale and shift, [x, y] each; null once it is turned or tilted, as its box then says nothing
  // about its corners.
  function straightTransform(element) {
    const { transform, rotate, scale } = getComputedStyle(element);
    const turn = isUnset(rotate) ? 0 : Number.parseFloat(rotate);
    if (turn % 180 !== 0) return null;
    const half = turn % 360 === 0 ? 1 : -1;
    const [x, y = x] = isUnset(scale) ? [1] : scale.split(" ").map(Number);
    const matrix = isUnset(transform)
      ? [1, 0, 0, 1, 0, 0]
      : /^matrix\(([^)]+)\)$/.exec(transform)?.[1].split(",").map(Number);
    if (!matrix || Math.abs(matrix[1]) > 1e-4 || Math.abs(matrix[2]) > 1e-4) return null;
    return {
      scale: [matrix[0] * x * half, matrix[3] * y * half],
      shift: [matrix[4] * x * half, matrix[5] * y * half],
    };
  }

  // Whether media without its own zoom is no larger than the frame on one axis, or hangs over both sides of it.
  // Unzoomed media that starts at one edge and runs past the other was more likely never sized.
  function sizedForFrame([start, end], [frameStart, frameEnd], local, origin, scale, shift, slack) {
    const size = (end - start) / Math.abs(scale);
    if (size <= frameEnd - frameStart + slack) return true;
    const layout = local || size;
    const share = scale < 0 ? 1 - origin / layout : origin / layout;
    const shifted = start + share * (end - start - size);
    return [shifted, shifted - (shift * size) / layout].some(
      (from) => from < frameStart - slack === from + size > frameEnd + slack,
    );
  }

  // A zoom or cover crop leaves no part of a frame that hides the rest empty.
  function isCoverCrop(child, childRect, containerStyle, containerRect, overflow, tolerance) {
    if (!["IMG", "VIDEO"].includes(authoredElement(child).tagName)) return false;
    if (overflowFor(containerRect, childRect, tolerance)) return false;
    const own = straightTransform(child);
    if (!own) return false;
    const origin = (getComputedStyle(child).transformOrigin || "")
      .split(" ")
      .map(Number.parseFloat);
    const cropped = (axis, [before, after], style, local) => {
      if (overflow[before] == null && overflow[after] == null) return true;
      const span = (box) => [box[before], box[after]];
      const [scale, shift] = [own.scale[axis], own.shift[axis]];
      return (
        ["hidden", "clip"].includes(style) &&
        sizedForFrame(
          span(childRect),
          span(containerRect),
          local,
          origin[axis] || 0,
          scale,
          shift,
          tolerance,
        )
      );
    };
    return (
      cropped(0, ["left", "right"], containerStyle.overflowX, child.offsetWidth) &&
      cropped(1, ["top", "bottom"], containerStyle.overflowY, child.offsetHeight)
    );
  }

  function containerOverflowIssues(root, time, tolerance) {
    const issues = [];
    const containers = Array.from(root.querySelectorAll("*")).filter((element) => {
      if (!isVisibleElement(element) || hasAllowOverflowFlag(element)) return false;
      const style = getComputedStyle(element);
      return (
        clipsOverflow(style) ||
        element.hasAttribute("data-layout-boundary") ||
        hasNowrapTextChild(element)
      );
    });

    for (const container of containers) {
      const style = getComputedStyle(container);
      const checksEveryChild =
        clipsOverflow(style) || container.hasAttribute("data-layout-boundary");
      const containerRect = toRect(container.getBoundingClientRect());
      for (const child of Array.from(container.children)) {
        if (!isVisibleElement(child) || hasAllowOverflowFlag(child)) continue;
        if (!checksEveryChild && !isNowrapTextChild(child)) continue;
        if (!checksEveryChild && isAbsoluteOrFixed(child)) continue;
        const childRect = toRect(child.getBoundingClientRect());
        const overflow = checksEveryChild
          ? overflowFor(childRect, containerRect, tolerance)
          : horizontalOverflow(childRect, containerRect, tolerance);
        if (!overflow || isCoverCrop(child, childRect, style, containerRect, overflow, tolerance))
          continue;
        issues.push({
          code: "container_overflow",
          severity: "warning",
          time,
          selector: uniqueSelectorFor(child),
          containerSelector: uniqueSelectorFor(container),
          message: checksEveryChild
            ? "Element extends outside a clipping layout container."
            : "Nowrap text is wider than its container.",
          rect: childRect,
          containerRect,
          overflow,
          fixHint:
            "Resize/reposition the child or container, or mark intentional overflow with data-layout-allow-overflow.",
        });
      }
    }

    return issues;
  }

  function hasAllowOverlapFlag(element) {
    // The marker applies to the element that carries it and to text inside
    // that container. It stops at the composition root: a waiver on the scene
    // itself would exempt every collision in the subtree.
    for (let current = element; current; current = current.parentElement) {
      if (current.hasAttribute("data-composition-id")) return false;
      if (current.hasAttribute("data-layout-allow-overlap")) return true;
    }
    return false;
  }

  // Read the alpha, never the text: an opaque colour whose last channel is 0 also ends in ", 0)".
  function isTransparentColor(color) {
    return !color || colorAlpha(color) === 0;
  }

  function alphaValue(raw) {
    const value = raw.trim();
    if (/^none$/i.test(value)) return 0;
    const alpha = Number.parseFloat(value) / (value.endsWith("%") ? 100 : 1);
    return Number.isFinite(alpha) ? alpha : 1;
  }

  // Chromium retains these colour spaces in computed styles instead of converting them to RGB.
  // Their alpha follows a slash; legacy rgba still puts it in the fourth comma-separated slot.
  function colorAlpha(color) {
    const value = (color || "").trim();
    if (/^transparent$/i.test(value)) return 0;
    const fn = new RegExp(COLOR_FN, "i").exec(value)?.[0];
    if (!fn) return 1;
    const open = fn.indexOf("(");
    const [name, body] = [fn.slice(0, open), fn.slice(open + 1, -1)];
    if (body.includes("/")) return alphaValue(body.slice(body.lastIndexOf("/") + 1));
    const parts = body.split(",");
    return parts.length === 4 && /^(rgb|hsl)a?$/i.test(name) ? alphaValue(parts[3]) : 1;
  }

  function textFillAlpha(style) {
    return colorAlpha(style.webkitTextFillColor || style.color);
  }

  // A text block competes for space only when it is solid: watermark-style text
  // (low colour alpha) is decorative and exempt, as are elements opted out with
  // data-layout-allow-overlap.
  function isSolidTextBlock(element) {
    if (!isVisibleElement(element) || !hasOwnTextCandidate(element, true)) return false;
    if (hasAllowOverlapFlag(element)) return false;
    const style = getComputedStyle(element);
    return (isCaptionsText(element) ? textFillAlpha(style) : colorAlpha(style.color)) >= 0.35;
  }

  const RUNTIME_HIDDEN_CLIP = "[data-hf-clip-hidden]";

  // Core's timedClipHide rule hides these clips' whole subtrees: skipping them bounds work by what is on screen.
  function elementsOnScreenScenes(root) {
    const elements = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
      acceptNode: (element) =>
        element.matches(RUNTIME_HIDDEN_CLIP) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
    });
    for (let element = walker.nextNode(); element; element = walker.nextNode()) {
      elements.push(element);
    }
    return elements;
  }

  function collectSolidTextBlocks(root) {
    const blocks = [];
    for (const element of elementsOnScreenScenes(root)) {
      if (!isSolidTextBlock(element)) continue;
      const rects = visibleTextClientRects(element, true);
      const rect = unionRects(rects);
      if (rect) blocks.push({ element, rect, rects });
    }
    return blocks;
  }

  function rectArea(rect) {
    return rect.width * rect.height;
  }

  function intersectionArea(a, b) {
    const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
    const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    return overlapX > 0 && overlapY > 0 ? overlapX * overlapY : 0;
  }

  function rectsArea(rects) {
    return rects.reduce((total, rect) => total + rectArea(rect), 0);
  }

  function fragmentIntersectionArea(a, b) {
    let total = 0;
    for (const aRect of a) {
      for (const bRect of b) total += intersectionArea(aRect, bRect);
    }
    return total;
  }

  function overlapsByAFifth(a, b) {
    return fragmentIntersectionArea(a, b) > Math.min(rectsArea(a), rectsArea(b)) * 0.2;
  }

  // Collision is judged on the glyphs: at line-height < 1 the content areas of stacked lines overlap
  // while the words do not touch. Measured only for pairs whose content areas already overlap.
  function glyphRects(block) {
    if (!block.glyphRects) {
      const metrics = horizontalTextMetrics(block.element, getComputedStyle(block.element));
      block.glyphRects = metrics ? block.rects.map((rect) => inkRect(rect, metrics)) : block.rects;
    }
    return block.glyphRects;
  }

  function isNested(a, b) {
    return a.contains(b) || b.contains(a);
  }

  function isInFlow(element) {
    const position = getComputedStyle(element).position;
    return position === "static" || position === "relative" || position === "sticky";
  }

  function nearestFlexGridAncestor(element) {
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      const display = getComputedStyle(parent).display;
      if (display.includes("flex") || display.includes("grid")) return parent;
    }
    return null;
  }

  function sharesManagedFlow(a, b) {
    if (!isInFlow(a) || !isInFlow(b)) return false;
    const container = nearestFlexGridAncestor(a);
    return !!container && container === nearestFlexGridAncestor(b);
  }

  // Nearly opaque captions can establish a held collision. Rotated boxes cannot prove one.
  function isSolidCaption(element) {
    return (
      isCaptionsText(element) &&
      textFillAlpha(getComputedStyle(element)) * opacityChain(element) >= 0.9 &&
      paintFlips(element) !== null
    );
  }

  function isCopyStackedOnSameText(a, b) {
    if (textContentFor(a.element) !== textContentFor(b.element)) return false;
    const larger = Math.max(rectsArea(a.rects), rectsArea(b.rects));
    return fragmentIntersectionArea(a.rects, b.rects) >= larger * 0.8;
  }

  function separatedPieces(a, b) {
    return (
      a && a.bottom > b.top && b.bottom > a.top && (a.right + 1 < b.left || b.right + 1 < a.left)
    );
  }

  const captionGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

  // Segment the rendered text once across inline spans. A mark may be in the next text node.
  function addCaptionLetters(run, letters, used, node, part, paint) {
    const end = used + part.word.length;
    for (let offset = used; offset < end; ) {
      const { segment, index } = letters.containing(offset);
      const from = part.start + offset - used;
      offset = Math.min(end, index + segment.length);
      const box = unionRects(textRangeRects(node, from, part.start + offset - used));
      if (!box) continue;
      const painted = paint.map((area) => cropRect(box, area)).filter(Boolean);
      if (!painted.length) continue;
      const last = run.at(-1);
      if (last?.index === index) {
        last.box = unionRects([last.box, box]);
        last.painted.push(...painted);
      } else run.push({ text: segment, index, box, painted });
    }
  }

  // Keep the source offsets for Range, but compare the letters as rendered (including casing).
  function measureCaptionRuns(root) {
    const rendered = textContentFor(root).split(" ");
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const byOwner = new Map();
    let index = 0;
    let used = 0;
    let run;
    let letters;
    let previous;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const owner = node.parentElement;
      const style = getComputedStyle(owner);
      if (style.visibility !== "visible") continue;
      const parts = wordClientRects(owner, [node]);
      if (!parts.length) continue;
      const metrics = horizontalTextMetrics(owner, style);
      if (!metrics) return null;
      const solid = isSolidCaption(owner);
      const runs = byOwner.get(owner) ?? [];
      byOwner.set(owner, runs);
      for (const part of parts) {
        const { word, rects } = part;
        if (!rendered[index] || used + word.length > rendered[index].length) return null;
        if (!used) letters = captionGraphemes.segment(rendered[index]);
        if (!used || separatedPieces(previous, rects[0])) run = [];
        previous = rects.at(-1);
        if (solid) {
          const paint = cropToPainted(
            owner,
            rects.map((box) => inkRect(toRect(box), metrics)),
          );
          if (paint.length) {
            addCaptionLetters(run, letters, used, node, part, paint);
            if (run.length && runs.at(-1) !== run) runs.push(run);
          }
        }
        used += word.length;
        if (used === rendered[index].length) {
          index++;
          used = 0;
        }
      }
    }
    return index === rendered.length && !used ? byOwner : null;
  }

  function captionRuns(element, cache) {
    const root = readingBlock(element, document.body);
    if (!cache.has(root)) cache.set(root, measureCaptionRuns(root));
    return cache.get(root)?.get(element);
  }

  const edges = ["left", "right", "top", "bottom"];

  function alignedLetter(a, b) {
    const tolerance = 0.1 * Math.min(a.height, b.height);
    return edges.every((edge) => Math.abs(a[edge] - b[edge]) <= tolerance);
  }

  // A pulse enlarges the whole run, including its spaces between letters. Compare in its original coordinates.
  function alignedPulse(a, b) {
    const first = unionRects(a.map((letter) => letter.box));
    const second = unionRects(b.map((letter) => letter.box));
    if (rectArea(first) > rectArea(second)) return alignedPulse(b, a);
    if (
      (second.width <= first.width + 1 && second.height <= first.height + 1) ||
      second.width > first.width * 1.15 + 1 ||
      second.height > first.height * 1.15 + 1 ||
      second.left > first.left + 2 ||
      second.right < first.right - 2 ||
      second.top > first.top + 2 ||
      second.bottom < first.bottom - 2
    )
      return false;
    const sx = first.width / second.width;
    const sy = first.height / second.height;
    return b.every(({ box }, i) =>
      alignedLetter(
        a[i].box,
        rectFromOrigin(
          first.left + (box.left - second.left) * sx,
          first.top + (box.top - second.top) * sy,
          box.width * sx,
          box.height * sy,
        ),
      ),
    );
  }

  function touchesLetter(run, letter) {
    return run.some((other) => overlapsByAFifth(other.painted, letter.painted));
  }

  function sameCaptionRun(a, b) {
    const [short, long] = a.length <= b.length ? [a, b] : [b, a];
    for (let start = 0; start <= long.length - short.length; start++) {
      if (!short.every((letter, i) => letter.text === long[start + i].text)) continue;
      if (short.every((letter, i) => alignedLetter(letter.box, long[start + i].box))) return true;
      const end = start + short.length;
      if (!alignedPulse(short, long.slice(start, end))) continue;
      // A pulse must leave adjacent letters readable, even without a space between them.
      if (!long.some((letter, i) => (i < start || i >= end) && touchesLetter(short, letter)))
        return true;
    }
    return false;
  }

  function captionCollision(a, b, cache) {
    if (!isSolidCaption(a) || !isSolidCaption(b)) return null;
    const left = captionRuns(a, cache);
    const right = captionRuns(b, cache);
    if (!left || !right) return null;
    let matched = false;
    for (const run of left) {
      for (const other of right) {
        if (!run.some((letter) => touchesLetter(other, letter))) continue;
        if (!sameCaptionRun(run, other)) return true;
        matched = true;
      }
    }
    return matched ? false : null;
  }

  function overlapIssue(a, b, time, cache) {
    if (intersectionArea(a.rect, b.rect) === 0 || isNested(a.element, b.element)) return null;
    const captionOverlap = sharesManagedFlow(a.element, b.element);
    if (captionOverlap) {
      if (!captionCollision(a.element, b.element, cache)) return null;
    } else {
      if (!overlapsByAFifth(a.rects, b.rects)) return null;
      const collision = captionCollision(a.element, b.element, cache);
      if (collision === false || (collision === null && isCopyStackedOnSameText(a, b))) return null;
      if (!overlapsByAFifth(glyphRects(a), glyphRects(b))) return null;
    }
    return {
      // A single collision can be a transition. Only held collisions become errors.
      ...(captionOverlap ? { captionOverlap } : {}),
      code: "content_overlap",
      severity: "warning",
      time,
      selector: uniqueSelectorFor(a.element),
      containerSelector: uniqueSelectorFor(b.element),
      text: textContentFor(a.element),
      message: "Two text blocks overlap and may render unreadable.",
      rect: a.rect,
      fixHint:
        "Give each block its own zone, or put data-layout-allow-overlap on the text or on a container inside the scene. A marker on the scene root does not apply. Decoration nobody needs to read can take data-layout-ignore.",
    };
  }

  function hiddenVisibilityAncestor(element) {
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      const visibility = getComputedStyle(parent).visibility;
      if (visibility === "hidden" || visibility === "collapse") return parent;
    }
    return null;
  }

  function visibilityEscapeIssue(block, hiddenAncestor, time) {
    return {
      code: "visibility_escapes_segment",
      severity: "warning",
      time,
      selector: uniqueSelectorFor(block.element),
      containerSelector: uniqueSelectorFor(hiddenAncestor),
      text: textContentFor(block.element),
      message:
        "This text stays on screen after its segment ends. visibility:visible here overrides an ancestor's visibility:hidden, so the runtime hide does not reach it.",
      rect: block.rect,
      fixHint: "Remove the explicit visibility:visible so this element hides with its ancestor.",
    };
  }

  function contentOverlapIssues(root, time) {
    const blocks = collectSolidTextBlocks(root);
    const issues = [];
    const participating = [];
    for (const block of blocks) {
      const hiddenAncestor = hiddenVisibilityAncestor(block.element);
      if (hiddenAncestor) {
        issues.push(visibilityEscapeIssue(block, hiddenAncestor, time));
        continue;
      }
      participating.push(block);
    }
    const overlaps = [];
    const captionCache = new Map();
    for (let i = 0; i < participating.length; i++) {
      for (let j = i + 1; j < participating.length; j++) {
        const [a, b] = [participating[i], participating[j]];
        const issue = overlapIssue(a, b, time, captionCache);
        if (issue) overlaps.push({ a, b, issue });
      }
    }
    issues.push(...overlapsThatShow(overlaps, root).map(({ issue }) => issue));
    return issues;
  }

  // Runs at every sample of the dense grid, so hit testing is set up only once two texts do overlap.
  function overlapsThatShow(overlaps, root) {
    if (overlaps.length === 0 || typeof document.elementsFromPoint !== "function") return overlaps;
    const frame = rootRectFor(root);
    const restoreHits = restoreHitTesting(root);
    try {
      return overlaps.filter(({ a, b }) => !hiddenWhereTheyMeet(a, b, frame));
    } finally {
      restoreHits();
    }
  }

  // Close to the edges, so a cover that stops short of where the texts meet leaves a probe uncovered.
  const MEETING_PROBE_FRACTIONS = [0.02, 0.5, 0.98];

  function hiddenWhereTheyMeet(a, b, frame) {
    // Each pairs a scene that could hide one of the texts with that text; most pairs have none after one probe.
    const texts = [a.element, b.element];
    let covers = null;
    for (const [x, y] of meetingProbes(glyphRects(a), glyphRects(b))) {
      const stack = document.elementsFromPoint(x, y);
      covers ??= stack
        .filter((element) => !texts.includes(element))
        .flatMap((element) =>
          texts
            .filter((text) => isForeignElement(text, element) && isSolidScene(element, text, frame))
            .map((text) => ({ element, box: element.getBoundingClientRect(), text, above: false })),
        );
      covers = covers.filter((cover) => staysOver(cover, stack, x, y));
      if (covers.length === 0) return false;
    }
    return !!covers && covers.some((cover) => cover.above);
  }

  function* meetingProbes(aRects, bRects) {
    for (const aRect of aRects) {
      for (const bRect of bRects) {
        if (intersectionArea(aRect, bRect) === 0) continue;
        const [left, top] = [Math.max(aRect.left, bRect.left), Math.max(aRect.top, bRect.top)];
        const width = Math.min(aRect.right, bRect.right) - left;
        const height = Math.min(aRect.bottom, bRect.bottom) - top;
        for (const fy of MEETING_PROBE_FRACTIONS) {
          for (const fx of MEETING_PROBE_FRACTIONS) yield [left + width * fx, top + height * fy];
        }
      }
    }
  }

  // Glyphs can hang out of their box, where the text cannot be hit: the cover must be there, and be above the
  // text wherever both are hit. Without one such point nothing says which of them is in front.
  function staysOver(cover, stack, x, y) {
    // Its ::before, ::after and overflowing text are hit as the element too, outside the box its background fills.
    const { left, top, right, bottom } = cover.box;
    if (x < left || x > right || y < top || y > bottom) return false;
    const coverAt = stack.indexOf(cover.element);
    const textAt = stack.findIndex((hit) => cover.text.contains(hit));
    if (textAt !== -1) cover.above = true;
    return coverAt !== -1 && (textAt === -1 || coverAt < textAt);
  }

  // Stricter than isOpaqueOccluder, which takes 0.6 alpha and unread media as opaque. Only a cover as wide
  // or as tall as the frame, such as one half of a split screen, or one that holds the whole text counts: a
  // label's own pill over part of a headline is a collision.
  function isSolidScene(element, covered, frame) {
    // An SVG shape paints its fill, never its CSS background.
    if (element.ownerSVGElement) return false;
    const box = element.getBoundingClientRect();
    const spansFrame = box.width >= frame.width - 2 || box.height >= frame.height - 2;
    if (!spansFrame && !holdsWholeText(box, covered)) return false;
    if (opacityChain(element) < 0.999 || !hasSolidBackground(getComputedStyle(element)))
      return false;
    if (!paintsItsWholeRect(element)) return false;
    if (sharedPreserve3d(covered, element) || hasMaskImage(element, covered)) return false;
    for (let layer = element; layer && !layer.contains(covered); layer = layer.parentElement) {
      const { filter, mixBlendMode, clipPath } = getComputedStyle(layer);
      if (!isUnset(filter) || mixBlendMode !== "normal") return false;
      // Any other clip can cut a hole that falls between the probes.
      if (!isUnset(clipPath) && !/^(inset|circle|ellipse)\(/.test(clipPath)) return false;
    }
    return true;
  }

  function holdsWholeText(box, element) {
    return visibleTextClientRects(element, true).every(
      ({ left, top, right, bottom }) =>
        left >= box.left && right <= box.right && top >= box.top && bottom <= box.bottom,
    );
  }

  // Whether the background fills the bounding rect: not on a hidden box, at a rounded corner, or once turned.
  function paintsItsWholeRect(element) {
    const style = getComputedStyle(element);
    if (style.visibility !== "visible" || element.getClientRects().length !== 1) return false;
    const corners = ["TopLeft", "TopRight", "BottomRight", "BottomLeft"];
    if (corners.some((corner) => Number.parseFloat(style[`border${corner}Radius`]) > 0))
      return false;
    for (let current = element; current; current = current.parentElement) {
      if (!straightTransform(current)) return false;
    }
    return true;
  }

  function hasSolidBackground(style) {
    const everyLayerIs = (value, keyword) =>
      splitTopLevelCommas(value).every((layer) => layer.trim() === keyword);
    if (!everyLayerIs(style.backgroundClip, "border-box")) return false;
    if (colorAlpha(style.backgroundColor) === 1) return true;
    if (!everyLayerIs(style.backgroundSize, "auto")) return false;
    if (!everyLayerIs(style.backgroundRepeat, "repeat")) return false;
    return splitTopLevelCommas(style.backgroundImage).some((layer) => {
      const stops = layer.match(new RegExp(COLOR_FN, "gi")) || [];
      const solid = stops.length > 0 && stops.every((color) => colorAlpha(color) === 1);
      return solid && layer.includes("gradient(") && !namesAColor(withoutScoredColors(layer));
    });
  }

  function hasOpaqueBackground(style) {
    let imageAlpha = 0;
    if (style.backgroundImage && style.backgroundImage !== "none") {
      if (style.backgroundImage.includes("url(")) return true;
      // A gradient only occludes as much as its colours — a 4%-alpha grid/scrim
      // must not count, and neither must a solid-color dot a couple of pixels
      // wide tiled across a much larger background-size.
      imageAlpha = gradientLayersAlpha(style.backgroundImage, style.backgroundSize);
    }
    const colorValue = isTransparentColor(style.backgroundColor)
      ? 0
      : colorAlpha(style.backgroundColor);
    // Layers composite: a 0.5 gradient over a 0.5 background colour paints at ~0.75.
    return 1 - (1 - imageAlpha) * (1 - colorValue) > 0.6;
  }

  // background-image layers stack: two 0.5-alpha gradients paint at 1-(1-.5)^2 = .75.
  function gradientLayersAlpha(backgroundImage, backgroundSize) {
    let combined = 0;
    for (const layer of splitTopLevelCommas(backgroundImage)) {
      const coverage = gradientStopCoverage(layer, backgroundSize);
      combined = 1 - (1 - combined) * (1 - gradientMaxAlpha(layer) * coverage);
    }
    return combined;
  }

  // Share of a radial dot's tile. A linear fill, or an opaque stop after a
  // transparent one, stays fully painted. A 1.6px dot on a 38px tile does not.
  function gradientStopCoverage(layer, backgroundSize) {
    if (!/radial-gradient/i.test(layer) || namesAColor(withoutScoredColors(layer))) return 1;
    const stops = [
      ...layer.matchAll(
        new RegExp(`(#[0-9a-fA-F]{3,8}|${COLOR_FN}|transparent)\\s+([\\d.]+)(px|%)`, "gi"),
      ),
    ];
    const tile = pxTile(backgroundSize);
    const reach = tile ? leadingOpaqueRadius(stops, tile) : null;
    if (reach === null) return 1;
    return Math.min(1, (Math.PI * reach * reach) / (tile * tile));
  }

  function pxTile(backgroundSize) {
    const sizeMatch = String(backgroundSize || "").match(/([\d.]+)px/);
    return sizeMatch ? Number(sizeMatch[1]) : 0;
  }

  function leadingOpaqueRadius(stops, tile) {
    const walked = walkOpaquePrefix(stops, tile);
    if (!walked || !walked.sawOpaque || !walked.sawTransparent) return null;
    return walked.reach;
  }

  function walkOpaquePrefix(stops, tile) {
    const state = { reach: 0, sawOpaque: false, sawTransparent: false };
    for (const stop of stops) {
      if (!takeRadiusStop(state, stop, tile)) return null;
    }
    return state;
  }

  function takeRadiusStop(state, stop, tile) {
    if (stopAlpha(stop[1] || "") <= 0.6) {
      state.sawTransparent = true;
      return true;
    }
    if (state.sawTransparent) return false;
    state.sawOpaque = true;
    state.reach = Math.max(state.reach, stopLength(stop, tile));
    return true;
  }

  function stopAlpha(color) {
    if (color === "transparent") return 0;
    if (color.startsWith("#")) return 1;
    return colorAlpha(color);
  }

  function stopLength(stop, tile) {
    return stop[3] === "%" ? (Number(stop[2]) / 100) * tile : Number(stop[2]);
  }

  function splitTopLevelCommas(value) {
    const parts = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < value.length; i += 1) {
      const ch = value[i];
      if (ch === "(") depth += 1;
      else if (ch === ")") depth -= 1;
      else if (ch === "," && depth === 0) {
        parts.push(value.slice(start, i));
        start = i + 1;
      }
    }
    parts.push(value.slice(start));
    return parts;
  }

  function gradientMaxAlpha(backgroundImage) {
    // Any colour we cannot score (a named colour, an unknown function) counts as opaque so real panels keep flagging.
    const known = backgroundImage
      .replace(/(?:repeating-)?(?:linear|radial|conic)-gradient\(/gi, "(")
      .replace(new RegExp(COLOR_FN, "gi"), "");
    if (/[a-z][a-z-]+\(/i.test(known)) return 1;
    if (namesAColor(known)) return 1;
    const colors = backgroundImage.match(
      new RegExp(`${COLOR_FN}|#[0-9a-fA-F]{3,8}\\b|\\btransparent\\b`, "gi"),
    );
    if (!colors) return 1;
    let max = 0;
    for (const color of colors) {
      if (color === "transparent") continue;
      if (color.startsWith("#")) {
        const hex = color.slice(1);
        max = Math.max(
          max,
          hex.length === 4
            ? parseInt(hex[3] + hex[3], 16) / 255
            : hex.length === 8
              ? parseInt(hex.slice(6), 16) / 255
              : 1,
        );
      } else {
        max = Math.max(max, colorAlpha(color));
      }
    }
    return max;
  }

  function withoutScoredColors(layer) {
    return layer.replace(new RegExp(`${COLOR_FN}|#[0-9a-fA-F]{3,8}\\b`, "gi"), " ");
  }

  function namesAColor(known) {
    const words = known.replace(
      /\b(?:to|top|bottom|left|right|center|circle|ellipse|closest-side|farthest-side|closest-corner|farthest-corner|from|deg|rad|turn|grad|transparent|repeating|linear|radial|conic|gradient)\b/gi,
      " ",
    );
    return /\b[a-z]{3,}\b/i.test(words);
  }

  const RASTER_TAGS = new Set(["IMG", "VIDEO", "CANVAS"]);
  const FRAME_MEDIA_TAGS = new Set([...RASTER_TAGS, "SVG"]);
  const imageAlphaCanvases = new WeakMap();

  function objectPositionOffset(value, freeSpace) {
    const token = String(value || "50%")
      .trim()
      .split(/\s+/)[0];
    if (token === "left" || token === "top") return 0;
    if (token === "right" || token === "bottom") return freeSpace;
    if (token === "center") return freeSpace / 2;
    if (token.endsWith("%")) return (freeSpace * parseFloat(token)) / 100;
    const pixels = parseFloat(token);
    return Number.isFinite(pixels) ? pixels : freeSpace / 2;
  }

  function objectPositionOffsets(value, freeX, freeY) {
    const tokens = String(value || "50% 50%")
      .trim()
      .split(/\s+/)
      .slice(0, 2);
    let x = "50%";
    let y = "50%";
    if (tokens.length === 1) {
      if (tokens[0] === "top" || tokens[0] === "bottom") y = tokens[0];
      else x = tokens[0];
    } else {
      // The first token that names no side is the horizontal one, even when it is the default "50%".
      let xGiven = false;
      for (const token of tokens) {
        if (token === "top" || token === "bottom") y = token;
        else if (token === "left" || token === "right" || !xGiven) {
          x = token;
          xGiven = true;
        } else y = token;
      }
    }
    return { x: objectPositionOffset(x, freeX), y: objectPositionOffset(y, freeY) };
  }

  const IDENTITY_FLIP = { flipX: false, flipY: false };

  // 2D CSS matrix components [a, b, c, d], or null when the transform is 3D or unparsed.
  function transformMatrix(value) {
    if (!value || value === "none") return [1, 0, 0, 1];
    const match = /^matrix\(([^)]*)\)$/.exec(value.trim());
    if (!match) return null;
    const parts = match[1].split(",").map(Number);
    return parts.length === 6 && parts.every(Number.isFinite) ? parts.slice(0, 4) : null;
  }

  // Which axes the element's paint is mirrored on, or null when a rotation, skew or 3D transform
  // (on it or an ancestor) means its bounding box no longer maps axis-aligned onto its pixels.
  function paintFlips(element) {
    let flipX = false;
    let flipY = false;
    for (let current = element; current; current = current.parentElement) {
      const style = getComputedStyle(current);
      const matrix = transformMatrix(style.transform);
      if (!matrix) return null;
      const [a, b, c, d] = matrix;
      if (Math.abs(b) > 1e-6 || Math.abs(c) > 1e-6) return null;
      if (style.rotate && style.rotate !== "none" && parseFloat(style.rotate) !== 0) return null;
      const scale = String(style.scale || "none")
        .trim()
        .split(/\s+/)
        .map(Number);
      const scaleX = Number.isFinite(scale[0]) ? scale[0] : 1;
      const scaleY = Number.isFinite(scale[1]) ? scale[1] : scaleX;
      if (a * scaleX < 0) flipX = !flipX;
      if (d * scaleY < 0) flipY = !flipY;
    }
    return flipX || flipY ? { flipX, flipY } : IDENTITY_FLIP;
  }

  function paintedSourceMapping(element, sourceWidth, sourceHeight) {
    const rect = element.getBoundingClientRect();
    if (!sourceWidth || !sourceHeight || !rect.width || !rect.height) return null;
    const flips = paintFlips(element);
    if (!flips) return null;

    const style = getComputedStyle(element);
    const fit = style.objectFit || "fill";
    let scaleX = rect.width / sourceWidth;
    let scaleY = rect.height / sourceHeight;
    if (fit !== "fill") {
      const contain = Math.min(scaleX, scaleY);
      const cover = Math.max(scaleX, scaleY);
      const scale =
        fit === "cover"
          ? cover
          : fit === "none"
            ? 1
            : fit === "scale-down"
              ? Math.min(1, contain)
              : contain;
      scaleX = scale;
      scaleY = scale;
    }

    const paintedWidth = sourceWidth * scaleX;
    const paintedHeight = sourceHeight * scaleY;
    const offsets = objectPositionOffsets(
      style.objectPosition,
      rect.width - paintedWidth,
      rect.height - paintedHeight,
    );
    return {
      rect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
      offsets,
      ...flips,
      paintedWidth,
      paintedHeight,
      scaleX,
      scaleY,
      sourceWidth,
      sourceHeight,
    };
  }

  // The source pixel painted at a viewport point, or null outside the painted content box.
  function sourcePixelAt(mapping, x, y) {
    const { rect, offsets } = mapping;
    const localX = (mapping.flipX ? rect.right - x : x - rect.left) - offsets.x;
    const localY = (mapping.flipY ? rect.bottom - y : y - rect.top) - offsets.y;
    if (
      localX < 0 ||
      localY < 0 ||
      localX >= mapping.paintedWidth ||
      localY >= mapping.paintedHeight
    ) {
      return null;
    }
    return {
      x: Math.min(mapping.sourceWidth - 1, Math.max(0, Math.floor(localX / mapping.scaleX))),
      y: Math.min(mapping.sourceHeight - 1, Math.max(0, Math.floor(localY / mapping.scaleY))),
    };
  }

  // Return the alpha painted by an <img> at a viewport point. `null` means the
  // browser would not let us inspect the image (not loaded or cross-origin), in
  // which case callers preserve the conservative opaque fallback.
  function imageAlphaAt(element, x, y) {
    const sourceWidth = element.naturalWidth;
    const sourceHeight = element.naturalHeight;
    const mapping = paintedSourceMapping(element, sourceWidth, sourceHeight);
    if (!mapping) return null;
    const pixel = sourcePixelAt(mapping, x, y);
    if (!pixel) return 0;

    try {
      let cached = imageAlphaCanvases.get(element);
      const source = element.currentSrc || element.src;
      if (
        !cached ||
        cached.width !== sourceWidth ||
        cached.height !== sourceHeight ||
        cached.source !== source
      ) {
        const canvas = document.createElement("canvas");
        canvas.width = sourceWidth;
        canvas.height = sourceHeight;
        const context = canvas.getContext("2d", { willReadFrequently: true });
        if (!context) return null;
        context.drawImage(element, 0, 0, sourceWidth, sourceHeight);
        cached = { context, width: sourceWidth, height: sourceHeight, source };
        imageAlphaCanvases.set(element, cached);
      }
      return cached.context.getImageData(pixel.x, pixel.y, 1, 1).data[3] / 255;
    } catch {
      return null;
    }
  }

  const OCCLUDING_ALPHA = 0.6;
  const VIDEO_ALPHA_MAX_SIDE = 480;
  let videoAlphaFrames = new Map();
  let videoAlphaScratch = null;

  function videoAlphaContext(width, height) {
    if (!videoAlphaScratch) {
      const canvas = document.createElement("canvas");
      const context = canvas.getContext("2d", { willReadFrequently: true });
      if (!context) return null;
      videoAlphaScratch = { canvas, context };
    }
    videoAlphaScratch.canvas.width = width;
    videoAlphaScratch.canvas.height = height;
    return videoAlphaScratch.context;
  }

  // Read once per audit call, so per sample time, and only for a video some text probe lands under.
  function videoAlphaFrame(video) {
    let frame = videoAlphaFrames.get(video);
    if (!frame) {
      frame = readVideoAlphaFrame(video);
      videoAlphaFrames.set(video, frame);
    }
    return frame;
  }

  function unreadVideoFrame(reason) {
    return { kind: "unread", reason };
  }

  // "opaque" keeps a video's whole box occluding; "matte" judges each point by the decoded
  // frame's alpha; "unread" falls back to opaque and is reported, never guessed.
  // check draws some videos from FFmpeg: Chrome holds no frame of them, their size is known and none is see-through.
  function heldFrameSize(video) {
    return window.__hyperframesHeldVideos?.[window.__hfMediaId?.(video) || video.id];
  }

  function readVideoAlphaFrame(video) {
    const held = heldFrameSize(video);
    if (held)
      return paintedSourceMapping(video, held.width, held.height)
        ? { kind: "opaque" }
        : unreadVideoFrame("it is rotated, skewed or transformed in 3D");
    if (video.seeking) return unreadVideoFrame("the seek had not landed");
    if (video.readyState < 2) return unreadVideoFrame("no frame was decoded at this time");
    if (!video.videoWidth || !video.videoHeight)
      return unreadVideoFrame("the video has no frame size");
    const mapping = paintedSourceMapping(video, video.videoWidth, video.videoHeight);
    if (!mapping) return unreadVideoFrame("it is rotated, skewed or transformed in 3D");
    const downscale = Math.min(
      1,
      VIDEO_ALPHA_MAX_SIDE / Math.max(mapping.sourceWidth, mapping.sourceHeight),
    );
    const width = Math.max(1, Math.round(mapping.sourceWidth * downscale));
    const height = Math.max(1, Math.round(mapping.sourceHeight * downscale));
    let rgba;
    try {
      const context = videoAlphaContext(width, height);
      if (!context) return unreadVideoFrame("no 2D canvas was available");
      context.clearRect(0, 0, width, height);
      context.drawImage(video, 0, 0, width, height);
      rgba = context.getImageData(0, 0, width, height).data;
    } catch (error) {
      return unreadVideoFrame(
        error && error.name === "SecurityError"
          ? "its source is cross-origin"
          : "its frame could not be drawn",
      );
    }
    return classifyVideoAlpha(rgba, width, height, mapping, opacityChain(video));
  }

  function classifyVideoAlpha(rgba, width, height, mapping, opacity) {
    const alpha = new Uint8Array(width * height);
    let clear = 0;
    let painted = 0;
    for (let index = 0; index < alpha.length; index++) {
      alpha[index] = rgba[index * 4 + 3];
      if (alpha[index] < OCCLUDING_ALPHA * 255) clear += 1;
      if (alpha[index] > 0) painted += 1;
    }
    if (clear === 0) return { kind: "opaque" };
    if (painted === 0) return unreadVideoFrame("its frame read back fully transparent");
    return {
      kind: "matte",
      alpha,
      width,
      height,
      opacity,
      mapping: {
        ...mapping,
        sourceWidth: width,
        sourceHeight: height,
        scaleX: mapping.paintedWidth / width,
        scaleY: mapping.paintedHeight / height,
      },
    };
  }

  function matteOccludesAt(frame, x, y) {
    const pixel = sourcePixelAt(frame.mapping, x, y);
    if (!pixel) return false;
    return (frame.alpha[pixel.y * frame.width + pixel.x] / 255) * frame.opacity >= OCCLUDING_ALPHA;
  }

  // A video with an opaque CSS background paints that background behind its clear pixels.
  function matteFrameFor(element) {
    if (element.tagName !== "VIDEO") return null;
    if (hasOpaqueBackground(getComputedStyle(element))) return null;
    const frame = videoAlphaFrame(element);
    return frame.kind === "matte" ? frame : null;
  }

  // An element hides text beneath it when it paints opaque pixels at near-full
  // opacity: raster content (img/video/canvas), a background image, or a solid
  // background colour. Low-opacity overlays (grain, scrims) do not occlude.
  const canvasProbe = document.createElement("canvas");
  canvasProbe.width = 1;
  canvasProbe.height = 1;

  // The drawn alpha under the point, or null when the canvas cannot be read (then it counts as opaque).
  function canvasAlphaAt(element, x, y) {
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0 || !element.width || !element.height) return null;
    const px = Math.min(
      element.width - 1,
      Math.max(0, Math.floor(((x - rect.left) / rect.width) * element.width)),
    );
    const py = Math.min(
      element.height - 1,
      Math.max(0, Math.floor(((y - rect.top) / rect.height) * element.height)),
    );
    try {
      const context = canvasProbe.getContext("2d", { willReadFrequently: true });
      if (!context) return null;
      context.clearRect(0, 0, 1, 1);
      context.drawImage(element, px, py, 1, 1, 0, 0, 1, 1);
      return context.getImageData(0, 0, 1, 1).data[3] / 255;
    } catch {
      return null;
    }
  }

  function hasMaskValue(value) {
    const trimmed = String(value || "").trim();
    return Boolean(trimmed) && !/^none$/i.test(trimmed);
  }

  // A mask changes painting, not hit-testing, and its alpha is not modelled: a masked layer is never proven opaque.
  // A mask on an ancestor of both the layer and `covered` masks them alike, so the walk stops there.
  function hasMaskImage(layer, covered) {
    for (
      let current = layer;
      current && !current.contains(covered);
      current = current.parentElement
    ) {
      const style = getComputedStyle(current);
      if (
        hasMaskValue(style.maskImage) ||
        hasMaskValue(style.webkitMaskImage) ||
        hasMaskValue(style.mask)
      ) {
        return true;
      }
      if (style.maskImage || style.webkitMaskImage || style.mask) continue;
      if (hasMaskValue(current.getAttribute?.("mask"))) return true;
    }
    return false;
  }

  function isOpaqueOccluder(element, x, y, covered) {
    const opacity = opacityChain(element);
    if (opacity < OCCLUDING_ALPHA) return false;
    if (IGNORE_TAGS.has(element.tagName)) return false;
    if (hasMaskImage(element, covered)) return false;
    if (element.tagName === "IMG") {
      const alpha = imageAlphaAt(element, x, y);
      if (alpha !== null) return alpha * opacity >= OCCLUDING_ALPHA;
    }
    if (element.tagName === "CANVAS") {
      const alpha = canvasAlphaAt(element, x, y);
      if (alpha !== null)
        return alpha * opacity >= OCCLUDING_ALPHA || hasOpaqueBackground(getComputedStyle(element));
    }
    const matte = matteFrameFor(element);
    if (matte) return matteOccludesAt(matte, x, y);
    if (RASTER_TAGS.has(element.tagName)) return true;
    return hasOpaqueBackground(getComputedStyle(element));
  }

  function hasAllowOcclusionFlag(element) {
    return element.hasAttribute("data-layout-allow-occlusion");
  }

  // A foreign element is one painted independently of the text — not the text
  // itself, its own subtree, or an ancestor it shares a background with.
  function isForeignElement(element, hit) {
    return !!hit && hit !== element && !element.contains(hit) && !hit.contains(element);
  }

  // During a scene-to-scene crossfade the incoming scene paints over the
  // outgoing scene's still-visible text at >= 0.6 opacity — and `--at-transitions`
  // samples exactly that midpoint. That overlap is the transition doing its job,
  // not an occlusion bug. Detect it: the occluder lives in a DIFFERENT composition
  // mount ([data-composition-id]) than the text, and at least one of the two scenes
  // is mid-fade (effective opacity < 1). Two fully-settled scenes overlapping
  // (both opacity 1) is NOT suppressed — that is a real layering bug.
  function isCrossSceneTransitionOverlap(textEl, occluder) {
    const textScene = textEl.closest("[data-composition-id]");
    const occluderScene = occluder.closest("[data-composition-id]");
    if (!textScene || !occluderScene || textScene === occluderScene) return false;
    return Math.min(opacityChain(textScene), opacityChain(occluderScene)) < 0.999;
  }

  // The nearest ancestor establishing a 3D rendering context, or null. Elements
  // sharing one are depth-sorted in 3D, so a "covering" hit is legitimate
  // perspective (e.g. the back face of a preserve-3d cube), not a 2D overlap.
  function preserve3dContext(element) {
    for (let current = element; current; current = current.parentElement) {
      const ts = getComputedStyle(current).transformStyle;
      if (ts === "preserve-3d") return current;
    }
    return null;
  }

  function sharedPreserve3d(a, b) {
    const ctx = preserve3dContext(a);
    return !!ctx && ctx === preserve3dContext(b);
  }

  // A covering element marked to cover text, or inside a marked wrapper that does not also hold the text.
  function allowsOcclusionOf(hit, element) {
    const allowed = authoredElement(hit).closest("[data-layout-allow-occlusion]");
    return !!allowed && !allowed.contains(element);
  }

  // A hit test costs time in proportion to what is on screen, and most probes land where nothing
  // could cover the text. Each audit files the elements `isOpaqueOccluder` could accept under the
  // viewport cells their hittable box touches, so `occluderAt` skips the hit test everywhere else.
  const HIT_CELL = 64;
  let hitIndex = null;
  const EMPTY_BOX = { left: 0, top: 0, right: -1, bottom: -1 };

  // Null when the box can be hit outside its rect in ways not cheap to bound: shadow content,
  // generated boxes and list markers, and SVG strokes past an overflow:visible root. A closed shadow
  // root on a plain element is invisible to page script, so its host stays bounded by its own box.
  function hitBounds(element, range) {
    const style = getComputedStyle(element);
    if (element.getClientRects().length === 0 && style.display !== "contents") return EMPTY_BOX;
    if (!RASTER_TAGS.has(element.tagName) && !hasOpaqueBackground(style)) return EMPTY_BOX;
    if (element.shadowRoot || element.localName.includes("-") || style.display === "list-item")
      return null;
    if (["::before", "::after"].some((p) => getComputedStyle(element, p).content !== "none"))
      return null;
    if (element instanceof SVGElement) {
      let svg = element;
      while (svg.ownerSVGElement) svg = svg.ownerSVGElement;
      return getComputedStyle(svg).overflow === "visible"
        ? null
        : toRect(svg.getBoundingClientRect());
    }
    const box = toRect(element.getBoundingClientRect());
    for (const node of directTextNodes(element)) {
      range.selectNodeContents(node);
      const text = range.getBoundingClientRect();
      if (text.width === 0 && text.height === 0) continue;
      box.left = Math.min(box.left, text.left);
      box.top = Math.min(box.top, text.top);
      box.right = Math.max(box.right, text.right);
      box.bottom = Math.max(box.bottom, text.bottom);
    }
    return box;
  }
  // Every element in the document, not just the composition root: overlays on <body> occlude too.
  function buildHitIndex() {
    const cols = Math.ceil(window.innerWidth / HIT_CELL);
    const rows = Math.ceil(window.innerHeight / HIT_CELL);
    const cells = Array.from({ length: cols * rows }, () => []);
    const unbounded = [];
    const range = document.createRange();
    for (const element of document.querySelectorAll("*")) {
      const box = hitBounds(element, range);
      if (!box) {
        unbounded.push(element);
        continue;
      }
      if (box === EMPTY_BOX) continue;
      // One pixel of slack for subpixel edges.
      const entry = {
        element,
        left: box.left - 1,
        top: box.top - 1,
        right: box.right + 1,
        bottom: box.bottom + 1,
      };
      const lastCol = Math.min(cols - 1, Math.floor(entry.right / HIT_CELL));
      const lastRow = Math.min(rows - 1, Math.floor(entry.bottom / HIT_CELL));
      for (let row = Math.max(0, Math.floor(entry.top / HIT_CELL)); row <= lastRow; row++) {
        for (let col = Math.max(0, Math.floor(entry.left / HIT_CELL)); col <= lastCol; col++) {
          cells[row * cols + col].push(entry);
        }
      }
    }
    return { cols, rows, cells, unbounded };
  }

  function mayHitForeign(element, x, y) {
    if (!hitIndex) return true;
    const { cols, rows, cells, unbounded } = hitIndex;
    const col = Math.floor(x / HIT_CELL);
    const row = Math.floor(y / HIT_CELL);
    if (col < 0 || row < 0 || col >= cols || row >= rows) return true;
    if (unbounded.some((other) => isForeignElement(element, other))) return true;
    return cells[row * cols + col].some(
      (entry) =>
        x >= entry.left &&
        x <= entry.right &&
        y >= entry.top &&
        y <= entry.bottom &&
        isForeignElement(element, entry.element),
    );
  }

  // The opaque element painted over (x, y), or null when the topmost element
  // there is related to the text, non-opaque, sharing a 3D context with it, or
  // part of a transient crossfade overlap.
  // fallow-ignore-next-line complexity
  function occluderAt(element, x, y, seenMattes) {
    if (!mayHitForeign(element, x, y)) return null;
    // The text, its ancestors, and its descendants end the stack walk before any foreign layer can count.
    const topHit = document.elementFromPoint?.(x, y);
    if (topHit && !isForeignElement(element, topHit)) return null;

    // Walk the paint-ordered stack: a transparent layer on top must not mask an opaque one below it.
    const stack =
      typeof document.elementsFromPoint === "function"
        ? document.elementsFromPoint(x, y)
        : [topHit];
    for (const hit of stack) {
      if (!isForeignElement(element, hit)) return null;
      // Pair-specific exemptions excuse this hit only; keep walking for deeper occluders.
      if (hasIgnoreFlag(hit) || allowsOcclusionOf(hit, element)) continue;
      if (sharedPreserve3d(element, hit)) continue;
      if (isCrossSceneTransitionOverlap(element, hit)) continue;
      const matte = seenMattes && matteFrameFor(hit);
      if (matte && !seenMattes.has(matte)) seenMattes.set(matte, hit);
      if (isOpaqueOccluder(hit, x, y, element)) return hit;
    }
    return null;
  }

  const OCCLUSION_PROBE_Y_FRACTIONS = [0.25, 0.5, 0.75];
  const OCCLUSION_PROBE_X_FRACTIONS = [0.03, 0.1, 0.2, 0.35, 0.5, 0.65, 0.8, 0.9, 0.97];
  const OCCLUSION_GRID_POINTS =
    OCCLUSION_PROBE_Y_FRACTIONS.length * OCCLUSION_PROBE_X_FRACTIONS.length;

  // Short, atomic text (a label/button/word, no whitespace) reads as a single
  // unit — ANY covered probe point changes what it says, so flag at any hit
  // (the pre-#U10 behaviour). Longer prose survives a nibbled edge; only flag
  // once a real share of it is covered — see `occludedTextIssue`.
  const ATOMIC_LABEL_MAX_CHARS = 16;
  // Default prose floor — callers may lower via auditLayout({ proseCoverageFloor }).
  const DEFAULT_PROSE_COVERAGE_FLOOR = 0.15;

  function isAtomicLabel(text) {
    return text.length > 0 && text.length <= ATOMIC_LABEL_MAX_CHARS && !/\s/.test(text);
  }

  // Sweep a grid across each painted text fragment (three rows, not just the
  // mid-line, so overlays covering only part of a multi-line block are caught).
  // Sampling fragments instead of their union avoids probing empty line gaps.
  // Unlike a
  // first-hit scan, this keeps sampling every point so it can report what
  // fraction of the box is actually covered — a corner nibble on a paragraph
  // reads very differently from a label buried under an overlay. Still
  // returns the first opaque element found, for `containerSelector`.
  function occlusionCoverage(element, textRects) {
    let occluder = null;
    let hits = 0;
    let opaqueHits = 0;
    // Every matte above the text, including where its alpha is clear: a feature narrower than the
    // probe grid (an arm, a mic stand) can hide a word between two probe columns.
    const seenMattes = new Map();
    for (const textRect of textRects) {
      for (const yFraction of OCCLUSION_PROBE_Y_FRACTIONS) {
        const y = textRect.top + textRect.height * yFraction;
        for (const xFraction of OCCLUSION_PROBE_X_FRACTIONS) {
          const x = textRect.left + textRect.width * xFraction;
          const hit = occluderAt(element, x, y, seenMattes);
          if (!hit) continue;
          hits += 1;
          if (!occluder) occluder = hit;
          if (!matteFrameFor(hit)) opaqueHits += 1;
        }
      }
    }
    const judgeByMatte = opaqueHits === 0 && seenMattes.size > 0;
    return {
      occluder: occluder || (judgeByMatte ? seenMattes.values().next().value : null),
      coveredFraction: round(hits / (OCCLUSION_GRID_POINTS * textRects.length)),
      mattes: judgeByMatte ? [...seenMattes.keys()] : [],
    };
  }

  // Thresholds from measuring rendered words against real subject mattes: a word reads as
  // deliberately tucked behind the subject at 30-55% covered, and is lost at 80%, or when it
  // and its neighbour are both half covered.
  const MATTE_WORD_LOST_COVERAGE = 0.8;
  const MATTE_PAIR_LOST_COVERAGE = 0.5;
  const MATTE_MAX_SAMPLES_PER_AXIS = 48;

  function textRangeRects(node, start, end) {
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, end);
    const rects = Array.from(range.getClientRects()).filter(
      (rect) => rect.width > 0.5 && rect.height > 0.5,
    );
    range.detach();
    return rects;
  }

  function wordClientRects(element, nodes = directTextNodes(element)) {
    const words = [];
    for (const node of nodes) {
      for (const match of (node.textContent || "").matchAll(/\S+/g)) {
        const rects = textRangeRects(node, match.index, match.index + match[0].length);
        if (rects.length > 0) words.push({ word: match[0], start: match.index, rects });
      }
    }
    return words;
  }

  function matteSampleCount(length, mattes) {
    const pitch = Math.max(1, Math.min(...mattes.map((matte) => matte.mapping.scaleX)));
    return Math.max(1, Math.min(MATTE_MAX_SAMPLES_PER_AXIS, Math.ceil(length / pitch)));
  }

  // Area-weighted share of the rects under any matte's occluding alpha, sampled at the matte's resolution.
  function matteCoverage(rects, mattes) {
    let coveredArea = 0;
    let totalArea = 0;
    for (const rect of rects) {
      const cols = matteSampleCount(rect.width, mattes);
      const rows = matteSampleCount(rect.height, mattes);
      let covered = 0;
      for (let row = 0; row < rows; row++) {
        const y = rect.top + ((row + 0.5) * rect.height) / rows;
        for (let col = 0; col < cols; col++) {
          const x = rect.left + ((col + 0.5) * rect.width) / cols;
          if (mattes.some((matte) => matteOccludesAt(matte, x, y))) covered += 1;
        }
      }
      const area = rect.width * rect.height;
      coveredArea += (area * covered) / (rows * cols);
      totalArea += area;
    }
    return totalArea > 0 ? round(coveredArea / totalArea) : 0;
  }

  function lostNeighbourPair(words) {
    for (let index = 1; index < words.length; index++) {
      const pair = [words[index - 1], words[index]];
      if (pair.every((word) => word.coverage >= MATTE_PAIR_LOST_COVERAGE)) return pair;
    }
    return null;
  }

  function percent(fraction) {
    return `${Math.round(fraction * 100)}%`;
  }

  function lostWordsMessage(lostWord, pair) {
    if (lostWord) {
      return `"${lostWord.word}" is ${percent(lostWord.coverage)} behind a transparent video's matte.`;
    }
    return `Neighbouring words "${pair[0].word}" and "${pair[1].word}" are ${percent(pair[0].coverage)} and ${percent(pair[1].coverage)} behind a transparent video's matte.`;
  }

  function markMatteWordsLost(issue, lostWord, pair) {
    issue.severity = "error";
    issue.message = lostWordsMessage(lostWord, pair);
    issue.fixHint =
      "Move or resize the text so no word is 80% behind the matte and no two neighbouring words are each half behind it, or mark intentional layering with data-layout-allow-occlusion.";
  }

  // Text behind a cutout is judged per rendered word against the decoded alpha: partial cover is
  // reported as info with its share, a lost word is an error.
  function matteOcclusionIssue(element, time, textRect, text, occluder, mattes) {
    const words = wordClientRects(element).map(({ word, rects }) => ({
      word,
      coverage: matteCoverage(rects, mattes),
    }));
    if (words.length === 0) return null;
    const peak = words.reduce((top, word) => (word.coverage > top.coverage ? word : top));
    if (peak.coverage <= 0) return null;
    const issue = {
      code: "text_occluded",
      severity: "info",
      time,
      selector: uniqueSelectorFor(element),
      containerSelector: uniqueSelectorFor(occluder),
      text,
      message: `Text sits partly behind a transparent video's matte; its most covered word "${peak.word}" is ${percent(peak.coverage)} hidden.`,
      rect: textRect,
      coveredFraction: peak.coverage,
    };
    const lostWord = peak.coverage >= MATTE_WORD_LOST_COVERAGE ? peak : null;
    const pair = lostNeighbourPair(words);
    if (lostWord || pair) markMatteWordsLost(issue, lostWord, pair);
    return { issue, first: words[0], last: words[words.length - 1] };
  }

  // Captions often render one word per element, so the neighbour rule also spans sibling elements.
  function markLostSiblingWords(matteResults) {
    for (const [element, result] of matteResults) {
      const next = element.nextElementSibling && matteResults.get(element.nextElementSibling);
      if (!next) continue;
      const pair = [result.last, next.first];
      if (!pair.every((word) => word.coverage >= MATTE_PAIR_LOST_COVERAGE)) continue;
      for (const { issue } of [result, next]) {
        if (issue.severity !== "error") markMatteWordsLost(issue, null, pair);
      }
    }
  }

  function unreadVideoIssues(time) {
    const issues = [];
    for (const [video, frame] of videoAlphaFrames) {
      if (frame.kind !== "unread") continue;
      issues.push({
        code: "video_alpha_unread",
        severity: "info",
        time,
        selector: uniqueSelectorFor(video),
        message: `Could not read this video's frame alpha (${frame.reason}), so text under it was judged as if the video were opaque.`,
        rect: toRect(video.getBoundingClientRect()),
      });
    }
    return issues;
  }

  // pointer-events:none hides elements from elementFromPoint — both probed text AND occluders.
  function restoreHitTesting(root) {
    const restores = [];
    for (const node of [root, ...root.querySelectorAll("*")]) {
      if (getComputedStyle(node).pointerEvents !== "none") continue;
      const previous = node.style.getPropertyValue("pointer-events");
      const priority = node.style.getPropertyPriority("pointer-events");
      node.style.setProperty("pointer-events", "auto", "important");
      restores.push(() => {
        if (previous) node.style.setProperty("pointer-events", previous, priority);
        else node.style.removeProperty("pointer-events");
      });
    }
    return () => restores.forEach((restore) => restore());
  }

  // No text ink is on screen while every non-whitespace text node sits at ~0 opacity (entrance not started).
  function hasVisibleTextInk(element) {
    const nodes = [element, ...element.querySelectorAll("*")];
    for (const node of nodes) {
      if (!directTextNodes(node).some((textNode) => textNode.textContent.trim())) continue;
      if (opacityChain(node) >= 0.05) return true;
    }
    return false;
  }

  const COMPOSITION_HOST = "[data-composition-src], [data-composition-id], [data-composition-file]";

  // The global window [start, end) the element's own timed clip is on screen, or null when any timing
  // up the chain is not a plain number. Each timed composition host moves its children's clock to its
  // start minus its in-point, and an in-point host cuts them to its own slot (startResolver.ts).
  function nonNegativeNumber(value) {
    const number = value === null || value.trim() === "" ? NaN : Number(value);
    return Number.isFinite(number) && number >= 0 ? number : null;
  }

  // The runtime moves a sub-composition's data-duration to data-hf-authored-duration (runtime/init.ts).
  function authoredDuration(element) {
    return Number(
      element.getAttribute("data-duration") ?? element.getAttribute("data-hf-authored-duration"),
    );
  }

  function clipLifetime(element) {
    const own = element.closest("[data-start]");
    if (!own) return null;
    const start = Number(own.getAttribute("data-start"));
    const duration = authoredDuration(own);
    if (!Number.isFinite(start) || !(duration > 0)) return null;
    const hosts = [];
    for (let host = own.parentElement; host; host = host.parentElement) {
      if (host.matches(COMPOSITION_HOST) && host.hasAttribute("data-start")) hosts.unshift(host);
    }
    let offset = 0;
    let cutStart = -Infinity;
    let cutEnd = Infinity;
    for (const host of hosts) {
      const hostStart = Number(host.getAttribute("data-start"));
      if (!Number.isFinite(hostStart)) return null;
      const inPoint =
        nonNegativeNumber(host.getAttribute("data-playback-start")) ??
        nonNegativeNumber(host.getAttribute("data-media-start")) ??
        0;
      if (inPoint > 0) {
        const hostEnd = Number(host.getAttribute("data-end"));
        const hostDuration = authoredDuration(host) || hostEnd - hostStart;
        cutStart = Math.max(cutStart, offset + hostStart);
        if (hostDuration > 0) cutEnd = Math.min(cutEnd, offset + hostStart + hostDuration);
      }
      offset += hostStart - inPoint;
    }
    const from = Math.max(start + offset, cutStart);
    return { start: from, end: Math.max(from, Math.min(start + duration + offset, cutEnd)) };
  }

  // text_occluded: atomic labels flag at any hit; prose needs coveredFraction >= proseCoverageFloor (default 0.15).
  function occludedTextIssue(element, time, proseCoverageFloor, matteResults) {
    if (hasAllowOcclusionFlag(element)) return null;
    if (!hasVisibleTextInk(element)) return null;
    const rawRects = textClientRects(element, true).map(toRect);
    const fallbackRect = rawRects.length === 0 ? textRectFor(element, true) : null;
    const sourceRects = rawRects.length > 0 ? rawRects : fallbackRect ? [fallbackRect] : [];
    if (sourceRects.length === 0) return null;
    const textRects = cropToPainted(element, sourceRects);
    const textRect = unionRects(textRects);
    if (!textRect) return null;
    const text = textContentFor(element, true);
    const { occluder, coveredFraction, mattes } = occlusionCoverage(element, textRects);
    if (!occluder) return null;
    if (mattes.length > 0) {
      const result = matteOcclusionIssue(element, time, textRect, text, occluder, mattes);
      if (result) matteResults.set(element, result);
      return result ? result.issue : null;
    }
    if (!isAtomicLabel(text) && coveredFraction < proseCoverageFloor) return null;
    return {
      code: "text_occluded",
      severity: "error",
      time,
      selector: uniqueSelectorFor(element),
      containerSelector: uniqueSelectorFor(occluder),
      text,
      message: "Text is hidden beneath an opaque element.",
      rect: textRect,
      coveredFraction,
      fixHint:
        "Give the text its own zone, raise its stacking order above the covering element, or mark intentional layering with data-layout-allow-occlusion.",
    };
  }

  // text_over_face: headless Chrome has no face detector, so the audit only reports which text is
  // painted in front of which opaque video and where that video's frame lands; Node finds the
  // faces in the file and judges the cover (utils/textOverFace.ts).
  const FACE_PROBE_MAX_COLUMNS = 16;
  let faceVideoKinds = new Map();
  let textOverVideo = { time: Number.NaN, candidates: [] };

  // Kept apart from videoAlphaFrames: a frame that cannot be read here is skipped, never reported
  // as judged opaque.
  function faceVideoKind(video) {
    let kind = faceVideoKinds.get(video);
    if (!kind) {
      const frame = videoAlphaFrames.get(video) || readVideoAlphaFrame(video);
      const cutout = frame.kind === "matte" && !hasOpaqueBackground(getComputedStyle(video));
      kind = cutout ? "cutout" : frame.kind === "unread" ? "unread" : "opaque";
      faceVideoKinds.set(video, kind);
    }
    return kind;
  }

  // The opaque video the text is painted directly in front of at (x, y). Null where something
  // opaque above hides the text, where the text sits on an opaque panel, and where the video's
  // frame cannot be read or mapped. A transparent cutout beneath the text is looked through to the
  // video under it; text inside the box of one above it is text_occluded's to judge, because the
  // cutout repaints its subject, face included, over the text.
  function videoBeneathTextAt(element, x, y, rootRect) {
    let beneath = false;
    for (const hit of document.elementsFromPoint(x, y)) {
      if (!isForeignElement(element, hit)) {
        if (fillsCanvas(hit, rootRect) && hidesWholly(hit)) return null;
        beneath = true;
        continue;
      }
      if (hasIgnoreFlag(hit)) continue;
      const media = authoredElement(hit);
      if (media.tagName === "VIDEO" && opacityChain(hit) >= OCCLUDING_ALPHA) {
        const kind = faceVideoKind(media);
        if (kind === "cutout" && beneath) continue;
        if (kind === "cutout" || !beneath) return null;
        return kind === "opaque" ? media : null;
      }
      if (isOpaqueOccluder(hit, x, y, element)) return null;
    }
    return null;
  }

  // The stretches of one word box in front of a video, probed in columns half a line high, so a
  // word that runs off the video or under an opaque element counts only for the part in front.
  function wordPiecesOverVideo(element, rect, rootRect, add) {
    const columns = Math.max(
      1,
      Math.min(FACE_PROBE_MAX_COLUMNS, Math.round((2 * rect.width) / rect.height)),
    );
    const step = rect.width / columns;
    const y = rect.top + rect.height / 2;
    let run = null;
    for (let column = 0; column <= columns; column++) {
      const video =
        column < columns
          ? videoBeneathTextAt(element, rect.left + (column + 0.5) * step, y, rootRect)
          : null;
      if (run && run.video !== video) {
        add(run.video, {
          x: round(rect.left + run.from * step),
          y: round(rect.top),
          width: round((column - run.from) * step),
          height: round(rect.height),
        });
        run = null;
      }
      if (video && !run) run = { video, from: column };
    }
  }

  // Where the video's whole frame lands after object-fit and object-position (it can spill past
  // the element's box, which crops it), and the part of the box the canvas shows.
  function videoPlacement(video, rootRect) {
    const size = heldFrameSize(video) ?? { width: video.videoWidth, height: video.videoHeight };
    const mapping = paintedSourceMapping(video, size.width, size.height);
    if (!mapping) return null;
    const { rect, offsets, paintedWidth, paintedHeight } = mapping;
    const left = Math.max(rect.left, rootRect.left);
    const top = Math.max(rect.top, rootRect.top);
    const right = Math.min(rect.right, rootRect.right);
    const bottom = Math.min(rect.bottom, rootRect.bottom);
    if (right <= left || bottom <= top) return null;
    return {
      selector: uniqueSelectorFor(video),
      src: video.currentSrc || video.src || "",
      mediaTime: video.currentTime,
      box: {
        x: round(left),
        y: round(top),
        width: round(right - left),
        height: round(bottom - top),
      },
      frame: {
        x: round(mapping.flipX ? rect.right - offsets.x - paintedWidth : rect.left + offsets.x),
        y: round(mapping.flipY ? rect.bottom - offsets.y - paintedHeight : rect.top + offsets.y),
        width: round(paintedWidth),
        height: round(paintedHeight),
      },
      flipX: mapping.flipX,
      flipY: mapping.flipY,
    };
  }

  function textOverVideoCandidates(element, videoRects, rootRect) {
    if (videoRects.length === 0 || typeof document.elementsFromPoint !== "function") return [];
    if (authoredElement(element).closest("[data-layout-allow-on-face]")) return [];
    if (opacityChain(element) < OCCLUDING_ALPHA) return [];
    const textRect = textRectFor(element, true);
    if (!textRect || !videoRects.some((rect) => intersectionArea(textRect, rect) > 0)) return [];
    const piecesByVideo = new Map();
    const add = (video, piece) => {
      const pieces = piecesByVideo.get(video);
      if (pieces) pieces.push(piece);
      else piecesByVideo.set(video, [piece]);
    };
    for (const { rects } of wordClientRects(element)) {
      for (const rect of rects) wordPiecesOverVideo(element, rect, rootRect, add);
    }
    const candidates = [];
    for (const [video, wordRects] of piecesByVideo) {
      const placement = videoPlacement(video, rootRect);
      if (!placement || !placement.src) continue;
      candidates.push({
        ...candidateAnchor(element),
        text: textContentFor(element, true),
        rect: textRect,
        wordRects,
        video: placement,
      });
    }
    return candidates;
  }

  // graphic_over_face: the cards and pictures painted in front of an opaque video, as the cells of a
  // grid over what the video shows. Node measures them against the faces, as it does the words.
  const FACE_GRID_CELLS = 48;
  // One graphic over this much of the video is a cutaway, and hides the speaker on purpose.
  const CUTAWAY_SHARE = 0.75;

  function anyLayer(element, isEnd, test) {
    for (let current = element; current && !isEnd(current); current = current.parentElement) {
      if (test(getComputedStyle(current))) return true;
    }
    return false;
  }

  function isBlurred(video, root) {
    return anyLayer(
      video,
      (layer) => layer === root,
      ({ filter }) => (filter || "").includes("blur("),
    );
  }

  // A blended graphic lets the video through, however solid its own colour is.
  function isBlended(element, video) {
    return anyLayer(
      element,
      (layer) => layer.contains(video),
      ({ mixBlendMode }) => !!mixBlendMode && mixBlendMode !== "normal",
    );
  }

  // Unlike an <img>, a CSS picture's clear parts cannot be read. Only a JPEG is known to have none.
  function mayHaveClearParts(element) {
    const { backgroundImage, backgroundColor } = getComputedStyle(element);
    if (element.tagName === "IMG" || !(backgroundImage || "").includes("url(")) return false;
    return (
      !/\.jpe?g\b|data:image\/jpeg/i.test(backgroundImage) && colorAlpha(backgroundColor) <= 0.6
    );
  }

  function mayCoverVideo(hit, video) {
    const media = authoredElement(hit);
    if (hasIgnoreFlag(hit) || media.closest("[data-layout-allow-on-face]")) return false;
    if (media.tagName !== "VIDEO") return !mayHaveClearParts(hit);
    // A cutout repaints the speaker, and a copy of the take over its own backdrop shows the face again.
    return faceVideoKind(media) === "opaque" && media.currentSrc !== video.currentSrc;
  }

  function stopAlphas(layer) {
    return (layer.match(new RegExp(`${COLOR_FN}|transparent`, "gi")) ?? []).map(stopAlpha);
  }

  // A scrim or a vignette: every layer of its background is a gradient that fades out.
  function isScrim(element) {
    const { backgroundImage, backgroundColor } = getComputedStyle(element);
    if (RASTER_TAGS.has(element.tagName) || !(backgroundImage || "").includes("gradient("))
      return false;
    const fades = (layer) =>
      layer.includes("gradient(") && stopAlphas(layer).some((stop) => stop <= 0.2);
    return colorAlpha(backgroundColor) <= 0.6 && splitTopLevelCommas(backgroundImage).every(fades);
  }

  // Every graphic that hides this point of the video, the front one first.
  function graphicsOverVideoAt(video, x, y, counts = () => true) {
    const graphics = [];
    for (const hit of document.elementsFromPoint(x, y)) {
      if (authoredElement(hit) === video) return graphics;
      if (!counts(hit) || !isOpaqueOccluder(hit, x, y, video)) continue;
      if (hit.contains(video)) return [];
      // A cutout repaints the speaker over whatever is beneath it.
      const media = authoredElement(hit);
      if (media.tagName === "VIDEO" && faceVideoKind(media) === "cutout") return graphics;
      if (!isScrim(hit) && !isBlended(hit, video)) graphics.push(hit);
    }
    return [];
  }

  // The panel a chip, an icon or a photo sits on, so one card is one graphic.
  function wholeGraphic(element, video, rootRect) {
    let whole = element;
    for (
      let current = element.parentElement;
      current && !current.contains(video);
      current = current.parentElement
    ) {
      if (!hasOpaqueBackground(getComputedStyle(current)) || isScrim(current)) continue;
      if (!fillsCanvas(current, rootRect) || hidesWholly(current)) whole = current;
    }
    return whole;
  }

  // A scene, also while it slides or wipes in, or a shade over the whole picture. Never a card.
  function fillsCanvas(element, rootRect) {
    const { width, height } = element.getBoundingClientRect();
    const share = (width * height) / (rootRect.width * rootRect.height);
    return element.tagName !== "CANVAS" && share >= COVER_CANVAS_SHARE;
  }

  // Whether nothing shows through anywhere, where hasOpaqueBackground asks for the strongest part.
  function hidesWholly(element) {
    if (element.tagName === "VIDEO") return faceVideoKind(element) !== "cutout";
    if (RASTER_TAGS.has(element.tagName)) return true;
    const style = getComputedStyle(element);
    if (style.backgroundClip === "text" || hasMaskValue(style.maskImage)) return false;
    if (style.mixBlendMode && style.mixBlendMode !== "normal") return false;
    if (opacityChain(element) < OCCLUDING_ALPHA) return false;
    const image = style.backgroundImage || "";
    const solid = (layer) =>
      layer.includes("gradient(") && stopAlphas(layer).every((stop) => stop > 0.6);
    return (
      colorAlpha(style.backgroundColor) > 0.6 ||
      image.includes("url(") ||
      splitTopLevelCommas(image).some(solid)
    );
  }

  // Each graphic in front, with the runs of cells it covers. None once a graphic at any depth is a cutaway.
  function graphicCellsOver(
    video,
    box,
    rootRect,
    gridCells = FACE_GRID_CELLS,
    hitsAt = graphicsOverVideoAt,
  ) {
    const size = Math.max(box.width, box.height) / gridCells;
    const columns = Math.max(1, Math.round(box.width / size));
    const rows = Math.max(1, Math.round(box.height / size));
    const width = box.width / columns;
    const height = box.height / rows;
    const layers = new Map();
    const inFront = new Map();
    const layerOf = (hit) => {
      const element = wholeGraphic(authoredElement(hit), video, rootRect);
      const known = layers.get(element);
      if (known) return known;
      const full = fillsCanvas(element, rootRect);
      const layer = { element, full, solid: hidesWholly(element), cells: 0 };
      layers.set(element, layer);
      return layer;
    };
    for (let row = 0; row < rows; row++) {
      let last = null;
      for (let column = 0; column < columns; column++) {
        const x = box.x + (column + 0.5) * width;
        const y = box.y + (row + 0.5) * height;
        const hits = mayHitForeign(video, x, y) ? hitsAt(video, x, y) : [];
        const stack = hits.map(layerOf);
        for (const layer of new Set(stack)) layer.cells += 1;
        const onScene = stack.some(({ full, solid }) => full && solid);
        const front = hits.findIndex((hit, at) => !stack[at].full && mayCoverVideo(hit, video));
        const graphic = !onScene && stack[front]?.element;
        if (graphic && last?.graphic === graphic) last.run.width += width;
        else if (graphic) {
          const run = { x: box.x + column * width, y: box.y + row * height, width, height };
          inFront.set(graphic, [...(inFront.get(graphic) ?? []), run]);
          last = { graphic, run };
        } else last = null;
      }
    }
    const isCutaway = [...layers.values()].some(
      ({ solid, cells }) => solid && cells >= CUTAWAY_SHARE * rows * columns,
    );
    return isCutaway ? new Map() : inFront;
  }

  function graphicsOverVideoCandidates(video, root, rootRect) {
    if (!isVisibleElement(video, OCCLUDING_ALPHA) || isBlurred(video, root)) return [];
    const placement = videoPlacement(video, rootRect);
    if (!placement || !placement.src) return [];
    const graphics = graphicCellsOver(video, placement.box, rootRect);
    if (graphics.size === 0 || faceVideoKind(video) !== "opaque") return [];
    return [...graphics].map(([element, runs]) => ({
      ...candidateAnchor(element),
      kind: "graphic",
      element,
      text: textContentFor(element, true),
      rect: toRect(element.getBoundingClientRect()),
      wordRects: runs.map((run) => ({
        x: round(run.x),
        y: round(run.y),
        width: round(run.width),
        height: round(run.height),
      })),
      video: placement,
    }));
  }

  // What but another video is in front of part of a video, read without a decoded frame.
  function graphicsInFront(root, rootRect) {
    const inFront = (video, x, y) =>
      graphicsOverVideoAt(video, x, y, ({ tagName }) => tagName !== "VIDEO");
    return Array.from(root.querySelectorAll("video")).flatMap((video) => {
      if (!isVisibleElement(video, OCCLUDING_ALPHA)) return [];
      const rect = onCanvasRect(video, rootRect);
      if (!rect) return [];
      const box = { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
      return [...graphicCellsOver(video, box, rootRect, 16, inFront).keys()].map((graphic) => {
        const { top, height } = graphic.getBoundingClientRect();
        return { selector: uniqueSelectorFor(graphic), middle: top + height / 2 };
      });
    });
  }

  function overVideoCandidates(elements, root, rootRect) {
    if (typeof document.elementsFromPoint !== "function") return [];
    const videos = Array.from(root.querySelectorAll("video"));
    const videoRects = videos.map((video) => video.getBoundingClientRect());
    const graphics = videos.flatMap((video) => graphicsOverVideoCandidates(video, root, rootRect));
    const texts = elements
      .filter((element) => hasOwnTextCandidate(element))
      .flatMap((element) =>
        textOverVideoCandidates(element, videoRects, rootRect).map((candidate) => {
          const card = graphics.find(
            (graphic) =>
              graphic.element.contains(element) &&
              graphic.video.selector === candidate.video.selector,
          );
          return card ? { ...candidate, card: card.selector } : candidate;
        }),
      );
    return [...texts, ...graphics.map(({ element: _element, ...candidate }) => candidate)];
  }

  // canvas_covered: an opaque element over most of the canvas with every other painted clip beneath it.
  const COVER_CANVAS_SHARE = 0.9;
  const COVERED_CONTENT_SHARE = 0.9;

  function paintsOwnContent(element) {
    return (
      hasOwnTextCandidate(element, true) ||
      FRAME_MEDIA_TAGS.has(element.tagName.toUpperCase()) ||
      hasPaint(getComputedStyle(element))
    );
  }

  function onCanvasRect(element, rootRect) {
    const rect = toRect(element.getBoundingClientRect());
    const left = Math.max(rect.left, rootRect.left);
    const top = Math.max(rect.top, rootRect.top);
    const right = Math.min(rect.right, rootRect.right);
    const bottom = Math.min(rect.bottom, rootRect.bottom);
    return right > left && bottom > top
      ? rectFromOrigin(left, top, right - left, bottom - top)
      : null;
  }

  // Topmost first, and a centre probe before the grid: a backdrop under its content clears on the first clip.
  function isBuried(element, rootRect) {
    const rect = onCanvasRect(element, rootRect);
    if (!rect) return true;
    if (!occluderAt(element, rect.left + rect.width / 2, rect.top + rect.height / 2)) return false;
    return occlusionCoverage(element, [rect]).coveredFraction >= COVERED_CONTENT_SHARE;
  }

  function spansCanvas(element, rootRect) {
    const rect = toRect(element.getBoundingClientRect());
    return intersectionArea(rect, rootRect) >= rectArea(rootRect) * COVER_CANVAS_SHARE;
  }

  function visibleElementsIn(root) {
    return Array.from(root.querySelectorAll("*")).filter((element) =>
      isVisibleElement(element, 0.05),
    );
  }

  // Only frame 0 asks: the craft sweep samples at 8 fps and the scan restores hit testing on every node.
  function canvasCoverAt(root, rootRect) {
    const restoreHits = restoreHitTesting(root);
    try {
      return canvasCoveredIssue(root, rootRect, visibleElementsIn(root), 0);
    } finally {
      restoreHits();
    }
  }

  function canvasCoveredIssue(root, rootRect, elements, time) {
    for (const cover of elements) {
      if (cover === root || hasAllowOcclusionFlag(cover) || !spansCanvas(cover, rootRect)) continue;
      if (isBuried(cover, rootRect)) continue;
      // A buried backdrop is not a lost clip: full-frame b-roll over a background is the film.
      const beneath = elements.filter(
        (element) =>
          element !== cover &&
          !element.contains(cover) &&
          paintsOwnContent(element) &&
          !spansCanvas(element, rootRect) &&
          onCanvasRect(element, rootRect) !== null,
      );
      if (
        beneath.length === 0 ||
        !beneath.reverse().every((element) => isBuried(element, rootRect))
      )
        continue;
      // Last: an opaque check reads a video's frame, which a backdrop under its content never needs.
      const matte = matteFrameFor(cover);
      if (matte && matteCoverage([rootRect], [matte]) < COVER_CANVAS_SHARE) continue;
      const rect = toRect(cover.getBoundingClientRect());
      if (!isOpaqueOccluder(cover, rect.left + rect.width / 2, rect.top + rect.height / 2, root))
        continue;
      return {
        code: "canvas_covered",
        severity: "error",
        time,
        selector: uniqueSelectorFor(cover),
        message:
          "An opaque element covers the canvas above every other visible clip, so the frame shows only it.",
        rect: toRect(cover.getBoundingClientRect()),
        fixHint:
          "Move the full-frame element below the content (earlier in the DOM or a lower z-index / track), or mark a deliberate full-frame card with data-layout-allow-occlusion.",
      };
    }
    return null;
  }

  function layoutOffset(element) {
    let left = 0;
    let top = 0;
    for (let current = element; current instanceof HTMLElement; current = current.offsetParent) {
      left += current.offsetLeft;
      top += current.offsetTop;
      if (current !== element) {
        left += current.clientLeft;
        top += current.clientTop;
      }
    }
    return { left, top };
  }

  function ancestorBackgroundPaintsText(element, textRect) {
    // Chromium 150+ includes independently painted descendants in text masks;
    // older builds drop their glyphs: https://github.com/heygen-com/hyperframes/issues/5117.
    const chromium = window.navigator.userAgent.match(/(?:HeadlessChrome|Chrome)\/(\d+)/);
    const chromiumVersion = chromium ? Number(chromium[1]) : 0;
    if (!chromiumVersion || !(element instanceof HTMLElement)) return false;

    for (
      let ancestor = element.parentElement;
      ancestor instanceof HTMLElement;
      ancestor = ancestor.parentElement
    ) {
      const style = getComputedStyle(ancestor);
      const clips = splitTopLevelCommas(
        style.webkitBackgroundClip || style.backgroundClip || "border-box",
      ).map((clip) => clip.trim());
      if (!clips.includes("text")) continue;
      if (chromiumVersion < 150 && hasIndependentTextPaint(element, ancestor)) continue;
      // Chromium builds the mask before descendant transforms, so moving the
      // child must not move its glyphs out of the mask for this check.
      const offset = layoutOffset(element);
      const parentOffset = layoutOffset(ancestor);
      const elementRect = element.getBoundingClientRect();
      const scaleX = elementRect.width > 0 ? element.offsetWidth / elementRect.width : 1;
      const scaleY = elementRect.height > 0 ? element.offsetHeight / elementRect.height : 1;
      const backgroundRect = rectFromOrigin(0, 0, ancestor.offsetWidth, ancestor.offsetHeight);
      const overlaps =
        element.offsetWidth > 0 && element.offsetHeight > 0
          ? textClientRects(element, true).some((rect) => {
              const layoutRect = rectFromOrigin(
                offset.left - parentOffset.left + (rect.left - elementRect.left) * scaleX,
                offset.top - parentOffset.top + (rect.top - elementRect.top) * scaleY,
                rect.width * scaleX,
                rect.height * scaleY,
              );
              return intersectionArea(layoutRect, backgroundRect) > 0;
            })
          : !overflowFor(textRect, ancestor.getBoundingClientRect(), 2);
      if (!overlaps) continue;

      const images = splitTopLevelCommas(style.backgroundImage || "none");
      const imagePaints = images.some(
        (image, index) =>
          clips[index % clips.length] === "text" &&
          (/url\(/i.test(image) ||
            (/(?:linear|radial|conic)-gradient\(/i.test(image) && gradientMaxAlpha(image) > 0.05)),
      );
      const colorPaints =
        clips[(images.length - 1) % clips.length] === "text" &&
        colorAlpha(style.backgroundColor || "rgba(0, 0, 0, 0)") > 0.05;
      if (imagePaints || colorPaints) return true;
    }
    return false;
  }

  // Plain descendants share a text mask on older Chromium; independently
  // painted descendants do not. Check the whole path to the mask, including
  // wrappers: https://github.com/chromium/chromium/blob/148.0.7778.97/third_party/blink/renderer/core/layout/layout_inline.cc.
  function hasIndependentTextPaint(element, background) {
    for (let current = element; current !== background; current = current.parentElement) {
      const style = getComputedStyle(current);
      if (style.position && style.position !== "static") return true;
      if (Number.parseFloat(style.opacity || "1") < 1) return true;
      const isInline = style.display === "inline";
      if (
        [
          style.filter,
          style.backdropFilter,
          style.webkitBackdropFilter,
          style.maskImage,
          style.webkitMaskImage,
          style.clipPath,
          style.webkitClipPath,
          style.viewTransitionName,
        ].some((value) => value && value !== "none")
      )
        return true;
      if (
        !isInline &&
        [style.transform, style.translate, style.rotate, style.scale, style.perspective].some(
          (value) => value && value !== "none",
        )
      )
        return true;
      if (style.isolation === "isolate") return true;
      if (style.mixBlendMode && style.mixBlendMode !== "normal") return true;
      if (
        !isInline &&
        (style.backfaceVisibility === "hidden" || style.transformStyle === "preserve-3d")
      )
        return true;
      if (!isInline && /\b(?:paint|layout|content|strict)\b/.test(style.contain || "")) return true;
      if (style.contentVisibility && style.contentVisibility !== "visible") return true;
      if (
        (style.willChange || "")
          .split(",")
          .some(
            (property) =>
              /^(?:opacity|filter|backdrop-filter|position|isolation|mix-blend-mode|mask|mask-image|clip-path)$/.test(
                property.trim(),
              ) ||
              (!isInline &&
                /^(?:transform|translate|rotate|scale|perspective)$/.test(property.trim())),
          )
      )
        return true;
      if (style.zIndex && style.zIndex !== "auto" && current.parentElement) {
        const display = getComputedStyle(current.parentElement).display;
        if (/^(?:inline-)?(?:flex|grid)$/.test(display)) return true;
      }
    }
    return false;
  }

  // A shadow layer draws the glyph shapes in its own colour, so a visible one
  // keeps transparent-fill text legible.
  function textShadowPaints(textShadow) {
    if (!textShadow || textShadow === "none") return false;
    return splitTopLevelCommas(textShadow).some((layer) => colorAlpha(layer) > 0.05);
  }

  // Text whose glyphs paint with an effectively transparent fill renders
  // invisibly even though the element, its box, opacity and color all read as
  // present — so geometry/occlusion/contrast audits miss it (contrast reads
  // `color`, not the fill that actually paints). `-webkit-text-fill-color`
  // overrides `color` for the glyph fill AND inherits, so a parent's
  // `transparent` fill silently blanks descendant text that has its own opaque
  // `color`. Its computed value already resolves to `color` when unset, so it
  // is the effective fill directly. Clipped text (`background-clip: text`)
  // legitimately uses a transparent fill — BUT only when a background actually
  // paints the glyphs; a `background-clip: text` with no gradient/image and no
  // opaque background-color paints nothing, so it stays reportable.
  function invisibleTextIssue(element, time) {
    const textRect = textRectFor(element, true);
    if (!textRect) return null;
    const text = textContentFor(element, true);
    if (!text) return null;
    const cs = getComputedStyle(element);
    // Vendor computed-style props are read by property (camelCase), matching
    // the rest of this script; `webkitTextFillColor` computes to `color` when
    // unset, so it is the effective fill directly.
    if (textFillAlpha(cs) > 0.05) return null;
    if (
      Number.parseFloat(cs.webkitTextStrokeWidth) > 0 &&
      colorAlpha(cs.webkitTextStrokeColor) > 0.05
    )
      return null;
    if (textShadowPaints(cs.textShadow)) return null;
    const clip = cs.webkitBackgroundClip || cs.backgroundClip || "";
    if (/text/i.test(clip)) {
      const bgImage = cs.backgroundImage || "none";
      const paintsGlyphs =
        bgImage !== "none" || colorAlpha(cs.backgroundColor || "rgba(0, 0, 0, 0)") > 0.05;
      // A usable clipped background fills the glyphs — legitimate gradient/solid
      // clipped text. If nothing paints, fall through and report it.
      if (paintsGlyphs) return null;
    }
    if (ancestorBackgroundPaintsText(element, textRect)) return null;
    return {
      code: "text_not_painted",
      severity: "error",
      time,
      selector: uniqueSelectorFor(element),
      text,
      message:
        "Text paints with an effectively transparent fill (-webkit-text-fill-color / color), so its glyphs are invisible.",
      rect: textRect,
      fixHint:
        "Set an explicit, opaque `color` on the text — and an explicit `-webkit-text-fill-color` if an ancestor makes the fill transparent. If the transparency is intentional gradient text, add `background-clip: text`.",
    };
  }

  // Attachment allowance: callouts/tooltips legitimately hang near (not inside) their anchor.
  const ESCAPE_INTERSECTION_FRACTION = 0.3;
  const ESCAPE_MIN_CHILD_AREA = 2500;

  function edgeGap(child, parent) {
    const dx = Math.max(parent.left - child.right, 0, child.left - parent.right);
    const dy = Math.max(parent.top - child.bottom, 0, child.top - parent.bottom);
    return Math.sqrt(dx * dx + dy * dy);
  }

  // An absolute element rendering far outside its offset parent was positioned in the wrong frame.
  function escapedContainerIssues(root, time) {
    const issues = [];
    const flagged = new Set();
    for (const element of Array.from(root.querySelectorAll("*"))) {
      if (!isVisibleElement(element) || hasAllowOverflowFlag(element)) continue;
      if (getComputedStyle(element).position !== "absolute") continue;
      const parent = element.offsetParent;
      if (!parent || parent === document.body || parent === root || !isVisibleElement(parent)) {
        continue;
      }
      const childRect = toRect(element.getBoundingClientRect());
      if (rectArea(childRect) < ESCAPE_MIN_CHILD_AREA) continue;
      const parentRect = toRect(parent.getBoundingClientRect());
      const visible = intersectionArea(childRect, parentRect);
      if (visible >= rectArea(childRect) * ESCAPE_INTERSECTION_FRACTION) continue;
      // Fully detached but hugging the parent = a callout/tooltip; touching yet mostly outside = drift.
      const allowance = Math.max(48, Math.min(childRect.width, childRect.height) / 2);
      if (visible <= 0 && edgeGap(childRect, parentRect) <= allowance) continue;
      flagged.add(element);
      issues.push({
        code: "escaped_container",
        severity: "warning",
        time,
        selector: uniqueSelectorFor(element),
        containerSelector: uniqueSelectorFor(parent),
        text: textContentFor(element),
        message:
          "Positioned element renders far outside its offset parent — its coordinates were likely computed in a different frame (canvas/viewport pixels).",
        rect: childRect,
        containerRect: parentRect,
        fixHint:
          "Compute left/top in the offset parent's frame (subtract its rect), or mark intentional placement with data-layout-allow-overflow.",
      });
    }
    return { issues, flagged };
  }

  // A gradient reads as content when any stop is solid; all-translucent stops are glows/vignettes.
  function gradientHasOpaqueStop(image) {
    const colors =
      image.match(new RegExp(`${COLOR_FN}|#[0-9a-f]{3,8}|\\btransparent\\b`, "gi")) || [];
    return colors.some((color) => !/^transparent$/i.test(color) && colorAlpha(color) >= 0.6);
  }

  function isPaintedPanel(element) {
    if (FRAME_MEDIA_TAGS.has(element.tagName.toUpperCase())) return false;
    const style = getComputedStyle(element);
    const image = style.backgroundImage || "none";
    if (image.includes("url(")) return true;
    if (image !== "none" && gradientHasOpaqueStop(image)) return true;
    if (!isTransparentColor(style.backgroundColor) && colorAlpha(style.backgroundColor) > 0.05) {
      return true;
    }
    return (
      parsePx(style.borderTopWidth) +
        parsePx(style.borderRightWidth) +
        parsePx(style.borderBottomWidth) +
        parsePx(style.borderLeftWidth) >
      0
    );
  }

  // Canvas-breach floor: entrance nudges stay quiet; matches the connector threshold scale.
  const PANEL_BREACH_FLOOR_PX = 24;
  const PANEL_BREACH_FLOOR_FRACTION = 0.025;
  // Compact pills/badges with text and standalone SVGs visibly clip well below the hero panel floor.
  const COMPACT_EDGE_CROP_FLOOR_PX = 8;
  const STANDALONE_SVG_MIN_AREA = 2500;
  // A hero-sized panel stuck on the edge is drift; a small painted bleed is usually decoration.
  const PANEL_HERO_AREA_FRACTION = 0.1;
  const SVG_ART_SELECTOR =
    "path, circle, rect, polygon, polyline, ellipse, line, text, image, use, foreignObject";

  // Union visible drawn children, clipped to the <svg> viewport when overflow clips.
  function standaloneSvgArtRect(element) {
    if (element.tagName.toLowerCase() !== "svg" || element.ownerSVGElement) return null;
    const rects = [];
    for (const child of Array.from(element.querySelectorAll(SVG_ART_SELECTOR))) {
      if (child.closest(CONNECTOR_SKIP_CONTAINERS) || !isVisibleElement(child)) continue;
      rects.push(toRect(child.getBoundingClientRect()));
    }
    const art = unionRects(rects);
    if (!art) return null;
    const clip = overflowRegion(element, getComputedStyle(element));
    return clip ? cropRect(art, clip) : art;
  }

  function hasFlaggedAncestor(element, flagged) {
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      if (flagged.has(parent)) return true;
    }
    return false;
  }

  // Hero panels cede only on direct text breach; compact text pills cede on any descendant text breach.
  function hasBreachingText(element, rootRect, tolerance, includeDescendants) {
    const nodes = includeDescendants
      ? [element, ...Array.from(element.querySelectorAll("*"))]
      : [element];
    for (const node of nodes) {
      if (!hasOwnTextCandidate(node, true)) continue;
      const textRect = textRectFor(node, true);
      if (textRect && overflowFor(textRect, rootRect, tolerance)) return true;
    }
    return false;
  }

  function edgeCropCandidate(element, rootRect, rootArea, floor, compactFloor) {
    const painted = isPaintedPanel(element);
    const artRect = painted ? null : standaloneSvgArtRect(element);
    if (!painted && !artRect) return null;
    const rect = artRect || toRect(element.getBoundingClientRect());
    const area = rectArea(rect);
    if (area >= rootArea * 0.95 || intersectionArea(rect, rootRect) <= 0) return null;
    if (artRect && area < STANDALONE_SVG_MIN_AREA) return null;
    const text = textContentFor(element);
    const isHero = area >= rootArea * PANEL_HERO_AREA_FRACTION;
    const compactTextPanel = painted && text.length > 0 && !isHero;
    const breachFloor = compactTextPanel || artRect ? compactFloor : floor;
    const overflow = overflowFor(rect, rootRect, breachFloor);
    if (!overflow) return null;
    return {
      rect,
      overflow,
      text,
      compactTextPanel,
      standaloneSvg: Boolean(artRect),
      severity: isHero || compactTextPanel || artRect ? "warning" : "info",
    };
  }

  // Painted panels and standalone SVGs breaching the canvas: text is canvas_overflow's, media is frame_out_of_frame's.
  function panelOutOfCanvasIssues(root, rootRect, time, tolerance, escapedElements) {
    const issues = [];
    const floor = Math.max(
      PANEL_BREACH_FLOOR_PX,
      Math.min(rootRect.width, rootRect.height) * PANEL_BREACH_FLOOR_FRACTION,
    );
    const compactFloor = Math.max(COMPACT_EDGE_CROP_FLOOR_PX, tolerance);
    const rootArea = rectArea(rootRect);
    const flagged = new Set();
    for (const element of Array.from(root.querySelectorAll("*"))) {
      if (!isVisibleElement(element) || hasAllowOverflowFlag(element)) continue;
      if (escapedElements.has(element)) continue;
      const candidate = edgeCropCandidate(element, rootRect, rootArea, floor, compactFloor);
      if (!candidate) continue;
      if (hasBreachingText(element, rootRect, tolerance, candidate.compactTextPanel)) continue;
      if (hasFlaggedAncestor(element, flagged)) {
        flagged.add(element);
        continue;
      }
      flagged.add(element);
      issues.push({
        code: "panel_out_of_canvas",
        severity: candidate.severity,
        time,
        selector: uniqueSelectorFor(element),
        containerSelector: uniqueSelectorFor(root),
        text: candidate.text.slice(0, 48),
        message: candidate.standaloneSvg
          ? "SVG graphic extends outside the composition canvas."
          : "Painted panel extends outside the composition canvas.",
        rect: candidate.rect,
        containerRect: rootRect,
        overflow: candidate.overflow,
        fixHint: candidate.standaloneSvg
          ? "Move or resize the SVG inward, or mark intentional off-canvas art with data-layout-allow-overflow."
          : "Move the panel inward, or mark intentional off-canvas animation with data-layout-allow-overflow.",
      });
    }
    return issues;
  }

  // Pixels drawn into a <canvas> have no DOM box, so text the frame edge cuts is invisible to
  // canvas_overflow. Read a thin band just inside each covered frame edge and count sharp steps.
  const CANVAS_EDGE_STEP = 96;
  const CANVAS_EDGE_MIN_STEPS = 2;
  // Monospace and bitmap glyph cells end in a gap, so the outermost column alone can read empty.
  const CANVAS_EDGE_BAND_PX = 4;

  function coveredFrameEdges(rect, rootRect, tolerance) {
    const top = Math.max(rect.top, rootRect.top);
    const bottom = Math.min(rect.bottom, rootRect.bottom);
    const left = Math.max(rect.left, rootRect.left);
    const right = Math.min(rect.right, rootRect.right);
    if (bottom - top < CANVAS_EDGE_BAND_PX || right - left < CANVAS_EDGE_BAND_PX) return [];
    const band = CANVAS_EDGE_BAND_PX;
    const rows = { y: top, height: bottom - top, width: band, vertical: true };
    const cols = { x: left, width: right - left, height: band, vertical: false };
    const edges = [];
    if (rect.left <= rootRect.left + tolerance) edges.push({ side: "left", x: left, ...rows });
    if (rect.right >= rootRect.right - tolerance)
      edges.push({ side: "right", x: right - band, ...rows });
    if (rect.top <= rootRect.top + tolerance) edges.push({ side: "top", y: top, ...cols });
    if (rect.bottom >= rootRect.bottom - tolerance)
      edges.push({ side: "bottom", y: bottom - band, ...cols });
    return edges;
  }

  // Draw the band into a scratch canvas (never getContext on the film's own canvas, which would
  // claim it as 2D). A WebGL canvas without preserveDrawingBuffer reads blank: no finding.
  function canvasEdgeBand(canvas, rect, edge) {
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    const off = document.createElement("canvas");
    off.width = Math.max(1, Math.round(edge.width * scaleX));
    off.height = Math.max(1, Math.round(edge.height * scaleY));
    const ctx = off.getContext("2d");
    if (!ctx) return null;
    const sx = Math.max(0, Math.floor((edge.x - rect.left) * scaleX));
    const sy = Math.max(0, Math.floor((edge.y - rect.top) * scaleY));
    ctx.drawImage(canvas, sx, sy, off.width, off.height, 0, 0, off.width, off.height);
    return {
      data: ctx.getImageData(0, 0, off.width, off.height).data,
      width: off.width,
      height: off.height,
    };
  }

  // Collapse the band across its thickness (brightest wins), then count steps along the edge:
  // luma over black plus alpha, compared two pixels back so anti-aliased glyph edges still step.
  function sharpSteps(band, vertical) {
    const length = vertical ? band.height : band.width;
    const thickness = vertical ? band.width : band.height;
    const levels = [];
    for (let along = 0; along < length; along++) {
      let luma = 0;
      let alpha = 0;
      for (let across = 0; across < thickness; across++) {
        const i = 4 * (vertical ? along * band.width + across : across * band.width + along);
        const a = band.data[i + 3];
        const l =
          (0.299 * band.data[i] + 0.587 * band.data[i + 1] + 0.114 * band.data[i + 2]) * (a / 255);
        luma = Math.max(luma, l);
        alpha = Math.max(alpha, a);
      }
      levels.push([luma, alpha]);
    }
    let steps = 0;
    for (let i = 2; i < levels.length; i++) {
      const [luma, alpha] = levels[i];
      const [backLuma, backAlpha] = levels[i - 2];
      if (Math.max(Math.abs(luma - backLuma), Math.abs(alpha - backAlpha)) < CANVAS_EDGE_STEP)
        continue;
      steps++;
      i += 2;
    }
    return steps;
  }

  function canvasEdgeHasContent(canvas, rect, edge) {
    try {
      const band = canvasEdgeBand(canvas, rect, edge);
      return !!band && sharpSteps(band, edge.vertical) >= CANVAS_EDGE_MIN_STEPS;
    } catch {
      return false;
    }
  }

  // ponytail: maps through the bounding box, exact for scale and translate; a rotated or skewed
  // canvas reads the wrong pixels. Add a matrix inverse if that bites.
  function canvasEdgeIssues(root, rootRect, time, tolerance) {
    const issues = [];
    for (const canvas of Array.from(root.querySelectorAll("canvas"))) {
      // A graded stand-in shows the author's media, not drawn art; the media itself is never read here.
      if (canvas.matches(GRADED_STAND_IN)) continue;
      if (!isVisibleElement(canvas) || hasAllowOverflowFlag(canvas)) continue;
      if (!canvas.width || !canvas.height) continue;
      const rect = toRect(canvas.getBoundingClientRect());
      if (!rect.width || !rect.height) continue;
      const sides = coveredFrameEdges(rect, rootRect, tolerance)
        .filter((edge) => canvasEdgeHasContent(canvas, rect, edge))
        .map((edge) => edge.side);
      if (sides.length === 0) continue;
      issues.push({
        code: "canvas_content_at_edge",
        severity: "warning",
        time,
        selector: uniqueSelectorFor(canvas),
        containerSelector: uniqueSelectorFor(root),
        message: `Canvas content touches the frame edge (${sides.join(", ")}).`,
        rect,
        containerRect: rootRect,
        fixHint:
          "Keep drawn text inside the visible part of the canvas, or mark intentional full-bleed art with data-layout-allow-overflow.",
      });
    }
    return issues;
  }

  // Soft prior only — the counterfactual attach test (below) is what makes detachment a finding.
  const CONNECTOR_NAME = /\b(conn(ector)?|arrow|edge|link|flow|wire)\b/i;
  const CONNECTOR_SKIP_CONTAINERS = "defs, marker, clipPath, mask, symbol, pattern";

  function connectorNameFor(element) {
    const className =
      typeof element.className === "string" ? element.className : element.className.baseVal || "";
    return `${element.id || ""} ${className}`;
  }

  function isConnectorPath(svg, path) {
    if (path.hasAttribute("marker-start") || path.hasAttribute("marker-end")) return true;
    return (
      CONNECTOR_NAME.test(connectorNameFor(svg)) || CONNECTOR_NAME.test(connectorNameFor(path))
    );
  }

  // Raw `d`-space endpoints (no CTM), as authors paste screen coords into `d`, plus the path length.
  function pathUserEndpoints(path) {
    if (typeof path.getTotalLength !== "function" || typeof path.getPointAtLength !== "function") {
      return null;
    }
    let total;
    try {
      total = path.getTotalLength();
    } catch {
      return null;
    }
    if (!Number.isFinite(total) || total <= 0) return null;
    const start = path.getPointAtLength(0);
    const end = path.getPointAtLength(total);
    return { start: { x: start.x, y: start.y }, end: { x: end.x, y: end.y }, total };
  }

  // Screen endpoints via getScreenCTM (viewBox, preserveAspectRatio, group transforms).
  function pathScreenEndpoints(svg, path, user) {
    if (
      !user ||
      typeof path.getScreenCTM !== "function" ||
      typeof svg.createSVGPoint !== "function"
    ) {
      return null;
    }
    const matrix = path.getScreenCTM();
    if (!matrix) return null;
    const toScreen = (local) => {
      const point = svg.createSVGPoint();
      point.x = local.x;
      point.y = local.y;
      const mapped = point.matrixTransform(matrix);
      return { x: mapped.x, y: mapped.y };
    };
    return { start: toScreen(user.start), end: toScreen(user.end) };
  }

  function distanceToRect(point, rect) {
    const dx = Math.max(rect.left - point.x, 0, point.x - rect.right);
    const dy = Math.max(rect.top - point.y, 0, point.y - rect.bottom);
    return Math.sqrt(dx * dx + dy * dy);
  }

  // Solid, compact elements a connector could plausibly anchor to.
  // Both tiers keep `element` so attachment identity is stable across containment vs near-miss.
  function connectorAnchorRects(root, rootRect) {
    const compact = [];
    const painted = [];
    const rootArea = rectArea(rootRect);
    for (const element of Array.from(root.querySelectorAll("*"))) {
      // Known blind spot: anchors living inside an SVG (<image>, foreignObject) are not counted.
      if (element.closest("svg") || !isVisibleElement(element)) continue;
      const opaque =
        RASTER_TAGS.has(element.tagName) || hasOpaqueBackground(getComputedStyle(element));
      if (!opaque && !textContentFor(element)) continue;
      const rect = toRect(element.getBoundingClientRect());
      const area = rectArea(rect);
      if (area < 400) continue;
      // Containment tier: large opaque targets only — a text-bearing wrapper contains its own diagram's endpoints.
      if (opaque && area <= rootArea * 0.6) painted.push({ rect, element });
      if (area <= rootArea * 0.15) compact.push({ rect, element });
    }
    return { compact, painted };
  }

  // Attach near-miss tolerance (screen px) for both connector findings; not the glyph chord floor.
  function connectorAttachThreshold(rootRect) {
    return Math.max(32, Math.min(rootRect.width, rootRect.height) * 0.02);
  }

  // The one connector enumeration for connector_detached and connector_orphan. Skips dash-hidden
  // shafts; reports `painted` for callers to gate on, and `chord`, the rendered span in screen px.
  function* connectorShafts(root) {
    for (const svg of Array.from(root.querySelectorAll("svg"))) {
      if (!isVisibleElement(svg)) continue;
      for (const path of Array.from(svg.querySelectorAll("path"))) {
        if (path.closest(CONNECTOR_SKIP_CONTAINERS)) continue;
        if (!isConnectorPath(svg, path)) continue;
        const user = pathUserEndpoints(path);
        if (!user || shaftDashHidden(path, user.total)) continue;
        const rendered = pathScreenEndpoints(svg, path, user);
        if (!rendered) continue;
        const chord = Math.hypot(
          rendered.end.x - rendered.start.x,
          rendered.end.y - rendered.start.y,
        );
        yield { svg, path, user, rendered, chord, painted: shaftIsPainted(path) };
      }
    }
  }

  // Flag only the documented bug: rendered endpoints miss, but user-space-as-screen would attach.
  function connectorDetachmentIssues(root, rootRect, time) {
    const issues = [];
    let anchors = null;
    const threshold = connectorAttachThreshold(rootRect);
    const MIN_CONNECTOR_CHORD_PX = 8;
    for (const { svg, path, user, rendered, chord } of connectorShafts(root)) {
      if (chord < MIN_CONNECTOR_CHORD_PX) continue;
      if (anchors === null) anchors = connectorAnchorRects(root, rootRect);
      if (anchors.compact.length < 2) return issues;
      // Stable DOM identity across painted (inside) and compact (near-miss) tiers.
      const attachmentKey = (point) => {
        for (const anchor of anchors.painted) {
          if (!anchor.element.contains(svg) && distanceToRect(point, anchor.rect) === 0) {
            return anchor.element;
          }
        }
        for (const anchor of anchors.compact) {
          if (distanceToRect(point, anchor.rect) <= threshold) return anchor.element;
        }
        return null;
      };
      const attached = (point) => attachmentKey(point) !== null;
      // Half-attached as drawn is allowed; only full render-miss proceeds.
      if (attached(rendered.start) || attached(rendered.end)) continue;
      // Paste-into-`d` bug: both raw endpoints land on distinct anchors as screen pixels.
      const userStartKey = attachmentKey(user.start);
      const userEndKey = attachmentKey(user.end);
      const pasteBug = Boolean(userStartKey && userEndKey && userStartKey !== userEndKey);
      // Guessed marked shaft: both frames miss. Same-anchor grazes attach in user-space
      // and must stay skipped. Name-only decorative flow/arrow paths stay skipped.
      // 80px keeps short marker glyphs (chevrons, tips) out.
      const markedMiss =
        chord >= 80 &&
        !userStartKey &&
        !userEndKey &&
        (path.hasAttribute("marker-start") || path.hasAttribute("marker-end"));
      if (!pasteBug && !markedMiss) continue;
      const gap = Math.round(
        Math.min(
          Math.min(...anchors.compact.map((a) => distanceToRect(rendered.start, a.rect))),
          Math.min(...anchors.compact.map((a) => distanceToRect(rendered.end, a.rect))),
        ),
      );
      issues.push({
        code: "connector_detached",
        severity: "warning",
        time,
        selector: uniqueSelectorFor(path),
        containerSelector: uniqueSelectorFor(svg),
        message: pasteBug
          ? `Connector path endpoints render ${gap}px from the nearest anchorable element, but the path's user-space coordinates would attach if read as screen pixels — screen/viewport numbers were likely written into SVG \`d\` without inverting the CTM.`
          : `Connector path endpoints render ${gap}px from the nearest anchorable element — a marked shaft that meets no node.`,
        rect: toRect({
          left: Math.min(rendered.start.x, rendered.end.x),
          top: Math.min(rendered.start.y, rendered.end.y),
          right: Math.max(rendered.start.x, rendered.end.x),
          bottom: Math.max(rendered.start.y, rendered.end.y),
          width: Math.abs(rendered.end.x - rendered.start.x),
          height: Math.abs(rendered.end.y - rendered.start.y),
        }),
        fixHint: pasteBug
          ? "Convert measured screen coordinates into the SVG's user space (subtract the SVG rect / invert getScreenCTM) before writing path `d`, and keep the SVG a direct child of the stage."
          : "Measure the settled node boxes and write `d` in the SVG's user space (invert getScreenCTM), or grow a layout-owned shaft from the source node.",
      });
    }
    return issues;
  }

  function shaftIsPainted(path) {
    if (IGNORE_TAGS.has(path.tagName) || hasIgnoreFlag(path)) return false;
    const style = getComputedStyle(path);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      style.visibility === "collapse"
    ) {
      return false;
    }
    return opacityChain(path) >= 0.2;
  }

  // True when the visible dash window [offset, offset + length] sits in one gap (an unstarted
  // draw-on), allowing 10% overlap. Zero-length dashes paint only with a round or square linecap.
  // Distances are in `pathLength` units when set; a `pathLength` resolving to 0 paints solid.
  function shaftDashHidden(path, total) {
    const style = getComputedStyle(path);
    const dashes = dashArrayLengths(style.strokeDasharray, path);
    if (dashes === null) return false;
    const authored = path.pathLength?.baseVal; // SVGAnimatedNumber; 0 when unset or unparseable
    if (authored === 0 && path.hasAttribute("pathLength")) return false;
    const dotsPaint = (style.strokeLinecap || "butt") !== "butt";
    const dashPaints = (index) => index % 2 === 0 && (dashes[index] > 0 || dotsPaint);
    if (!dashes.some((_, index) => dashPaints(index))) return true; // only butt-capped dots
    const period = dashes.reduce((sum, dash) => sum + dash, 0);
    const length = authored > 0 ? authored : total;
    const offset = dashLength(style.strokeDashoffset, path); // unparseable reads as 0
    // Wrap into [0, period); adding the period only to negatives keeps `0.9 % 2` exact.
    const wrapped = Number.isFinite(offset) ? offset % period : 0;
    const start = wrapped < 0 ? wrapped + period : wrapped;
    const end = start + length;
    let painted = 0;
    let segmentStart = 0;
    // Two periods cover any window that starts inside the first.
    for (let i = 0; i < dashes.length * 2; i++) {
      const segmentEnd = segmentStart + dashes[i % dashes.length];
      if (dashPaints(i % dashes.length)) {
        if (segmentStart >= start && segmentEnd <= end) return false;
        painted += Math.max(0, Math.min(segmentEnd, end) - Math.max(segmentStart, start));
      }
      segmentStart = segmentEnd;
    }
    return painted <= length * 0.1;
  }

  // Computed `stroke-dasharray` as an even-length list of user-unit lengths, or null when the
  // stroke is solid: `none`, an all-zero list, or any negative/unparseable entry (which the spec
  // renders as `none`). Odd lists repeat, per spec.
  function dashArrayLengths(value, path) {
    const text = String(value || "none").trim();
    if (text === "none") return null;
    const lengths = text.split(/[\s,]+/).map((token) => dashLength(token, path));
    if (lengths.some((length) => !Number.isFinite(length) || length < 0)) return null;
    if (lengths.every((length) => length === 0)) return null;
    return lengths.length % 2 === 0 ? lengths : lengths.concat(lengths);
  }

  // One dash length in user units. Computed lengths are already px; a percentage is relative to
  // the normalised diagonal of the owning SVG viewport (viewBox when set, else the layout box).
  function dashLength(token, path) {
    const text = String(token).trim();
    const value = Number.parseFloat(text);
    if (!Number.isFinite(value) || !text.endsWith("%")) return value;
    const svg = path.ownerSVGElement;
    if (!svg) return NaN;
    const box = svg.viewBox && svg.viewBox.baseVal;
    const { width, height } =
      box && box.width > 0 && box.height > 0 ? box : svg.getBoundingClientRect();
    return (value / 100) * (Math.hypot(width, height) / Math.SQRT2);
  }

  function connectorEndpointCandidates(root, rootRect) {
    const candidates = [];
    const rootArea = rectArea(rootRect);
    for (const element of Array.from(root.querySelectorAll("*"))) {
      if (element.closest("svg") || IGNORE_TAGS.has(element.tagName) || hasIgnoreFlag(element))
        continue;
      const style = getComputedStyle(element);
      const opaque = RASTER_TAGS.has(element.tagName) || hasOpaqueBackground(style);
      if (!opaque && !textContentFor(element)) continue;
      const rect = toRect(element.getBoundingClientRect());
      const area = rectArea(rect);
      if (area < 400 || area > rootArea * 0.15) continue;
      candidates.push({ rect, element });
    }
    return candidates;
  }

  function connectorOrphanIssues(root, rootRect, time) {
    const issues = [];
    let candidates = null;
    const threshold = connectorAttachThreshold(rootRect);
    for (const { svg, path, rendered, chord, painted } of connectorShafts(root)) {
      if (!painted) continue;
      if (chord < 80) continue;
      if (candidates === null) candidates = connectorEndpointCandidates(root, rootRect);
      const dark = [];
      for (const point of [rendered.start, rendered.end]) {
        let best = null;
        let attached = false;
        for (const candidate of candidates) {
          const gap = distanceToRect(point, candidate.rect);
          if (gap > threshold) continue;
          if (isVisibleElement(candidate.element)) {
            attached = true;
            break;
          }
          if (best === null || gap < best.gap) best = { gap, candidate };
        }
        if (!attached && best !== null) dark.push(best.candidate);
      }
      if (dark.length === 0) continue;
      issues.push({
        code: "connector_orphan",
        severity: "warning",
        time,
        selector: uniqueSelectorFor(path),
        containerSelector: uniqueSelectorFor(svg),
        message: `Connector shaft is visible while ${dark.length === 2 ? "both endpoints are" : `its endpoint ${uniqueSelectorFor(dark[0].element)} is`} not on stage.`,
        rect: toRect({
          left: Math.min(rendered.start.x, rendered.end.x),
          top: Math.min(rendered.start.y, rendered.end.y),
          right: Math.max(rendered.start.x, rendered.end.x),
          bottom: Math.max(rendered.start.y, rendered.end.y),
          width: Math.abs(rendered.end.x - rendered.start.x),
          height: Math.abs(rendered.end.y - rendered.start.y),
        }),
        fixHint:
          "Show the shaft only after both ends are on, and hide it with the earlier exit. Do not give the line its own clock.",
      });
    }
    return issues;
  }

  function candidateAnchor(element) {
    const dataAttributes = {};
    for (const attribute of Array.from(element.attributes)) {
      if (attribute.name.startsWith("data-")) dataAttributes[attribute.name] = attribute.value;
    }
    const source = element
      .closest("[data-composition-file]")
      ?.getAttribute("data-composition-file");
    return {
      selector: uniqueSelectorFor(element),
      dataAttributes,
      sourceFile: source || "index.html",
    };
  }

  function geometryCandidate(element, kind, rect, elementRect, rootRect, tolerance) {
    const tag = element.tagName.toLowerCase();
    const text = kind === "text" ? textContentFor(element, true) : tag;
    const overflow = kind === "media" ? overflowFor(elementRect, rootRect, tolerance) : null;
    return {
      kind,
      tag,
      text,
      rect,
      elementRect,
      ...candidateAnchor(element),
      ...(overflow ? { overflow } : {}),
    };
  }

  const CAPTION_STAGES = '[data-composition-id="captions"], .caption-layer, #caption-stage';

  // One box per reading block (a caption stage counts as one), so a line split into word spans is one finding.
  function addTextToBlock(blocks, block, element, textRect) {
    const rect = textRect(element);
    if (!rect) return;
    const entry = blocks.get(block) ?? { rects: [], owners: new Set() };
    entry.rects.push(rect);
    entry.owners.add(element);
    blocks.set(block, entry);
  }

  function textInReadingOrder(block, owners) {
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    let text = "";
    let lastOwner = null;
    let lineBroken = false;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.nodeType === 1) {
        if (breaksLine(node)) lineBroken = true;
        continue;
      }
      const owner = node.parentElement;
      if (!owners.has(owner) || !/\S/.test(node.textContent || "")) continue;
      const sameRun =
        !lineBroken && lastOwner && (lastOwner.contains(owner) || owner.contains(lastOwner));
      if (lastOwner && !sameRun) text += " ";
      text += node.textContent;
      lastOwner = owner;
      lineBroken = false;
    }
    return text.replace(/\s+/g, " ").trim();
  }

  function blockCandidates(blocks) {
    return Array.from(blocks, ([block, entry]) => ({
      kind: "block",
      tag: block.tagName.toLowerCase(),
      text: textInReadingOrder(block, entry.owners),
      rect: unionRects(entry.rects),
      elementRect: toRect(block.getBoundingClientRect()),
      ...candidateAnchor(block),
    }));
  }

  function injectedRenderFrameSource(element, options) {
    const frame = options?.renderFrame;
    if (!frame || element.tagName !== "IMG" || !element.id.startsWith(frame.prefix)) return null;
    for (const video of Array.from(document.querySelectorAll("video"))) {
      const renderId = video.getAttribute(frame.idAttribute) || video.id;
      if (renderId && element.id === frame.prefix + renderId + frame.suffix) return video;
    }
    return null;
  }

  window.__hyperframesGeometryCandidates = function collectGeometryCandidates(options) {
    const includeText = options?.text === true;
    const includeMedia = options?.media === true;
    const includeBlocks = options?.blocks === true;
    if (!includeText && !includeMedia && !includeBlocks) return [];
    const painted = options?.painted === true;
    const tolerance = typeof options?.tolerance === "number" ? options.tolerance : 2;
    const root =
      document.querySelector("[data-composition-id][data-width][data-height]") ||
      document.querySelector("[data-composition-id]") ||
      document.body;
    const rootRect = rootRectFor(root);
    const candidates = [];
    const blocks = new Map();
    const textRect = (element) =>
      painted ? unionRects(visibleTextClientRects(element, true)) : textRectFor(element, true);
    const blockTextRect = (element) => {
      const visible = unionRects(visibleTextClientRects(element, true));
      if (visible) return visible;
      if (textClientRects(element, true).length > 0) return null;
      const fallback = textRectFor(element, true);
      return fallback ? unionRects(cropToPainted(element, [fallback])) : null;
    };
    for (const element of Array.from(document.querySelectorAll("body *"))) {
      const captionStage = element.closest(CAPTION_STAGES);
      if (captionStage && !includeBlocks) continue;
      const probe = painted && !FRAME_MEDIA_TAGS.has(element.tagName.toUpperCase());
      if (!isVisibleElement(element, 0.05, probe)) continue;
      if (includeBlocks && hasOwnTextCandidate(element, true) && !hasAllowSafeZoneFlag(element)) {
        addTextToBlock(blocks, captionStage || readingBlock(element, root), element, blockTextRect);
      }
      if (captionStage) continue;
      let elementRect = toRect(element.getBoundingClientRect());
      if (includeText && hasOwnTextCandidate(element, true) && !hasAllowCaptionZoneFlag(element)) {
        const rect = textRect(element);
        if (rect) {
          candidates.push(
            geometryCandidate(element, "text", rect, elementRect, rootRect, tolerance),
          );
        }
      }
      if (includeMedia && FRAME_MEDIA_TAGS.has(element.tagName.toUpperCase())) {
        if (painted) {
          const [cropped] = cropToPainted(element, [elementRect]);
          if (!cropped) continue;
          elementRect = cropped;
        }
        const source = injectedRenderFrameSource(element, options);
        candidates.push(
          geometryCandidate(
            source || element,
            "media",
            elementRect,
            elementRect,
            rootRect,
            tolerance,
          ),
        );
      }
    }
    return candidates.concat(blockCandidates(blocks));
  };

  const STROKE_SHAPES_SELECTOR = "path, line, polyline, polygon, circle, ellipse, rect";
  const STROKE_MIN_ALPHA = 0.35;
  const STROKE_MIN_WIDTH_PX = 0.75;
  const STROKE_VERTICAL_INSET = 0.15;
  const STROKE_HORIZONTAL_INSET = 2;
  const STROKE_MAX_SAMPLES = 96;

  function strokeColorAlpha(value) {
    if (/^url\(/i.test(value)) return 1;
    if (/^#[0-9a-f]{8}$/i.test(value)) return Number.parseInt(value.slice(7, 9), 16) / 255;
    if (/^#[0-9a-f]{4}$/i.test(value)) return Number.parseInt(value[4] + value[4], 16) / 255;
    return colorAlpha(value);
  }

  function inheritedSvgAttr(shape, attr) {
    let current = shape;
    while (current && current.tagName?.toLowerCase() !== "body") {
      const value = current.getAttribute?.(attr);
      if (value !== null && value !== undefined && value.trim() !== "") return value.trim();
      if (current.tagName?.toLowerCase() === "svg") break;
      current = current.parentElement;
    }
    return "";
  }

  function hasVisibleStroke(shape, ctm) {
    if (!shaftIsPainted(shape)) return false;
    const style = getComputedStyle(shape);
    const stroke = (style.stroke || inheritedSvgAttr(shape, "stroke")).trim();
    if (!stroke || /^none$/i.test(stroke)) return false;
    const strokeOpacity = Number.parseFloat(
      style.strokeOpacity || inheritedSvgAttr(shape, "stroke-opacity") || "1",
    );
    const effectiveAlpha =
      strokeColorAlpha(stroke) *
      (Number.isFinite(strokeOpacity) ? strokeOpacity : 1) *
      opacityChain(shape);
    if (effectiveAlpha < STROKE_MIN_ALPHA) return false;
    const widthRaw = style.strokeWidth || inheritedSvgAttr(shape, "stroke-width") || "1";
    const width = parsePx(widthRaw) * ctmScale(ctm);
    return width >= STROKE_MIN_WIDTH_PX;
  }

  // Painted [start, end] spans along a stroked path for single-period dash/window reveals.
  function strokePaintedRanges(shape, total) {
    const style = getComputedStyle(shape);
    const dashes = dashArrayLengths(
      style.strokeDasharray || inheritedSvgAttr(shape, "stroke-dasharray"),
      shape,
    );
    if (!dashes) return [[0, total]];
    const authored = shape.pathLength?.baseVal;
    if (authored === 0 && shape.hasAttribute("pathLength")) return [[0, total]];
    const linecap = style.strokeLinecap || inheritedSvgAttr(shape, "stroke-linecap") || "butt";
    const dotsPaint = linecap !== "butt";
    if (!dashes.some((dash, index) => index % 2 === 0 && (dash > 0 || dotsPaint))) return [];
    const length = authored > 0 ? authored : total;
    const period = dashes.reduce((sum, dash) => sum + dash, 0);
    if (dashes.length > 4 || period < length) return [[0, total]];
    const offset = dashLength(
      style.strokeDashoffset || inheritedSvgAttr(shape, "stroke-dashoffset"),
      shape,
    );
    const wrapped = Number.isFinite(offset) ? offset % period : 0;
    const start = wrapped < 0 ? wrapped + period : wrapped;
    const end = start + length;
    const scale = total / length;
    const ranges = [];
    let segStart = 0;
    for (let i = 0; i < dashes.length * 2; i++) {
      const idx = i % dashes.length;
      const segEnd = segStart + dashes[idx];
      if (idx % 2 === 0) {
        const clipStart = Math.max(segStart, start);
        const clipEnd = Math.min(segEnd, end);
        if (clipEnd > clipStart) {
          ranges.push([(clipStart - start) * scale, (clipEnd - start) * scale]);
        }
      }
      segStart = segEnd;
    }
    return ranges;
  }

  function sampleStrokeShape(svg, shape) {
    if (
      typeof shape.getTotalLength !== "function" ||
      typeof shape.getPointAtLength !== "function" ||
      typeof shape.getScreenCTM !== "function" ||
      typeof svg.createSVGPoint !== "function"
    ) {
      return [];
    }
    const ctm = shape.getScreenCTM();
    if (!ctm || !hasVisibleStroke(shape, ctm)) return [];
    let total;
    try {
      total = shape.getTotalLength();
    } catch {
      return [];
    }
    if (!Number.isFinite(total) || total <= 0) return [];
    const paintedRanges = strokePaintedRanges(shape, total);
    if (paintedRanges.length === 0) return [];
    const scale = ctmScale(ctm);
    const isLine = shape.tagName.toLowerCase() === "line";
    const entries = [];
    for (const [spanStart, spanEnd] of paintedRanges) {
      const spanLen = spanEnd - spanStart;
      const screenLen = spanLen * scale;
      if (screenLen < 4) continue;
      const steps = isLine
        ? 1
        : Math.min(STROKE_MAX_SAMPLES, Math.max(8, Math.ceil(screenLen / 16)));
      const points = [];
      let left = Infinity;
      let top = Infinity;
      let right = -Infinity;
      let bottom = -Infinity;
      for (let i = 0; i <= steps; i++) {
        const dist = i === steps ? spanEnd : spanStart + (spanLen * i) / steps;
        const local = shape.getPointAtLength(dist);
        const pt = mapPoint(svg, ctm, local.x, local.y);
        points.push(pt);
        if (pt.x < left) left = pt.x;
        if (pt.x > right) right = pt.x;
        if (pt.y < top) top = pt.y;
        if (pt.y > bottom) bottom = pt.y;
      }
      entries.push({
        svg,
        shape,
        points,
        bounds: { left, top, right, bottom, width: right - left, height: bottom - top },
      });
    }
    return entries;
  }

  function collectVisibleStrokes(root) {
    const strokes = [];
    for (const svg of Array.from(root.querySelectorAll("svg"))) {
      if (!isVisibleElement(svg)) continue;
      for (const shape of Array.from(svg.querySelectorAll(STROKE_SHAPES_SELECTOR))) {
        if (shape.closest(CONNECTOR_SKIP_CONTAINERS)) continue;
        strokes.push(...sampleStrokeShape(svg, shape));
      }
    }
    return strokes;
  }

  function insetGlyphRect(rect) {
    const insetY = Math.min(rect.height * STROKE_VERTICAL_INSET, Math.max(1, rect.height * 0.25));
    const insetX = Math.min(STROKE_HORIZONTAL_INSET, rect.width * 0.1);
    const left = rect.left + insetX;
    const right = rect.right - insetX;
    const top = rect.top + insetY;
    const bottom = rect.bottom - insetY;
    return right > left && bottom > top ? { left, top, right, bottom } : null;
  }

  // Liang-Barsky clip: returns midpoint of segment (a, b) inside rect, or null when disjoint.
  function segmentIntersectsRect(a, b, rect) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    let t0 = 0;
    let t1 = 1;
    const edges = [
      [-dx, a.x - rect.left],
      [dx, rect.right - a.x],
      [-dy, a.y - rect.top],
      [dy, rect.bottom - a.y],
    ];
    for (const [p, q] of edges) {
      if (p === 0) {
        if (q < 0) return null;
      } else {
        const r = q / p;
        if (p < 0) {
          if (r > t1) return null;
          if (r > t0) t0 = r;
        } else {
          if (r < t0) return null;
          if (r < t1) t1 = r;
        }
      }
    }
    const mid = (t0 + t1) / 2;
    return { x: a.x + mid * dx, y: a.y + mid * dy };
  }

  function firstStrokeHit(points, insetRects) {
    for (const rect of insetRects) {
      for (let i = 0; i < points.length - 1; i++) {
        const hit = segmentIntersectsRect(points[i], points[i + 1], rect);
        if (hit) return hit;
      }
    }
    return null;
  }

  function hasOpaqueTextBacking(textEl, shape) {
    for (let node = textEl; node && !node.contains(shape); node = node.parentElement) {
      if (hasOpaqueBackground(getComputedStyle(node))) return true;
    }
    return false;
  }

  function strokeIsMaskedBehindText(textEl, shape, x, y) {
    const stack =
      typeof document.elementsFromPoint === "function" ? document.elementsFromPoint(x, y) : null;
    if (stack && stack.length > 0) {
      const shapeIndex = stack.indexOf(shape);
      for (let i = 0; i < stack.length; i++) {
        const hit = stack[i];
        if (hit === shape) return false;
        if (hit === textEl || hit.contains(textEl)) {
          if (!hit.contains(shape) && hasOpaqueBackground(getComputedStyle(hit))) return true;
          continue;
        }
        if (shapeIndex !== -1 && i < shapeIndex && !hit.contains(shape)) {
          if (RASTER_TAGS.has(hit.tagName) || hasOpaqueBackground(getComputedStyle(hit))) {
            return true;
          }
        }
      }
      if (shapeIndex !== -1) return false;
    }
    // Fallback when elementsFromPoint is unavailable or misses a thin curve stroke:
    // an opaque pill around the text that follows the stroke in DOM order masks it.
    if (!hasOpaqueTextBacking(textEl, shape)) return false;
    return Boolean(shape.compareDocumentPosition(textEl) & Node.DOCUMENT_POSITION_FOLLOWING);
  }

  function isIntentionalStrikethrough(element) {
    if (element.closest("s, del, strike")) return true;
    return (getComputedStyle(element).textDecorationLine || "").includes("line-through");
  }

  function findStrokeCrossingText(element, insetRects, strokes) {
    for (const entry of strokes) {
      const { shape, bounds, points } = entry;
      if (element.contains(shape) || shape.contains(element)) continue;
      if (allowsOcclusionOf(shape, element)) continue;
      if (hasMaskImage(shape, element)) continue;
      if (isCrossSceneTransitionOverlap(element, shape)) continue;
      if (sharedPreserve3d(element, shape)) continue;
      if (!insetRects.some((rect) => intersectsRect(bounds, rect))) continue;
      const hit = firstStrokeHit(points, insetRects);
      if (hit && !strokeIsMaskedBehindText(element, shape, hit.x, hit.y)) return entry;
    }
    return null;
  }

  function textOverLineIssues(root, rootRect, elements, occludedElements, time) {
    const strokes = collectVisibleStrokes(root);
    if (strokes.length === 0) return [];
    const issues = [];
    for (const element of elements) {
      if (!hasOwnTextCandidate(element) || occludedElements.has(element)) continue;
      if (hasIgnoreFlag(element) || hasAllowOcclusionFlag(element)) continue;
      if (isIntentionalStrikethrough(element)) continue;
      const textRects = visibleTextClientRects(element, true).filter((r) =>
        intersectsRect(r, rootRect),
      );
      if (textRects.length === 0) continue;
      const insetRects = textRects.map(insetGlyphRect).filter(Boolean);
      if (insetRects.length === 0) continue;
      const crossed = findStrokeCrossingText(element, insetRects, strokes);
      if (!crossed) continue;
      const issue = {
        code: "text_over_line",
        severity: "warning",
        time,
        selector: uniqueSelectorFor(element),
        containerSelector: uniqueSelectorFor(crossed.shape),
        text: textContentFor(element, true),
        message: "Visible SVG stroke crosses through readable text.",
        rect: unionRects(textRects),
        containerRect: toRect(crossed.bounds),
        fixHint:
          "Offset the label clear of the stroke, place the label on an opaque pill above the SVG, or mark intentional overlays with data-layout-allow-occlusion.",
      };
      const lifetime = clipLifetime(element);
      if (lifetime) issue.lifetime = lifetime;
      issues.push(issue);
    }
    return issues;
  }

  window.__hyperframesLayoutAudit = function auditLayout(options) {
    const time = options && typeof options.time === "number" ? options.time : 0;
    const tolerance =
      options && typeof options.tolerance === "number" ? Math.max(0, options.tolerance) : 2;
    const proseCoverageFloor =
      options && typeof options.proseCoverageFloor === "number"
        ? Math.min(1, Math.max(0, options.proseCoverageFloor))
        : DEFAULT_PROSE_COVERAGE_FLOOR;
    const root =
      document.querySelector("[data-composition-id][data-width][data-height]") ||
      document.querySelector("[data-composition-id]") ||
      document.body;
    const rootRect = rootRectFor(root);
    const elements = visibleElementsIn(root);
    const issues = [];
    const matteResults = new Map();
    videoAlphaFrames = new Map();
    faceVideoKinds = new Map();
    let overVideo = [];

    const restoreHits = restoreHitTesting(root);
    try {
      hitIndex = buildHitIndex();
      const occludedElements = new Set();
      for (const element of elements) {
        if (!hasOwnTextCandidate(element)) continue;
        const clipped = clippedTextIssue(element, time, tolerance);
        if (clipped) issues.push(clipped);
        issues.push(...textOverflowIssues(element, root, rootRect, time, tolerance, clipped));
        const split = koreanWordSplitIssue(element, time);
        if (split) issues.push(split);
        const occluded = occludedTextIssue(element, time, proseCoverageFloor, matteResults);
        if (occluded) {
          occludedElements.add(element);
          const lifetime = clipLifetime(element);
          if (lifetime) occluded.lifetime = lifetime;
          issues.push(occluded);
        }
        const invisible = invisibleTextIssue(element, time);
        if (invisible) issues.push(invisible);
      }
      // Its own copy: what this pass cannot read is no issue of the text audit.
      const alphaFrames = videoAlphaFrames;
      videoAlphaFrames = new Map(alphaFrames);
      if (!options || options.faces !== false)
        overVideo = overVideoCandidates(elements, root, rootRect);
      videoAlphaFrames = alphaFrames;
      issues.push(...textOverLineIssues(root, rootRect, elements, occludedElements, time));
      const covered = canvasCoveredIssue(root, rootRect, elements, time);
      if (covered) issues.push(covered);
    } finally {
      hitIndex = null;
      restoreHits();
    }
    markLostSiblingWords(matteResults);
    issues.push(...unreadVideoIssues(time));

    issues.push(...containerOverflowIssues(root, time, tolerance));
    issues.push(...contentOverlapIssues(root, time));
    const escaped = escapedContainerIssues(root, time);
    issues.push(...escaped.issues);
    issues.push(...panelOutOfCanvasIssues(root, rootRect, time, tolerance, escaped.flagged));
    issues.push(...canvasEdgeIssues(root, rootRect, time, tolerance));
    issues.push(...connectorDetachmentIssues(root, rootRect, time));
    issues.push(...connectorOrphanIssues(root, rootRect, time));
    textOverVideo = { time, candidates: overVideo };
    return issues;
  };

  // What the audit call for this time found, collected in its pass: hit testing is restored there
  // and each video's frame is read once.
  window.__hyperframesTextOverVideo = function collectTextOverVideo(options) {
    return options && options.time === textOverVideo.time ? textOverVideo.candidates : [];
  };

  function withHitIndex(read) {
    const root =
      document.querySelector("[data-composition-id][data-width][data-height]") ||
      document.querySelector("[data-composition-id]") ||
      document.body;
    const restoreHits = restoreHitTesting(root);
    try {
      hitIndex = buildHitIndex();
      return read(root, rootRectFor(root));
    } finally {
      hitIndex = null;
      restoreHits();
    }
  }

  // The same candidates at a time the full audit does not visit.
  window.__hyperframesOverVideoNow = function collectOverVideoNow() {
    videoAlphaFrames = new Map();
    faceVideoKinds = new Map();
    return withHitIndex((root, rootRect) =>
      overVideoCandidates(visibleElementsIn(root), root, rootRect),
    );
  };

  window.__hyperframesGraphicsInFront = function graphicsInFrontNow() {
    return typeof document.elementsFromPoint === "function" ? withHitIndex(graphicsInFront) : [];
  };

  // Reruns only the overlap detector (same threshold, no new surface) on a fine grid for the dense motion re-sampling pass.
  window.__hyperframesOverlapAudit = function auditOverlap(options) {
    const time = options && typeof options.time === "number" ? options.time : 0;
    const root =
      document.querySelector("[data-composition-id][data-width][data-height]") ||
      document.querySelector("[data-composition-id]") ||
      document.body;
    return contentOverlapIssues(root, time);
  };

  // Craft sampling for check's craft section (utils/craftAudit.ts judges it in Node). One call per seek:
  // every painted text element with its reading block, rendered font size and opacity; whether a data-hold
  // element is on screen; whether anything besides the background paints; and the keepsMoving liveness
  // signature from motion-signature.browser.js, so a still stretch here is the stillness motion_frozen sees.
  const craftKeys = new WeakMap();
  const craftAnchors = new WeakMap();
  let craftNextKey = 0;
  const INLINE_LEVEL_DISPLAY = /^(inline|inline-block|inline-flex|inline-grid|contents|ruby)$/;
  const CRAFT_PAINTED_OPACITY = 0.2;
  const PAINT_OPTIONS = { opacityProperty: true, visibilityProperty: true };

  function craftKey(element) {
    if (!craftKeys.has(element)) craftKeys.set(element, ++craftNextKey);
    return craftKeys.get(element);
  }

  // Sampled at every seek of a dense grid, so the selector walk runs once per element.
  function craftAnchor(element) {
    if (!craftAnchors.has(element)) {
      const source = element
        .closest("[data-composition-file]")
        ?.getAttribute("data-composition-file");
      craftAnchors.set(element, {
        selector: uniqueSelectorFor(element),
        sourceFile: source || "index.html",
      });
    }
    return craftAnchors.get(element);
  }

  // Mirrors trackKindOf in @hyperframes/parsers (data-track-kind, legacy caption hosts) plus the caption
  // stages __hyperframesGeometryCandidates already skips.
  function isCaptionsText(element) {
    for (let current = element; current; current = current.parentElement) {
      if ((current.getAttribute("data-track-kind") || "").trim().toLowerCase() === "captions") {
        return true;
      }
      const host =
        current.hasAttribute("data-composition-id") || current.hasAttribute("data-composition-src");
      if (!host) continue;
      if (current.getAttribute("data-composition-id") === "captions") return true;
      if (/(?:^|\s)caption[-_]/.test(current.getAttribute("class") || "")) return true;
    }
    return !!element.closest(".caption-layer, #caption-stage");
  }

  // The line a reader takes in at once: the nearest block-level ancestor-or-self, so a headline split into
  // inline word or character spans is one line, while flex items and positioned spans stay their own.
  function readingBlock(element, root) {
    let current = element;
    while (
      current !== root &&
      current.parentElement &&
      !current.hasAttribute("data-composition-id") &&
      INLINE_LEVEL_DISPLAY.test(getComputedStyle(current).display)
    ) {
      current = current.parentElement;
    }
    return current;
  }

  // Nested elements readingBlock reads as lines of their own keep their words out of this line's.
  function readingBlockText(block, root) {
    const nodes = Array.from(block.childNodes);
    const ownLine = (node) =>
      node.nodeType === 1 && node.tagName !== "BR" && readingBlock(node, root) === node;
    if (!nodes.some(ownLine)) return textContentFor(block, false);
    return nodes
      .map((node) => {
        if (node.nodeType === 3) return node.textContent || "";
        return node.nodeType !== 1 || node.tagName === "BR" || ownLine(node)
          ? " "
          : textContentFor(node, false);
      })
      .join("")
      .replace(/\s+/g, " ")
      .trim();
  }

  function scaleProperty(style) {
    const parts = (style.scale || "none")
      .split(/\s+/)
      .map((part) => Number.parseFloat(part))
      .filter(Number.isFinite);
    if (parts.length === 0) return 1;
    return Math.sqrt(Math.abs(parts[0] * (parts.length > 1 ? parts[1] : parts[0])));
  }

  // A transform scales glyphs without changing the computed font-size: multiply in every ancestor's area
  // scale (rotation-invariant), or the SVG screen matrix for SVG text.
  function renderedFontPx(element, style) {
    const font = parsePx(style.fontSize);
    if (typeof element.getScreenCTM === "function" && element.ownerSVGElement) {
      const ctm = element.getScreenCTM();
      return ctm ? font * Math.sqrt(Math.abs(ctm.a * ctm.d - ctm.b * ctm.c)) : font;
    }
    let scale = 1;
    for (let current = element; current; current = current.parentElement) {
      const currentStyle = current === element ? style : getComputedStyle(current);
      if (currentStyle.transform && currentStyle.transform !== "none") {
        try {
          const matrix = new DOMMatrixReadOnly(currentStyle.transform);
          scale *= Math.sqrt(Math.abs(matrix.a * matrix.d - matrix.b * matrix.c));
        } catch {
          // An unparsable transform leaves the size as computed.
        }
      }
      scale *= scaleProperty(currentStyle);
    }
    return font * scale;
  }

  function intersectsRect(rect, frame) {
    return (
      rect.right > frame.left &&
      rect.left < frame.right &&
      rect.bottom > frame.top &&
      rect.top < frame.bottom
    );
  }

  function craftTextParts(root, rootRect) {
    const candidates = [];
    for (const element of elementsOnScreenScenes(root)) {
      if (!hasOwnTextCandidate(element, true) || !isVisibleElement(element, 0.05, false)) continue;
      const rect = unionRects(visibleTextClientRects(element, true));
      if (!rect || !intersectsRect(rect, rootRect)) continue;
      candidates.push({ element, rect });
    }
    const clipped = candidates.filter((candidate) => hasClipPath(candidate.element));
    const clippedAway = new Set();
    if (clipped.length > 0) {
      const restoreHits = restoreHitTesting(root);
      try {
        for (const candidate of clipped) {
          if (isClippedAway(candidate.element)) clippedAway.add(candidate.element);
        }
      } finally {
        restoreHits();
      }
    }
    const blockTexts = new Map();
    return candidates
      .filter((candidate) => !clippedAway.has(candidate.element))
      .map(({ element, rect }) => {
        const block = readingBlock(element, root);
        if (!blockTexts.has(block)) blockTexts.set(block, readingBlockText(block, root));
        return {
          key: craftKey(element),
          block: craftKey(block),
          ...craftAnchor(element),
          blockSelector: craftAnchor(block).selector,
          text: textContentFor(element, true),
          blockText: blockTexts.get(block),
          opacity: round(opacityChain(element)),
          fontPx: round(renderedFontPx(element, getComputedStyle(element))),
          rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
          captions: isCaptionsText(element),
        };
      });
  }

  function boxOpacity(element, rootRect) {
    if (typeof element.checkVisibility === "function" && !element.checkVisibility(PAINT_OPTIONS)) {
      return 0;
    }
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden") return 0;
    const rect = element.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4 || !intersectsRect(rect, rootRect)) return 0;
    return opacityChain(element);
  }

  function isPaintedBox(element, rootRect) {
    return boxOpacity(element, rootRect) >= CRAFT_PAINTED_OPACITY;
  }

  // Opacity of the most opaque text or media on screen; content paints from CRAFT_PAINTED_OPACITY up.
  function contentPresence(root, rootRect, parts) {
    let presence = Math.max(0, ...parts.map((part) => part.opacity));
    for (const element of Array.from(root.querySelectorAll("img, video, canvas, svg"))) {
      if (element.parentElement?.closest("svg")) continue;
      presence = Math.max(presence, boxOpacity(element, rootRect));
    }
    return presence;
  }

  window.__hyperframesCraftSample = function collectCraftSample(options) {
    const root =
      document.querySelector("[data-composition-id][data-width][data-height]") ||
      document.querySelector("[data-composition-id]") ||
      document.body;
    const rootRect = rootRectFor(root);
    const parts = craftTextParts(root, rootRect);
    const cover = options && options.withCover ? canvasCoverAt(root, rootRect) : null;
    const holds = [root, ...Array.from(root.querySelectorAll("[data-hold]"))].filter((element) =>
      element.hasAttribute("data-hold"),
    );
    const shared = window.__hyperframesMotionSignature;
    const presence = contentPresence(root, rootRect, parts);
    return {
      parts,
      held: holds.some((element) => isPaintedBox(element, rootRect)),
      painted: presence >= CRAFT_PAINTED_OPACITY,
      presence,
      coveredBy: cover ? cover.selector : null,
      signature: shared
        ? shared.compositionSignature(shared.compositionRoot(), { quantize: true })
        : "",
    };
  };

  // Sound the render mixes: any unmuted <audio>, and a <video> the timing compiler marks audible
  // (data-has-audio="true", or no data-has-audio on an unmuted video).
  window.__hyperframesCraftFilm = function collectCraftFilm() {
    let soundSources = 0;
    for (const media of Array.from(document.querySelectorAll("audio, video"))) {
      if (media.hasAttribute("muted")) continue;
      const declared = media.getAttribute("data-has-audio");
      const audible =
        media.tagName.toUpperCase() === "AUDIO" || declared === null || declared === "true";
      if (audible) soundSources += 1;
    }
    return { soundSources, blankAllowed: !!document.querySelector("[data-layout-allow-blank]") };
  };

  // The frozen-sweep fingerprint (window.__hyperframesLayoutGeometry, #U10 in
  // checkPipeline.ts) lives in motion-signature.browser.js, the single owner
  // of "what counts as motion" shared with motion-sample.browser.js's
  // liveness signature.

  // Rotation-pivot sampling (rotation_pivot_drift). Per sample, report every
  // rotatable candidate's bbox center, size, and current rotation angle. Node
  // accumulates these across the seek grid and, after the run, flags any
  // element that spins (angle varies) while its bbox CENTER drifts — the
  // signature of a wrong transformOrigin/svgOrigin (spokes swinging off-axis
  // instead of spinning in place). Single frame can't tell spin from pivot
  // drift, so this is a cross-sample finder, not a per-sample one.
  function rotationAngleDeg(transform) {
    if (!transform || transform === "none") return null;
    const match = transform.match(/matrix(3d)?\(([^)]+)\)/);
    if (!match) return null;
    const values = match[2].split(",").map((part) => Number.parseFloat(part));
    // matrix(a,b,c,d,e,f) → a=values[0], b=values[1]. matrix3d shares the same
    // leading two entries for the in-plane 2D rotation component.
    const a = values[0];
    const b = values[1];
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
    return (Math.atan2(b, a) * 180) / Math.PI;
  }

  window.__hyperframesRotationSample = function collectRotationSample() {
    const root =
      document.querySelector("[data-composition-id][data-width][data-height]") ||
      document.querySelector("[data-composition-id]") ||
      document.body;
    const samples = [];
    // Cap the candidate set so a pathological composition can't blow up the
    // per-sample payload; transformed elements above a minimum area only.
    const CANDIDATE_CAP = 200;
    for (const element of Array.from(root.querySelectorAll("*"))) {
      if (samples.length >= CANDIDATE_CAP) break;
      // Intended orbits/satellites opt out — their bbox center is SUPPOSED to
      // travel, so a drift finding there is a false positive.
      if (element.closest("[data-layout-allow-orbit]")) continue;
      if (!isVisibleElement(element, 0.05)) continue;
      const angle = rotationAngleDeg(getComputedStyle(element).transform);
      if (angle === null) continue; // identity / untransformed — not a candidate
      const box = element.getBoundingClientRect();
      if (box.width * box.height <= 400) continue;
      samples.push({
        selector: uniqueSelectorFor(element),
        cx: round(box.left + box.width / 2),
        cy: round(box.top + box.height / 2),
        w: round(box.width),
        h: round(box.height),
        angle: round(angle),
      });
    }
    return samples;
  };

  // Needle-pivot sampling (off_pivot_rotation). A gauge/clock/radar pointer
  // whose center-of-rotation sits far from the dial hub. bbox-intrinsic measures
  // can't tell a correct sweep from a broken one (a base-pivoted needle's bbox
  // center orbits either way), so this records two MATERIAL points on each
  // elongated rotating SVG figure — mapped through getScreenCTM so the actual
  // rendered transform is honored regardless of svgOrigin/transform-origin — and
  // the dial's static hub (the point shared by the most non-rotating circles).
  // The pipeline fits a rotation to the material-point trajectories to recover
  // the real center-of-rotation and flags it when it drifts off that hub.
  function ctmRotationDeg(ctm) {
    if (!ctm) return null;
    return (Math.atan2(ctm.b, ctm.a) * 180) / Math.PI;
  }

  function ctmScale(ctm) {
    return Math.hypot(ctm.a, ctm.b);
  }

  function mapPoint(svg, ctm, x, y) {
    const point = svg.createSVGPoint();
    point.x = x;
    point.y = y;
    const mapped = point.matrixTransform(ctm);
    return { x: mapped.x, y: mapped.y };
  }

  // Walks up to (and including) the composition root, NOT just the owner <svg>:
  // an element spun by a div ancestor above its svg must not be mistaken for a
  // static hub anchor (else a lone rotating arc becomes its own dial center).
  function hasRotatedAncestor(element, root) {
    let node = element;
    while (node) {
      const angle = rotationAngleDeg(getComputedStyle(node).transform);
      if (angle !== null && Math.abs(angle) > 1) return true;
      if (node === root) break;
      node = node.parentElement;
    }
    return false;
  }

  // KEEP IN SYNC with `fitCircle` in packages/cli/src/utils/checkPipeline.ts —
  // this browser copy resolves arc-drawn dial hubs and is injected as a raw
  // string (no import across the puppeteer boundary), so the Kåsa math is
  // intentionally duplicated per-language. Any change must land in both copies.
  function fitCirclePoints(points) {
    const count = points.length;
    if (count < 3) return null;
    const meanX = points.reduce((sum, p) => sum + p.x, 0) / count;
    const meanY = points.reduce((sum, p) => sum + p.y, 0) / count;
    let suu = 0,
      svv = 0,
      suv = 0,
      suuu = 0,
      svvv = 0,
      suvv = 0,
      svuu = 0;
    for (const point of points) {
      const u = point.x - meanX;
      const v = point.y - meanY;
      suu += u * u;
      svv += v * v;
      suv += u * v;
      suuu += u * u * u;
      svvv += v * v * v;
      suvv += u * v * v;
      svuu += v * u * u;
    }
    const det = suu * svv - suv * suv;
    if (Math.abs(det) < 1e-6) return null;
    const uc = (((suuu + suvv) / 2) * svv - ((svvv + svuu) / 2) * suv) / det;
    const vc = (((svvv + svuu) / 2) * suu - ((suuu + suvv) / 2) * suv) / det;
    const cx = uc + meanX;
    const cy = vc + meanY;
    const radius = Math.sqrt(uc * uc + vc * vc + (suu + svv) / count);
    let squaredError = 0;
    for (const point of points) {
      const delta = Math.hypot(point.x - cx, point.y - cy) - radius;
      squaredError += delta * delta;
    }
    return { cx, cy, radius, residual: Math.sqrt(squaredError / count) };
  }

  // Fallback for dials drawn as arc <path> rather than <circle> rings: sample
  // the largest static, near-circular path and recover its arc center.
  function arcHubForSvg(svg, root) {
    let best = null;
    for (const path of Array.from(svg.querySelectorAll("path"))) {
      if (hasRotatedAncestor(path, root)) continue;
      if (typeof path.getTotalLength !== "function") continue;
      const total = path.getTotalLength();
      if (total < 200) continue;
      const ctm = path.getScreenCTM();
      if (!ctm) continue;
      const points = [];
      for (let i = 0; i <= 16; i++) {
        const local = path.getPointAtLength((total * i) / 16);
        points.push(mapPoint(svg, ctm, local.x, local.y));
      }
      const fit = fitCirclePoints(points);
      if (!fit || fit.radius < 40) continue;
      if (fit.residual > 0.05 * fit.radius) continue;
      if (!best || fit.radius > best.radius) best = fit;
    }
    return best ? { hx: best.cx, hy: best.cy, hr: best.radius, count: 2 } : null;
  }

  function dialHubForSvg(svg, root) {
    const centers = [];
    for (const circle of Array.from(svg.querySelectorAll("circle"))) {
      if (hasRotatedAncestor(circle, root)) continue;
      const ctm = circle.getScreenCTM();
      if (!ctm) continue;
      const cx = Number.parseFloat(circle.getAttribute("cx") || "0");
      const cy = Number.parseFloat(circle.getAttribute("cy") || "0");
      const center = mapPoint(svg, ctm, cx, cy);
      const radius = Number.parseFloat(circle.getAttribute("r") || "0") * ctmScale(ctm);
      centers.push({ x: center.x, y: center.y, radius });
    }
    let best = null;
    for (const anchor of centers) {
      const cluster = centers.filter(
        (other) => Math.hypot(other.x - anchor.x, other.y - anchor.y) <= 8,
      );
      if (!best || cluster.length > best.cluster.length) best = { anchor, cluster };
    }
    if (best && best.cluster.length >= 2) {
      const count = best.cluster.length;
      const hx = best.cluster.reduce((sum, item) => sum + item.x, 0) / count;
      const hy = best.cluster.reduce((sum, item) => sum + item.y, 0) / count;
      const hr = best.cluster.reduce((max, item) => Math.max(max, item.radius), 0);
      return { hx, hy, hr, count };
    }
    return arcHubForSvg(svg, root);
  }

  window.__hyperframesOffPivotRotationSample = function collectOffPivotRotationSample() {
    const root =
      document.querySelector("[data-composition-id][data-width][data-height]") ||
      document.querySelector("[data-composition-id]") ||
      document.body;
    const samples = [];
    const hubCache = new Map();
    const CANDIDATE_CAP = 60;
    for (const element of Array.from(
      root.querySelectorAll("path, polygon, line, rect, polyline, g"),
    )) {
      if (samples.length >= CANDIDATE_CAP) break;
      const svg = element.ownerSVGElement;
      if (!svg || typeof element.getBBox !== "function") continue;
      if (element.closest("[data-layout-allow-orbit]")) continue;
      if (!isVisibleElement(element, 0.05)) continue;
      const ctm = element.getScreenCTM();
      const angle = ctmRotationDeg(ctm);
      if (ctm === null || angle === null) continue;
      let bbox;
      try {
        bbox = element.getBBox();
      } catch {
        continue;
      }
      const long = Math.max(bbox.width, bbox.height);
      const short = Math.min(bbox.width, bbox.height);
      if (short <= 0 || long / short < 3 || long < 40) continue;
      const vertical = bbox.height >= bbox.width;
      const midMajor = vertical ? bbox.x + bbox.width / 2 : bbox.y + bbox.height / 2;
      const a = vertical
        ? mapPoint(svg, ctm, midMajor, bbox.y)
        : mapPoint(svg, ctm, bbox.x, midMajor);
      const b = vertical
        ? mapPoint(svg, ctm, midMajor, bbox.y + bbox.height)
        : mapPoint(svg, ctm, bbox.x + bbox.width, midMajor);
      let hub = hubCache.get(svg);
      if (hub === undefined) {
        hub = dialHubForSvg(svg, root);
        hubCache.set(svg, hub);
      }
      samples.push({
        selector: uniqueSelectorFor(element),
        ax: round(a.x),
        ay: round(a.y),
        bx: round(b.x),
        by: round(b.y),
        len: round(Math.hypot(b.x - a.x, b.y - a.y)),
        angle: round(angle),
        hx: hub ? round(hub.hx) : null,
        hy: hub ? round(hub.hy) : null,
        hr: hub ? round(hub.hr) : null,
        hubCount: hub ? hub.count : 0,
      });
    }
    return samples;
  };
})();
