// Browser-side WCAG contrast audit, injected as a raw string so esbuild can't mangle it.
// __contrastAuditPrepare(occludedSelectors?) hides each text element's own paint (layout-neutral) and returns candidates;
// text the layout audit flagged text_occluded is left out: its box samples the cover, not anything a viewer sees;
// the caller takes one screenshot, full frame or clipped to the candidates (collectContrast in checkBrowser.ts);
// __contrastAuditRestoreIfPending() restores the paint, and contrast-measure.ts reads the shot in Node.

// Sampling inside the box reads the exact pixels behind the glyphs; a ring outside the text misreads
// neighbouring panels, rounded pills, blurred glass and partial decorations.

/* eslint-disable */
window.__contrastAuditPrepare = function (occludedSelectors) {
  // Resolved once by element identity: the layout and contrast audits format selectors differently.
  var layoutOccluded = [];
  for (var o = 0; o < (occludedSelectors || []).length; o++) {
    try {
      var flagged = document.querySelector(occludedSelectors[o]);
      if (flagged) layoutOccluded.push(flagged);
    } catch (err) {}
  }
  // SVG text (<text>, <tspan>, <textPath>) is painted via the `fill`
  // property, not `color` — the two are independent CSS properties in SVG.
  // A page can set `fill` (inline style, `fill` attribute, or a CSS rule)
  // without ever touching `color`, in which case getComputedStyle(el).color
  // resolves to the inherited/initial value (often black) and does not
  // reflect what's actually rendered on screen.
  function isSvgTextElement(el) {
    return !!el.ownerSVGElement;
  }

  // Raster-free contrast: a leaf text box whose backdrop is provably one opaque CSS colour needs no
  // screenshot. Anything this cannot prove (overlays, images, blending, rotation, round corners) returns null.
  var REPLACED = /^(IMG|VIDEO|CANVAS|IFRAME|OBJECT|EMBED|INPUT|TEXTAREA|SELECT|svg|PICTURE)$/;
  var paintCache = new Map();
  function blends(cs) {
    return (
      cs.opacity !== "1" ||
      cs.filter !== "none" ||
      (cs.backdropFilter || cs.webkitBackdropFilter || "none") !== "none" ||
      cs.mixBlendMode !== "normal" ||
      (cs.maskImage || cs.webkitMaskImage || "none") !== "none" ||
      cs.clipPath !== "none"
    );
  }
  function axisAligned(cs) {
    var t = cs.transform;
    if (t === "none") return true;
    var m = t.match(/^matrix\(([^)]+)\)$/);
    if (!m) return false;
    var v = m[1].split(",").map(parseFloat);
    return v[1] === 0 && v[2] === 0;
  }
  function pseudoPaints(el) {
    return ["::before", "::after"].some(function (pseudo) {
      var content = getComputedStyle(el, pseudo).content;
      return content !== "none" && content !== "normal";
    });
  }
  function hasOwnText(el) {
    for (var n = el.firstChild; n; n = n.nextSibling) {
      if (n.nodeType === 3 && /\S/.test(n.nodeValue || "")) return true;
    }
    return false;
  }
  function boxPaints(el, cs) {
    var bg = parseColor(cs.backgroundColor || "");
    return (
      (cs.backgroundImage || "none") !== "none" ||
      !bg ||
      bg[3] !== 0 ||
      ["Top", "Right", "Bottom", "Left"].some(function (side) {
        return (
          cs["border" + side + "Style"] !== "none" && parseFloat(cs["border" + side + "Width"]) > 0
        );
      }) ||
      cs.boxShadow !== "none" ||
      (cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) > 0) ||
      pseudoPaints(el)
    );
  }
  // True unless the element provably adds no pixels of its own.
  function paints(el) {
    if (paintCache.has(el)) return paintCache.get(el);
    var cs = getComputedStyle(el);
    var result =
      cs.visibility === "hidden" && cs.filter === "none"
        ? false
        : REPLACED.test(el.tagName) ||
          !!el.ownerSVGElement ||
          hasOwnText(el) ||
          boxPaints(el, cs) ||
          blends(cs);
    paintCache.set(el, result);
    return result;
  }
  function intersects(a, b) {
    return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  }
  function solidBackdrop(el, rect, cs) {
    if (el.children.length > 0 || el.ownerSVGElement || cs.textShadow !== "none") return null;
    if (cs.textDecorationLine !== "none" || boxPaints(el, cs) || !axisAligned(cs)) return null;
    if ((cs.backdropFilter || cs.webkitBackdropFilter || "none") !== "none") return null;
    var region = {
      left: Math.max(0, rect.left),
      top: Math.max(0, rect.top),
      right: Math.min(window.innerWidth, rect.right),
      bottom: Math.min(window.innerHeight, rect.bottom),
    };
    if (region.right <= region.left || region.bottom <= region.top) return null;
    var chain = new Set([el]);
    var solid = null;
    for (var a = el.parentElement; a; a = a.parentElement) {
      chain.add(a);
      var acs = getComputedStyle(a);
      if (blends(acs) || !axisAligned(acs) || pseudoPaints(a)) return null;
      if (a === document.body || a === document.documentElement) {
        if (!solid) solid = canvasColor(a, acs, region);
        if (!solid && (a === document.documentElement || boxPaints(a, acs))) return null;
        continue;
      }
      if (solid) {
        if (acs.overflow !== "visible" && !contains(a.getBoundingClientRect(), acs, region))
          return null;
        continue;
      }
      var bg =
        (acs.backgroundImage || "none") === "none" ? parseColor(acs.backgroundColor || "") : null;
      if (bg && bg[3] === 1) {
        var radius = ["TopLeft", "TopRight", "BottomRight", "BottomLeft"].some(function (corner) {
          return parseFloat(acs["border" + corner + "Radius"]) > 0;
        });
        if (radius || !contains(a.getBoundingClientRect(), acs, region)) return null;
        solid = bg;
        continue;
      }
      if (hasOwnText(a) || boxPaints(a, acs)) return null;
    }
    if (!solid) return null;
    var all = document.querySelectorAll("*");
    for (var i = 0; i < all.length; i++) {
      var other = all[i];
      if (chain.has(other) || !intersects(other.getBoundingClientRect(), region)) continue;
      if (paints(other)) return null;
    }
    return [solid[0], solid[1], solid[2]];
  }
  // body's background paints the whole canvas unless html has its own (CSS background propagation).
  function canvasColor(el, cs, region) {
    var bg =
      (cs.backgroundImage || "none") === "none" ? parseColor(cs.backgroundColor || "") : null;
    var html = document.documentElement;
    var htmlCs = getComputedStyle(html);
    var htmlBg = parseColor(htmlCs.backgroundColor || "");
    var htmlPaints = (htmlCs.backgroundImage || "none") !== "none" || !htmlBg || htmlBg[3] !== 0;
    if (el === html) return bg && bg[3] === 1 ? bg : null;
    if (!bg || bg[3] !== 1) return null;
    return htmlPaints && !contains(el.getBoundingClientRect(), cs, region) ? null : bg;
  }
  function contains(box, cs, region) {
    return (
      box.left + parseFloat(cs.borderLeftWidth) <= region.left &&
      box.top + parseFloat(cs.borderTopWidth) <= region.top &&
      box.right - parseFloat(cs.borderRightWidth) >= region.right &&
      box.bottom - parseFloat(cs.borderBottomWidth) >= region.bottom
    );
  }

  function parseColor(c) {
    var m = (c || "").match(/^rgba?\(([^)]+)\)$/i);
    if (!m) {
      var mix = (c || "").match(
        /^color-mix\(\s*in\s+srgb\s*,\s*(rgba?\([^)]+\))\s+(\d+(?:\.\d+)?|\.\d+)%\s*,\s*(rgba?\([^)]+\))\s+(\d+(?:\.\d+)?|\.\d+)%\s*\)$/i,
      );
      if (!mix) return null;
      var first = parseColor(mix[1]);
      var second = parseColor(mix[3]);
      var firstWeight = parseFloat(mix[2]);
      var secondWeight = parseFloat(mix[4]);
      var weightTotal = firstWeight + secondWeight;
      if (!first || !second || !isFinite(weightTotal) || weightTotal <= 0) return null;
      return first.map(function (channel, index) {
        return (channel * firstWeight + second[index] * secondWeight) / weightTotal;
      });
    }
    var p = m[1].split(",").map(function (s) {
      return parseFloat(s.trim());
    });
    if (
      (p.length !== 3 && p.length !== 4) ||
      p.some(function (v) {
        return !isFinite(v);
      })
    )
      return null;
    return [p[0], p[1], p[2], p[3] != null ? p[3] : 1];
  }

  // The colours a url(#id) fill paints (gradient stops, through href); [] when it names no gradient.
  function gradientStops(fill) {
    var ref = /^url\("?[^"#)]*#([^")]+)"?\)/.exec(fill || "");
    if (!ref) return null;
    var grad = document.getElementById(ref[1]);
    for (var hops = 0; grad && hops < 8; hops++) {
      if (!/^(linear|radial)Gradient$/.test(grad.localName)) return [];
      var stops = grad.querySelectorAll(":scope > stop");
      if (stops.length) return Array.prototype.map.call(stops, stopColor).filter(Boolean);
      var href = grad.getAttribute("href") || grad.getAttribute("xlink:href") || "";
      grad = href.charAt(0) === "#" ? document.getElementById(href.slice(1)) : null;
    }
    return [];
  }

  function stopColor(stop) {
    var stopStyle = getComputedStyle(stop);
    var color = parseColor(stopStyle.stopColor);
    if (color) color[3] *= parseFloat(stopStyle.stopOpacity);
    return color && color[3] > 0.01 ? color : null;
  }

  function selectorOf(el) {
    if (el.id) return "#" + el.id;
    var cls = Array.from(el.classList).slice(0, 2).join(".");
    return cls ? el.tagName.toLowerCase() + "." + cls : el.tagName.toLowerCase();
  }

  function hasClipPath(el) {
    for (var ce = el; ce; ce = ce.parentElement) {
      var cp = getComputedStyle(ce).clipPath;
      if (cp && cp !== "none") return true;
    }
    return false;
  }

  var CLIP_PROBE_COLS = [0.05, 0.25, 0.5, 0.75, 0.95];
  var CLIP_PROBE_ROWS = [0.25, 0.5, 0.75];

  var compositionBoxPaint = new WeakMap();
  var COMPOSITION_BOX_TAGS = new Set(["DIV", "SECTION"]);

  function hasContainerPaint(style) {
    var background = parseColor(style.backgroundColor);
    if (
      style.backgroundColor &&
      style.backgroundColor !== "transparent" &&
      (!background || background[3] > 0)
    )
      return true;
    if (
      ["backgroundImage", "boxShadow", "filter", "backdropFilter"].some(function (property) {
        return style[property] && style[property] !== "none";
      })
    )
      return true;
    if (parseFloat(style.outlineWidth) > 0 && style.outlineStyle !== "none") return true;
    return ["Top", "Right", "Bottom", "Left"].some(function (side) {
      return (
        parseFloat(style["border" + side + "Width"]) > 0 &&
        style["border" + side + "Style"] !== "none"
      );
    });
  }

  function isUnpaintedCompositionBox(el) {
    if (!el || !el.matches("[data-composition-id], [data-hf-inner-root]")) return false;
    if (!el.closest("[data-composition-id]")) return false;
    if (
      el.namespaceURI !== "http://www.w3.org/1999/xhtml" ||
      !COMPOSITION_BOX_TAGS.has(el.tagName) ||
      el.shadowRoot
    )
      return false;
    if (compositionBoxPaint.has(el)) return !compositionBoxPaint.get(el);
    var painted =
      Array.from(el.childNodes).some(function (child) {
        return child.nodeType === 3 && (child.textContent || "").trim().length > 0;
      }) || hasContainerPaint(getComputedStyle(el));
    if (!painted) {
      painted = ["::before", "::after"].some(function (pseudo) {
        var content = getComputedStyle(el, pseudo).content;
        return content && content !== "none" && content !== "normal";
      });
    }
    compositionBoxPaint.set(el, !!painted);
    return !painted;
  }

  function paintsAnyProbePoint(el, rect, skipCompositionBoxes) {
    // Keep probe resolution aligned with layout-audit.browser.js. Edge strips
    // narrower than the nearest probe point are treated as clipped away to
    // avoid noisy typewriter pre-reveal contrast reports.
    for (var ci = 0; ci < CLIP_PROBE_COLS.length; ci++) {
      for (var ri = 0; ri < CLIP_PROBE_ROWS.length; ri++) {
        var x = rect.left + rect.width * CLIP_PROBE_COLS[ci];
        var y = rect.top + rect.height * CLIP_PROBE_ROWS[ri];
        var hits =
          skipCompositionBoxes && typeof document.elementsFromPoint === "function"
            ? document.elementsFromPoint(x, y)
            : [document.elementFromPoint(x, y)];
        for (var hit of hits) {
          if (hit === el || el.contains(hit)) return true;
          if (!skipCompositionBoxes || !isUnpaintedCompositionBox(hit)) break;
        }
      }
    }
    return false;
  }

  // A clip-path can shrink an element's painted region to nothing (a typewriter
  // span pre-reveal at `inset(0 100% 0 0)`, or `circle(0px)`) while its box and
  // colours read normally; it then paints zero pixels and measures a meaningless
  // background-on-background ratio. clip-path drives hit-testing, so a fully
  // clipped element is unreachable by elementFromPoint across its box. Probe only
  // when a clip-path is in effect (self or ancestor) so genuinely-occluded but
  // unclipped text is not skipped.
  function isClippedAway(el, rect) {
    if (typeof document.elementFromPoint !== "function") return false;
    if (!hasClipPath(el)) return false;
    return !paintsAnyProbePoint(el, rect, true);
  }

  function isIntentionallyOccluded(el, rect) {
    if (typeof document.elementFromPoint !== "function") return false;
    if (!el.closest || !el.closest("[data-layout-allow-occlusion]")) return false;
    return !paintsAnyProbePoint(el, rect, true);
  }

  // Outline and shadow layers are often a second copy of the caption stacked
  // under the fill copy (stroked, or offset by a few pixels). Measured alone,
  // that copy reads as dark text on the backdrop, but what a viewer reads is the
  // fill painted over it, which is measured against the outline. A copy counts
  // as covering this text when it has the same text, sits above it at the
  // text's centre, paints an opaque colour, and its glyphs cover at least 80%
  // of the larger of the two (the bar the layout audit's content_overlap uses).
  function ownOpacityBelow(el, ancestor) {
    var opacity = 1;
    for (var current = el; current && current !== ancestor; current = current.parentElement) {
      var parsed = parseFloat(getComputedStyle(current).opacity);
      if (isFinite(parsed)) opacity *= parsed;
    }
    return opacity;
  }

  function isCoveredBySameTextCopy(el, rect) {
    if (typeof document.elementsFromPoint !== "function") return false;
    var text = (el.textContent || "").trim();
    var hits = document.elementsFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    for (var h = 0; h < hits.length; h++) {
      var copy = hits[h];
      if (copy === el || el.contains(copy)) return false;
      if (copy.contains(el) || (copy.textContent || "").trim() !== text) continue;
      var color = parseColor(getComputedStyle(copy).color);
      if (!color || color[3] < 0.99) continue;
      var common = copy.parentElement;
      while (common && !common.contains(el)) common = common.parentElement;
      if (ownOpacityBelow(copy, common) < 0.99) continue;
      var copyRect = glyphRectOf(copy, isSvgTextElement(copy));
      var width = Math.min(rect.right, copyRect.right) - Math.max(rect.left, copyRect.left);
      var height = Math.min(rect.bottom, copyRect.bottom) - Math.max(rect.top, copyRect.top);
      var larger = Math.max(rect.width * rect.height, copyRect.width * copyRect.height);
      if (width > 0 && height > 0 && width * height >= larger * 0.8) return true;
    }
    return false;
  }

  function hideOwnPaint(el, isSvgText, stroke) {
    // Hide this element's OWN text paint so the caller's next screenshot
    // reveals the true pixels behind the glyphs. Layout-neutral: color/fill
    // never affect box geometry. `!important` beats any non-!important rule
    // that might otherwise win on specificity; we restore the exact prior
    // inline value (or remove the property entirely) afterward.
    //
    // A `transition` on color/fill would otherwise animate this hide instead
    // of applying it instantly — the caller's screenshot lands in the same
    // task-queue gap as the transition's own frames, so it can catch a
    // partially-transparent (still partly the original color) glyph instead
    // of a fully hidden one, contaminating the background sample. Force
    // `transition: none` alongside color/fill so the hide is atomic, and
    // restore it alongside them.
    var origTransition = el.style.getPropertyValue("transition");
    var origTransitionPriority = el.style.getPropertyPriority("transition");
    el.style.setProperty("transition", "none", "important");
    var origColor = el.style.getPropertyValue("color");
    var origColorPriority = el.style.getPropertyPriority("color");
    el.style.setProperty("color", "transparent", "important");
    var origFill = null,
      origFillPriority = null;
    if (isSvgText) {
      origFill = el.style.getPropertyValue("fill");
      origFillPriority = el.style.getPropertyPriority("fill");
      el.style.setProperty("fill", "transparent", "important");
    }
    var origStrokeColor = null,
      origStrokeColorPriority = null;
    if (stroke) {
      origStrokeColor = el.style.getPropertyValue("-webkit-text-stroke-color");
      origStrokeColorPriority = el.style.getPropertyPriority("-webkit-text-stroke-color");
      el.style.setProperty("-webkit-text-stroke-color", "transparent", "important");
    }
    return {
      el: el,
      origTransition: origTransition,
      origTransitionPriority: origTransitionPriority,
      origColor: origColor,
      origColorPriority: origColorPriority,
      origFill: origFill,
      origFillPriority: origFillPriority,
      origStrokeColor: origStrokeColor,
      origStrokeColorPriority: origStrokeColorPriority,
      hasStroke: !!stroke,
      isSvgText: isSvgText,
    };
  }

  function clipsOverflow(value) {
    return value === "hidden" || value === "clip" || value === "scroll" || value === "auto";
  }

  function makeRect(left, top, right, bottom) {
    var width = Math.max(0, right - left);
    var height = Math.max(0, bottom - top);
    return {
      x: left,
      y: top,
      left: left,
      top: top,
      right: left + width,
      bottom: top + height,
      width: width,
      height: height,
    };
  }

  function glyphRectOf(el, isSvgText) {
    if (!isSvgText && typeof document.createRange === "function") {
      var left = Infinity,
        top = Infinity,
        right = -Infinity,
        bottom = -Infinity;
      for (var i = 0; i < el.childNodes.length; i++) {
        var child = el.childNodes[i];
        if (child.nodeType !== 3 || !(child.textContent || "").trim()) continue;
        var range = document.createRange();
        range.selectNodeContents(child);
        var rects = range.getClientRects();
        for (var j = 0; j < rects.length; j++) {
          var r = rects[j];
          if (r.width <= 0.5 || r.height <= 0.5) continue;
          if (r.left < left) left = r.left;
          if (r.top < top) top = r.top;
          if (r.right > right) right = r.right;
          if (r.bottom > bottom) bottom = r.bottom;
        }
        range.detach();
      }
      if (right > left && bottom > top) return makeRect(left, top, right, bottom);
    }
    var box = el.getBoundingClientRect();
    return makeRect(box.left, box.top, box.right, box.bottom);
  }

  function cropByOverflow(rect, node, style) {
    var clipX = clipsOverflow(style.overflowX || style.overflow);
    var clipY = clipsOverflow(style.overflowY || style.overflow);
    if (!clipX && !clipY) return rect;
    var box = node.getBoundingClientRect();
    return makeRect(
      clipX ? Math.max(rect.left, box.left) : rect.left,
      clipY ? Math.max(rect.top, box.top) : rect.top,
      clipX ? Math.min(rect.right, box.right) : rect.right,
      clipY ? Math.min(rect.bottom, box.bottom) : rect.bottom,
    );
  }

  function establishesFixedContainingBlock(style) {
    var hasProp = function (value) {
      return !!value && value !== "none";
    };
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

  function containingBlockOf(el, style) {
    var pos = style.position;
    var anc = el.parentElement;
    if (pos !== "absolute" && pos !== "fixed") {
      return anc && anc !== document.body && anc !== document.documentElement ? anc : null;
    }
    while (anc && anc !== document.body && anc !== document.documentElement) {
      var acs = getComputedStyle(anc);
      if (pos === "absolute" && acs.position !== "static") return anc;
      if (establishesFixedContainingBlock(acs)) return anc;
      anc = anc.parentElement;
    }
    return null;
  }

  function cropToContainingOverflow(el, cs, rect) {
    var cur = el;
    var curStyle = cs;
    while (cur) {
      var cb = containingBlockOf(cur, curStyle);
      if (!cb) break;
      var cbStyle = getComputedStyle(cb);
      rect = cropByOverflow(rect, cb, cbStyle);
      if (rect.width < 8 || rect.height < 8) return rect;
      cur = cb;
      curStyle = cbStyle;
    }
    return rect;
  }

  var out = [];
  var restores = [];
  var pending = [];
  // Registered BEFORE the walk starts (not after it finishes) and pushed to
  // incrementally as each element is hidden: if getComputedStyle/
  // getBoundingClientRect/etc. throws partway through the walk (e.g. on a
  // detached or otherwise pathological element), everything hidden before
  // the throw is still reachable for restore instead of leaking hidden
  // indefinitely.
  window.__contrastAuditRestores = restores;
  var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
  var node;
  while ((node = walker.nextNode())) {
    var el = node;

    // Must have a direct text node child
    var hasText = false;
    for (var i = 0; i < el.childNodes.length; i++) {
      if (
        el.childNodes[i].nodeType === 3 &&
        (el.childNodes[i].textContent || "").trim().length > 0
      ) {
        hasText = true;
        break;
      }
    }
    if (!hasText) continue;

    // Same decorative opt-out the layout audit honors: text marked (or inside)
    // data-layout-ignore is set dressing, not copy a viewer must read —
    // deliberately dim rail labels, ghost typography, texture text.
    if (el.closest && el.closest("[data-layout-ignore]")) continue;

    var cs = getComputedStyle(el);
    if (cs.visibility === "hidden" || cs.display === "none") continue;
    if (parseFloat(cs.opacity) <= 0.01) continue;

    // Skip when an ancestor is hidden (DOM inheritance applies regardless of containing block).
    var anc = el.parentElement,
      ancHidden = false;
    while (anc && anc !== document.body) {
      var acs = getComputedStyle(anc);
      if (
        acs.visibility === "hidden" ||
        acs.display === "none" ||
        parseFloat(acs.opacity) <= 0.01
      ) {
        ancHidden = true;
        break;
      }
      anc = anc.parentElement;
    }
    if (ancHidden) continue;

    var isSvgText = isSvgTextElement(el);
    var rawRect = glyphRectOf(el, isSvgText);
    var rect = makeRect(
      Math.max(rawRect.left, 0),
      Math.max(rawRect.top, 0),
      Math.min(rawRect.right, window.innerWidth),
      Math.min(rawRect.bottom, window.innerHeight),
    );
    rect = cropByOverflow(rect, el, cs);
    if (rect.width < 8 || rect.height < 8) continue;
    rect = cropToContainingOverflow(el, cs, rect);
    if (rect.width < 8 || rect.height < 8) continue;
    if (isClippedAway(el, rect)) continue;
    // The layout audit's explicit occlusion opt-out means this text is allowed
    // to sit behind another scene. Skip contrast only while every probe point
    // is actually covered; the same copy is audited normally when visible.
    if (isIntentionallyOccluded(el, rect)) continue;
    if (isCoveredBySameTextCopy(el, rect)) continue;
    if (layoutOccluded.indexOf(el) !== -1) continue;

    // SVG text paints `fill`, not `color`. A gradient fill is judged by its weakest stop; a pattern
    // or a missing reference has no colour to judge, so the text is skipped.
    var fgStops = isSvgText ? gradientStops(cs.fill) : null;
    if (fgStops && !fgStops.length) continue;
    var fg = fgStops
      ? fgStops[0]
      : isSvgText
        ? parseColor(cs.fill) || parseColor(cs.color)
        : parseColor(cs.color);
    if (!fg) continue;
    if (fg[3] <= 0.01) continue;
    var strokeWidth = parseFloat(cs.webkitTextStrokeWidth || "0");
    var stroke = strokeWidth > 0 ? parseColor(cs.webkitTextStrokeColor || "") : null;
    if (stroke && stroke[3] <= 0.01) stroke = null;

    var fontSize = parseFloat(cs.fontSize);
    var fontWeight = Number(cs.fontWeight) || 400;
    var large = fontSize >= 24 || (fontSize >= 19 && fontWeight >= 700);

    // Glyphs sit on this element's own fill. The bounding box also contains
    // border-radius corners and neighbouring pixels, and those read as the
    // panel behind a circular avatar. An opaque background with no image is
    // the fill; pixel sampling stays for transparent text.
    var ownBg = null;
    if ((cs.backgroundImage || "none") === "none") {
      var parsedOwnBg = parseColor(cs.backgroundColor || "");
      if (parsedOwnBg && parsedOwnBg[3] >= 0.99) ownBg = parsedOwnBg;
    }

    pending.push([el, isSvgText, stroke]);
    out.push({
      selector: selectorOf(el),
      text: (el.textContent || "").trim().slice(0, 50),
      fg: fg,
      fgStops: fgStops,
      stroke: stroke,
      fontSize: fontSize,
      fontWeight: fontWeight,
      large: large,
      ownBg: ownBg,
      solidBg: ownBg ? null : solidBackdrop(el, rect, cs),
      bbox: { x: rect.x, y: rect.y, w: rect.width, h: rect.height },
    });
  }

  // Hidden only after the walk: a descendant read later would inherit an ancestor's hidden color or stroke.
  for (var p = 0; p < pending.length; p++) {
    restores.push(hideOwnPaint(pending[p][0], pending[p][1], pending[p][2]));
  }
  return out;
};

function __contrastAuditRestoreAll() {
  var restores = window.__contrastAuditRestores;
  if (!restores) return;
  for (var i = 0; i < restores.length; i++) {
    var r = restores[i];
    if (r.origColor) r.el.style.setProperty("color", r.origColor, r.origColorPriority);
    else r.el.style.removeProperty("color");
    if (r.isSvgText) {
      if (r.origFill) r.el.style.setProperty("fill", r.origFill, r.origFillPriority);
      else r.el.style.removeProperty("fill");
    }
    if (r.hasStroke) {
      if (r.origStrokeColor)
        r.el.style.setProperty(
          "-webkit-text-stroke-color",
          r.origStrokeColor,
          r.origStrokeColorPriority,
        );
      else r.el.style.removeProperty("-webkit-text-stroke-color");
    }
    if (r.origTransition)
      r.el.style.setProperty("transition", r.origTransition, r.origTransitionPriority);
    else r.el.style.removeProperty("transition");
  }
  window.__contrastAuditRestores = null;
}

// Called right after the screenshot, and again if anything threw before that: a no-op once restored.
window.__contrastAuditRestoreIfPending = function () {
  __contrastAuditRestoreAll();
};
