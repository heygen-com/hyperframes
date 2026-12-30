// blank_span's page half (utils/blankSpan.ts): the stage's own colour while nothing on it renders, else null.
(function () {
  const CONTENT_TAGS = new Set(["IMG", "VIDEO", "CANVAS", "SVG", "IFRAME", "OBJECT", "EMBED"]);
  const RENDERED_OPTIONS = { opacityProperty: true, visibilityProperty: true };

  // An `rgb()` or `rgba()` colour's alpha; null for any other notation, which is never read as transparent.
  function alphaOf(color) {
    const match = /^rgba?\(([^)]*)\)$/.exec(color);
    if (!match) return null;
    const parts = match[1].split(/[\s,/]+/).filter(Boolean);
    return parts.length === 4 ? Number.parseFloat(parts[3]) : 1;
  }

  // The colour behind everything: the first background colour at or above the root that is not transparent.
  function stageColor(root) {
    for (let element = root; element; element = element.parentElement) {
      const color = getComputedStyle(element).backgroundColor;
      if (alphaOf(color) !== 0) return color;
    }
    return null;
  }

  function hasPseudoContent(element) {
    return ["::before", "::after"].some((pseudo) => {
      const content = getComputedStyle(element, pseudo).content;
      return content !== "none" && content !== "normal";
    });
  }

  function hasOwnText(element) {
    return Array.from(element.childNodes).some(
      (node) => node.nodeType === Node.TEXT_NODE && (node.textContent || "").trim() !== "",
    );
  }

  // fallow-ignore-next-line complexity
  function paintsSomething(element) {
    if (CONTENT_TAGS.has(element.tagName.toUpperCase())) return true;
    const style = getComputedStyle(element);
    if (style.backgroundImage !== "none" || alphaOf(style.backgroundColor) !== 0) return true;
    return hasOwnText(element) || hasPseudoContent(element);
  }

  // Off the canvas, clipped, filtered or covered, a rendered element still means the stage is in use.
  function rendersAnything(root) {
    return Array.from(root.querySelectorAll("*")).some(
      (element) => element.checkVisibility(RENDERED_OPTIONS) && paintsSomething(element),
    );
  }

  // Any CSS colour notation, as the canvas paints it.
  function painted(color) {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d");
    if (!context) return null;
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
    return Array.from(context.getImageData(0, 0, 1, 1).data);
  }

  window.__hyperframesEmptyStageColor = function emptyStageColor() {
    const root = window.__hyperframesMotionSignature.compositionRoot();
    const color = stageColor(root);
    return color === null || rendersAnything(root) ? null : painted(color);
  };
})();
