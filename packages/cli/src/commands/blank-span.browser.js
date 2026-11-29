// blank_span's page half (utils/blankSpan.ts): does a frame show only the bare stage, by motion-signature's framesDiffer.
(function () {
  const CONTENT_TAGS = new Set(["IMG", "VIDEO", "CANVAS", "SVG", "IFRAME", "OBJECT", "EMBED"]);
  const RENDERED_OPTIONS = { opacityProperty: true, visibilityProperty: true };
  const PNG_PREFIX = "data:image/png;base64,";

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

  async function stageFrame(color, png) {
    const image = new Image();
    image.src = PNG_PREFIX + png;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d");
    context.fillStyle = color;
    context.fillRect(0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/png").slice(PNG_PREFIX.length);
  }

  window.__hyperframesStageIsEmpty = async function stageIsEmpty(png) {
    const root = window.__hyperframesMotionSignature.compositionRoot();
    const color = stageColor(root);
    if (color === null || rendersAnything(root)) return false;
    return !(await window.__hyperframesFramesDiffer(await stageFrame(color, png), png));
  };
})();
