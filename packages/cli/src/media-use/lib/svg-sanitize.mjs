// GENERATED — do not hand-edit. Source: packages/core/src/figma/sanitizeSvg.ts, bundled by
// scripts/generate-media-use-svg-sanitize.mjs so media-use's zero-install `node --test` lane can
// still run the real sanitizer. Regenerate: node scripts/generate-media-use-svg-sanitize.mjs
var ac = Object.create;
var wi = Object.defineProperty;
var cc = Object.getOwnPropertyDescriptor;
var Ac = Object.getOwnPropertyNames;
var lc = Object.getPrototypeOf,
  dc = Object.prototype.hasOwnProperty;
var hc = ((t) =>
  typeof require < "u"
    ? require
    : typeof Proxy < "u"
      ? new Proxy(t, { get: (e, u) => (typeof require < "u" ? require : e)[u] })
      : t)(function (t) {
  if (typeof require < "u") return require.apply(this, arguments);
  throw Error('Dynamic require of "' + t + '" is not supported');
});
var N = (t, e) => () => {
    try {
      return (e || t((e = { exports: {} }).exports, e), e.exports);
    } catch (u) {
      throw ((e = 0), u);
    }
  },
  Ii = (t, e) => {
    for (var u in e) wi(t, u, { get: e[u], enumerable: !0 });
  },
  fc = (t, e, u, r) => {
    if ((e && typeof e == "object") || typeof e == "function")
      for (let s of Ac(e))
        !dc.call(t, s) &&
          s !== u &&
          wi(t, s, { get: () => e[s], enumerable: !(r = cc(e, s)) || r.enumerable });
    return t;
  };
var Ce = (t, e, u) => (
  (u = t != null ? ac(lc(t)) : {}),
  fc(e || !t || !t.__esModule ? wi(u, "default", { value: t, enumerable: !0 }) : u, t)
);
var Qt = N((mp, na) => {
  na.exports = {
    trueFunc: function () {
      return !0;
    },
    falseFunc: function () {
      return !1;
    },
  };
});
var jr = N((qe) => {
  "use strict";
  Object.defineProperty(qe, "__esModule", { value: !0 });
  qe.AttributeAction = qe.IgnoreCaseMode = qe.SelectorType = void 0;
  var RA;
  (function (t) {
    ((t.Attribute = "attribute"),
      (t.Pseudo = "pseudo"),
      (t.PseudoElement = "pseudo-element"),
      (t.Tag = "tag"),
      (t.Universal = "universal"),
      (t.Adjacent = "adjacent"),
      (t.Child = "child"),
      (t.Descendant = "descendant"),
      (t.Parent = "parent"),
      (t.Sibling = "sibling"),
      (t.ColumnCombinator = "column-combinator"));
  })((RA = qe.SelectorType || (qe.SelectorType = {})));
  qe.IgnoreCaseMode = { Unknown: null, QuirksMode: "quirks", IgnoreCase: !0, CaseSensitive: !1 };
  var MA;
  (function (t) {
    ((t.Any = "any"),
      (t.Element = "element"),
      (t.End = "end"),
      (t.Equals = "equals"),
      (t.Exists = "exists"),
      (t.Hyphen = "hyphen"),
      (t.Not = "not"),
      (t.Start = "start"));
  })((MA = qe.AttributeAction || (qe.AttributeAction = {})));
});
var la = N((cu) => {
  "use strict";
  Object.defineProperty(cu, "__esModule", { value: !0 });
  cu.parse = cu.isTraversal = void 0;
  var I = jr(),
    oa = /^[^\\#]?(?:\\(?:[\da-f]{1,6}\s?|.)|[\w\-\u00b0-\uFFFF])+/,
    FA = /\\([\da-f]{1,6}\s?|(\s)|.)/gi,
    kA = new Map([
      [126, I.AttributeAction.Element],
      [94, I.AttributeAction.Start],
      [36, I.AttributeAction.End],
      [42, I.AttributeAction.Any],
      [33, I.AttributeAction.Not],
      [124, I.AttributeAction.Hyphen],
    ]),
    OA = new Set(["has", "not", "matches", "is", "where", "host", "host-context"]);
  function ca(t) {
    switch (t.type) {
      case I.SelectorType.Adjacent:
      case I.SelectorType.Child:
      case I.SelectorType.Descendant:
      case I.SelectorType.Parent:
      case I.SelectorType.Sibling:
      case I.SelectorType.ColumnCombinator:
        return !0;
      default:
        return !1;
    }
  }
  cu.isTraversal = ca;
  var LA = new Set(["contains", "icontains"]);
  function GA(t, e, u) {
    var r = parseInt(e, 16) - 65536;
    return r !== r || u
      ? e
      : r < 0
        ? String.fromCharCode(r + 65536)
        : String.fromCharCode((r >> 10) | 55296, (r & 1023) | 56320);
  }
  function Ju(t) {
    return t.replace(FA, GA);
  }
  function gn(t) {
    return t === 39 || t === 34;
  }
  function aa(t) {
    return t === 32 || t === 9 || t === 10 || t === 12 || t === 13;
  }
  function QA(t) {
    var e = [],
      u = Aa(e, "".concat(t), 0);
    if (u < t.length) throw new Error("Unmatched selector: ".concat(t.slice(u)));
    return e;
  }
  cu.parse = QA;
  function Aa(t, e, u) {
    var r = [];
    function s(ue) {
      var re = e.slice(u + ue).match(oa);
      if (!re) throw new Error("Expected name, found ".concat(e.slice(u)));
      var Eu = re[0];
      return ((u += ue + Eu.length), Ju(Eu));
    }
    function i(ue) {
      for (u += ue; u < e.length && aa(e.charCodeAt(u)); ) u++;
    }
    function n() {
      u += 1;
      for (var ue = u, re = 1; re > 0 && u < e.length; u++)
        e.charCodeAt(u) === 40 && !o(u) ? re++ : e.charCodeAt(u) === 41 && !o(u) && re--;
      if (re) throw new Error("Parenthesis not matched");
      return Ju(e.slice(ue, u - 1));
    }
    function o(ue) {
      for (var re = 0; e.charCodeAt(--ue) === 92; ) re++;
      return (re & 1) === 1;
    }
    function a() {
      if (r.length > 0 && ca(r[r.length - 1]))
        throw new Error("Did not expect successive traversals.");
    }
    function c(ue) {
      if (r.length > 0 && r[r.length - 1].type === I.SelectorType.Descendant) {
        r[r.length - 1].type = ue;
        return;
      }
      (a(), r.push({ type: ue }));
    }
    function d(ue, re) {
      r.push({
        type: I.SelectorType.Attribute,
        name: ue,
        action: re,
        value: s(1),
        namespace: null,
        ignoreCase: "quirks",
      });
    }
    function m() {
      if (
        (r.length && r[r.length - 1].type === I.SelectorType.Descendant && r.pop(), r.length === 0)
      )
        throw new Error("Empty sub-selector");
      t.push(r);
    }
    if ((i(0), e.length === u)) return u;
    e: for (; u < e.length; ) {
      var x = e.charCodeAt(u);
      switch (x) {
        case 32:
        case 9:
        case 10:
        case 12:
        case 13: {
          ((r.length === 0 || r[0].type !== I.SelectorType.Descendant) &&
            (a(), r.push({ type: I.SelectorType.Descendant })),
            i(1));
          break;
        }
        case 62: {
          (c(I.SelectorType.Child), i(1));
          break;
        }
        case 60: {
          (c(I.SelectorType.Parent), i(1));
          break;
        }
        case 126: {
          (c(I.SelectorType.Sibling), i(1));
          break;
        }
        case 43: {
          (c(I.SelectorType.Adjacent), i(1));
          break;
        }
        case 46: {
          d("class", I.AttributeAction.Element);
          break;
        }
        case 35: {
          d("id", I.AttributeAction.Equals);
          break;
        }
        case 91: {
          i(1);
          var B = void 0,
            W = null;
          (e.charCodeAt(u) === 124
            ? (B = s(1))
            : e.startsWith("*|", u)
              ? ((W = "*"), (B = s(2)))
              : ((B = s(0)),
                e.charCodeAt(u) === 124 && e.charCodeAt(u + 1) !== 61 && ((W = B), (B = s(1)))),
            i(0));
          var Ue = I.AttributeAction.Exists,
            P = kA.get(e.charCodeAt(u));
          if (P) {
            if (((Ue = P), e.charCodeAt(u + 1) !== 61)) throw new Error("Expected `=`");
            i(2);
          } else e.charCodeAt(u) === 61 && ((Ue = I.AttributeAction.Equals), i(1));
          var $e = "",
            et = null;
          if (Ue !== "exists") {
            if (gn(e.charCodeAt(u))) {
              for (
                var gt = e.charCodeAt(u), he = u + 1;
                he < e.length && (e.charCodeAt(he) !== gt || o(he));
              )
                he += 1;
              if (e.charCodeAt(he) !== gt) throw new Error("Attribute value didn't end");
              (($e = Ju(e.slice(u + 1, he))), (u = he + 1));
            } else {
              for (
                var tt = u;
                u < e.length && ((!aa(e.charCodeAt(u)) && e.charCodeAt(u) !== 93) || o(u));
              )
                u += 1;
              $e = Ju(e.slice(tt, u));
            }
            i(0);
            var ut = e.charCodeAt(u) | 32;
            ut === 115 ? ((et = !1), i(1)) : ut === 105 && ((et = !0), i(1));
          }
          if (e.charCodeAt(u) !== 93) throw new Error("Attribute selector didn't terminate");
          u += 1;
          var _t = {
            type: I.SelectorType.Attribute,
            name: B,
            action: Ue,
            value: $e,
            namespace: W,
            ignoreCase: et,
          };
          r.push(_t);
          break;
        }
        case 58: {
          if (e.charCodeAt(u + 1) === 58) {
            r.push({
              type: I.SelectorType.PseudoElement,
              name: s(2).toLowerCase(),
              data: e.charCodeAt(u) === 40 ? n() : null,
            });
            continue;
          }
          var mt = s(1).toLowerCase(),
            _ = null;
          if (e.charCodeAt(u) === 40)
            if (OA.has(mt)) {
              if (gn(e.charCodeAt(u + 1)))
                throw new Error("Pseudo-selector ".concat(mt, " cannot be quoted"));
              if (((_ = []), (u = Aa(_, e, u + 1)), e.charCodeAt(u) !== 41))
                throw new Error("Missing closing parenthesis in :".concat(mt, " (").concat(e, ")"));
              u += 1;
            } else {
              if (((_ = n()), LA.has(mt))) {
                var X = _.charCodeAt(0);
                X === _.charCodeAt(_.length - 1) && gn(X) && (_ = _.slice(1, -1));
              }
              _ = Ju(_);
            }
          r.push({ type: I.SelectorType.Pseudo, name: mt, data: _ });
          break;
        }
        case 44: {
          (m(), (r = []), i(1));
          break;
        }
        default: {
          if (e.startsWith("/*", u)) {
            var Bt = e.indexOf("*/", u + 2);
            if (Bt < 0) throw new Error("Comment was not terminated");
            ((u = Bt + 2), r.length === 0 && i(0));
            break;
          }
          var W = null,
            fe = void 0;
          if (x === 42) ((u += 1), (fe = "*"));
          else if (x === 124) {
            if (((fe = ""), e.charCodeAt(u + 1) === 124)) {
              (c(I.SelectorType.ColumnCombinator), i(2));
              break;
            }
          } else if (oa.test(e.slice(u))) fe = s(0);
          else break e;
          (e.charCodeAt(u) === 124 &&
            e.charCodeAt(u + 1) !== 124 &&
            ((W = fe), e.charCodeAt(u + 1) === 42 ? ((fe = "*"), (u += 2)) : (fe = s(1))),
            r.push(
              fe === "*"
                ? { type: I.SelectorType.Universal, namespace: W }
                : { type: I.SelectorType.Tag, name: fe, namespace: W },
            ));
        }
      }
    }
    return (m(), u);
  }
});
var ba = N((lu) => {
  "use strict";
  var zr =
    (lu && lu.__spreadArray) ||
    function (t, e, u) {
      if (u || arguments.length === 2)
        for (var r = 0, s = e.length, i; r < s; r++)
          (i || !(r in e)) && (i || (i = Array.prototype.slice.call(e, 0, r)), (i[r] = e[r]));
      return t.concat(i || Array.prototype.slice.call(e));
    };
  Object.defineProperty(lu, "__esModule", { value: !0 });
  lu.stringify = void 0;
  var k = jr(),
    fa = ["\\", '"'],
    pa = zr(zr([], fa, !0), ["(", ")"], !1),
    HA = new Set(
      fa.map(function (t) {
        return t.charCodeAt(0);
      }),
    ),
    da = new Set(
      pa.map(function (t) {
        return t.charCodeAt(0);
      }),
    ),
    Au = new Set(
      zr(zr([], pa, !0), ["~", "^", "$", "*", "+", "!", "|", ":", "[", "]", " ", "."], !1).map(
        function (t) {
          return t.charCodeAt(0);
        },
      ),
    );
  function ga(t) {
    return t
      .map(function (e) {
        return e.map(KA).join("");
      })
      .join(", ");
  }
  lu.stringify = ga;
  function KA(t, e, u) {
    switch (t.type) {
      case k.SelectorType.Child:
        return e === 0 ? "> " : " > ";
      case k.SelectorType.Parent:
        return e === 0 ? "< " : " < ";
      case k.SelectorType.Sibling:
        return e === 0 ? "~ " : " ~ ";
      case k.SelectorType.Adjacent:
        return e === 0 ? "+ " : " + ";
      case k.SelectorType.Descendant:
        return " ";
      case k.SelectorType.ColumnCombinator:
        return e === 0 ? "|| " : " || ";
      case k.SelectorType.Universal:
        return t.namespace === "*" && e + 1 < u.length && "name" in u[e + 1]
          ? ""
          : "".concat(ma(t.namespace), "*");
      case k.SelectorType.Tag:
        return ha(t);
      case k.SelectorType.PseudoElement:
        return "::"
          .concat(ct(t.name, Au))
          .concat(t.data === null ? "" : "(".concat(ct(t.data, da), ")"));
      case k.SelectorType.Pseudo:
        return ":"
          .concat(ct(t.name, Au))
          .concat(
            t.data === null
              ? ""
              : "(".concat(typeof t.data == "string" ? ct(t.data, da) : ga(t.data), ")"),
          );
      case k.SelectorType.Attribute: {
        if (
          t.name === "id" &&
          t.action === k.AttributeAction.Equals &&
          t.ignoreCase === "quirks" &&
          !t.namespace
        )
          return "#".concat(ct(t.value, Au));
        if (
          t.name === "class" &&
          t.action === k.AttributeAction.Element &&
          t.ignoreCase === "quirks" &&
          !t.namespace
        )
          return ".".concat(ct(t.value, Au));
        var r = ha(t);
        return t.action === k.AttributeAction.Exists
          ? "[".concat(r, "]")
          : "["
              .concat(r)
              .concat(UA(t.action), '="')
              .concat(ct(t.value, HA), '"')
              .concat(t.ignoreCase === null ? "" : t.ignoreCase ? " i" : " s", "]");
      }
    }
  }
  function UA(t) {
    switch (t) {
      case k.AttributeAction.Equals:
        return "";
      case k.AttributeAction.Element:
        return "~";
      case k.AttributeAction.Start:
        return "^";
      case k.AttributeAction.End:
        return "$";
      case k.AttributeAction.Any:
        return "*";
      case k.AttributeAction.Not:
        return "!";
      case k.AttributeAction.Hyphen:
        return "|";
      case k.AttributeAction.Exists:
        throw new Error("Shouldn't be here");
    }
  }
  function ha(t) {
    return "".concat(ma(t.namespace)).concat(ct(t.name, Au));
  }
  function ma(t) {
    return t !== null ? "".concat(t === "*" ? "*" : ct(t, Au), "|") : "";
  }
  function ct(t, e) {
    for (var u = 0, r = "", s = 0; s < t.length; s++)
      e.has(t.charCodeAt(s)) &&
        ((r += "".concat(t.slice(u, s), "\\").concat(t.charAt(s))), (u = s + 1));
    return r.length > 0 ? r + t.slice(u) : t;
  }
});
var Vu = N((be) => {
  "use strict";
  var WA =
      (be && be.__createBinding) ||
      (Object.create
        ? function (t, e, u, r) {
            r === void 0 && (r = u);
            var s = Object.getOwnPropertyDescriptor(e, u);
            ((!s || ("get" in s ? !e.__esModule : s.writable || s.configurable)) &&
              (s = {
                enumerable: !0,
                get: function () {
                  return e[u];
                },
              }),
              Object.defineProperty(t, r, s));
          }
        : function (t, e, u, r) {
            (r === void 0 && (r = u), (t[r] = e[u]));
          }),
    YA =
      (be && be.__exportStar) ||
      function (t, e) {
        for (var u in t)
          u !== "default" && !Object.prototype.hasOwnProperty.call(e, u) && WA(e, t, u);
      };
  Object.defineProperty(be, "__esModule", { value: !0 });
  be.stringify = be.parse = be.isTraversal = void 0;
  YA(jr(), be);
  var Sa = la();
  Object.defineProperty(be, "isTraversal", {
    enumerable: !0,
    get: function () {
      return Sa.isTraversal;
    },
  });
  Object.defineProperty(be, "parse", {
    enumerable: !0,
    get: function () {
      return Sa.parse;
    },
  });
  var JA = ba();
  Object.defineProperty(be, "stringify", {
    enumerable: !0,
    get: function () {
      return JA.stringify;
    },
  });
});
var Yn = N((Pa) => {
  var Za = {};
  Za.StyleSheet = function () {
    this.parentStyleSheet = null;
  };
  Pa.StyleSheet = Za.StyleSheet;
});
var de = N((_a) => {
  var L = {};
  L.CSSRule = function () {
    ((this.parentRule = null), (this.parentStyleSheet = null));
  };
  L.CSSRule.UNKNOWN_RULE = 0;
  L.CSSRule.STYLE_RULE = 1;
  L.CSSRule.CHARSET_RULE = 2;
  L.CSSRule.IMPORT_RULE = 3;
  L.CSSRule.MEDIA_RULE = 4;
  L.CSSRule.FONT_FACE_RULE = 5;
  L.CSSRule.PAGE_RULE = 6;
  L.CSSRule.KEYFRAMES_RULE = 7;
  L.CSSRule.KEYFRAME_RULE = 8;
  L.CSSRule.MARGIN_RULE = 9;
  L.CSSRule.NAMESPACE_RULE = 10;
  L.CSSRule.COUNTER_STYLE_RULE = 11;
  L.CSSRule.SUPPORTS_RULE = 12;
  L.CSSRule.DOCUMENT_RULE = 13;
  L.CSSRule.FONT_FEATURE_VALUES_RULE = 14;
  L.CSSRule.VIEWPORT_RULE = 15;
  L.CSSRule.REGION_STYLE_RULE = 16;
  L.CSSRule.prototype = { constructor: L.CSSRule };
  _a.CSSRule = L.CSSRule;
});
var ir = N((Xa) => {
  var Se = { CSSStyleDeclaration: Yt().CSSStyleDeclaration, CSSRule: de().CSSRule };
  Se.CSSStyleRule = function () {
    (Se.CSSRule.call(this),
      (this.selectorText = ""),
      (this.style = new Se.CSSStyleDeclaration()),
      (this.style.parentRule = this));
  };
  Se.CSSStyleRule.prototype = new Se.CSSRule();
  Se.CSSStyleRule.prototype.constructor = Se.CSSStyleRule;
  Se.CSSStyleRule.prototype.type = 1;
  Object.defineProperty(Se.CSSStyleRule.prototype, "cssText", {
    get: function () {
      var t;
      return (
        this.selectorText ? (t = this.selectorText + " {" + this.style.cssText + "}") : (t = ""), t
      );
    },
    set: function (t) {
      var e = Se.CSSStyleRule.parse(t);
      ((this.style = e.style), (this.selectorText = e.selectorText));
    },
  });
  Se.CSSStyleRule.parse = function (t) {
    for (
      var e = 0,
        u = "selector",
        r,
        s = e,
        i = "",
        n = { selector: !0, value: !0 },
        o = new Se.CSSStyleRule(),
        a,
        c = "",
        d;
      (d = t.charAt(e));
      e++
    )
      switch (d) {
        case " ":
        case "	":
        case "\r":
        case `
`:
        case "\f":
          if (n[u])
            switch (t.charAt(e - 1)) {
              case " ":
              case "	":
              case "\r":
              case `
`:
              case "\f":
                break;
              default:
                i += " ";
                break;
            }
          break;
        case '"':
          if (((s = e + 1), (r = t.indexOf('"', s) + 1), !r)) throw '" is missing';
          ((i += t.slice(e, r)), (e = r - 1));
          break;
        case "'":
          if (((s = e + 1), (r = t.indexOf("'", s) + 1), !r)) throw "' is missing";
          ((i += t.slice(e, r)), (e = r - 1));
          break;
        case "/":
          if (t.charAt(e + 1) === "*") {
            if (((e += 2), (r = t.indexOf("*/", e)), r === -1)) throw new SyntaxError("Missing */");
            e = r + 1;
          } else i += d;
          break;
        case "{":
          u === "selector" && ((o.selectorText = i.trim()), (i = ""), (u = "name"));
          break;
        case ":":
          u === "name" ? ((a = i.trim()), (i = ""), (u = "value")) : (i += d);
          break;
        case "!":
          u === "value" && t.indexOf("!important", e) === e
            ? ((c = "important"), (e += 9))
            : (i += d);
          break;
        case ";":
          u === "value"
            ? (o.style.setProperty(a, i.trim(), c), (c = ""), (i = ""), (u = "name"))
            : (i += d);
          break;
        case "}":
          if (u === "value") (o.style.setProperty(a, i.trim(), c), (c = ""), (i = ""));
          else {
            if (u === "name") break;
            i += d;
          }
          u = "selector";
          break;
        default:
          i += d;
          break;
      }
    return o;
  };
  Xa.CSSStyleRule = Se.CSSStyleRule;
});
var nr = N((ja) => {
  var ve = { StyleSheet: Yn().StyleSheet, CSSStyleRule: ir().CSSStyleRule };
  ve.CSSStyleSheet = function () {
    (ve.StyleSheet.call(this), (this.cssRules = []));
  };
  ve.CSSStyleSheet.prototype = new ve.StyleSheet();
  ve.CSSStyleSheet.prototype.constructor = ve.CSSStyleSheet;
  ve.CSSStyleSheet.prototype.insertRule = function (t, e) {
    if (e < 0 || e > this.cssRules.length) throw new RangeError("INDEX_SIZE_ERR");
    var u = ve.parse(t).cssRules[0];
    return ((u.parentStyleSheet = this), this.cssRules.splice(e, 0, u), e);
  };
  ve.CSSStyleSheet.prototype.deleteRule = function (t) {
    if (t < 0 || t >= this.cssRules.length) throw new RangeError("INDEX_SIZE_ERR");
    this.cssRules.splice(t, 1);
  };
  ve.CSSStyleSheet.prototype.toString = function () {
    for (var t = "", e = this.cssRules, u = 0; u < e.length; u++)
      t +=
        e[u].cssText +
        `
`;
    return t;
  };
  ja.CSSStyleSheet = ve.CSSStyleSheet;
  ve.parse = ms().parse;
});
var Ss = N((za) => {
  var bs = {};
  bs.MediaList = function () {
    this.length = 0;
  };
  bs.MediaList.prototype = {
    constructor: bs.MediaList,
    get mediaText() {
      return Array.prototype.join.call(this, ", ");
    },
    set mediaText(t) {
      for (var e = t.split(","), u = (this.length = e.length), r = 0; r < u; r++)
        this[r] = e[r].trim();
    },
    appendMedium: function (t) {
      Array.prototype.indexOf.call(this, t) === -1 && ((this[this.length] = t), this.length++);
    },
    deleteMedium: function (t) {
      var e = Array.prototype.indexOf.call(this, t);
      e !== -1 && Array.prototype.splice.call(this, e, 1);
    },
  };
  za.MediaList = bs.MediaList;
});
var Jn = N(($a) => {
  var He = { CSSRule: de().CSSRule, CSSStyleSheet: nr().CSSStyleSheet, MediaList: Ss().MediaList };
  He.CSSImportRule = function () {
    (He.CSSRule.call(this),
      (this.href = ""),
      (this.media = new He.MediaList()),
      (this.styleSheet = new He.CSSStyleSheet()));
  };
  He.CSSImportRule.prototype = new He.CSSRule();
  He.CSSImportRule.prototype.constructor = He.CSSImportRule;
  He.CSSImportRule.prototype.type = 3;
  Object.defineProperty(He.CSSImportRule.prototype, "cssText", {
    get: function () {
      var t = this.media.mediaText;
      return "@import url(" + this.href + ")" + (t ? " " + t : "") + ";";
    },
    set: function (t) {
      for (var e = 0, u = "", r = "", s, i; (i = t.charAt(e)); e++)
        switch (i) {
          case " ":
          case "	":
          case "\r":
          case `
`:
          case "\f":
            u === "after-import" ? (u = "url") : (r += i);
            break;
          case "@":
            !u && t.indexOf("@import", e) === e && ((u = "after-import"), (e += 6), (r = ""));
            break;
          case "u":
            if (u === "url" && t.indexOf("url(", e) === e) {
              if (((s = t.indexOf(")", e + 1)), s === -1)) throw e + ': ")" not found';
              e += 4;
              var n = t.slice(e, s);
              (n[0] === n[n.length - 1] && (n[0] === '"' || n[0] === "'") && (n = n.slice(1, -1)),
                (this.href = n),
                (e = s),
                (u = "media"));
            }
            break;
          case '"':
            if (u === "url") {
              if (((s = t.indexOf('"', e + 1)), !s)) throw e + `: '"' not found`;
              ((this.href = t.slice(e + 1, s)), (e = s), (u = "media"));
            }
            break;
          case "'":
            if (u === "url") {
              if (((s = t.indexOf("'", e + 1)), !s)) throw e + `: "'" not found`;
              ((this.href = t.slice(e + 1, s)), (e = s), (u = "media"));
            }
            break;
          case ";":
            u === "media" && r && (this.media.mediaText = r.trim());
            break;
          default:
            u === "media" && (r += i);
            break;
        }
    },
  });
  $a.CSSImportRule = He.CSSImportRule;
});
var Jt = N((e0) => {
  var Pe = { CSSRule: de().CSSRule };
  Pe.CSSGroupingRule = function () {
    (Pe.CSSRule.call(this), (this.cssRules = []));
  };
  Pe.CSSGroupingRule.prototype = new Pe.CSSRule();
  Pe.CSSGroupingRule.prototype.constructor = Pe.CSSGroupingRule;
  Pe.CSSGroupingRule.prototype.insertRule = function (e, u) {
    if (u < 0 || u > this.cssRules.length) throw new RangeError("INDEX_SIZE_ERR");
    var r = Pe.parse(e).cssRules[0];
    return ((r.parentRule = this), this.cssRules.splice(u, 0, r), u);
  };
  Pe.CSSGroupingRule.prototype.deleteRule = function (e) {
    if (e < 0 || e >= this.cssRules.length) throw new RangeError("INDEX_SIZE_ERR");
    this.cssRules.splice(e, 1)[0].parentRule = null;
  };
  e0.CSSGroupingRule = Pe.CSSGroupingRule;
});
var Su = N((t0) => {
  var dt = { CSSRule: de().CSSRule, CSSGroupingRule: Jt().CSSGroupingRule };
  dt.CSSConditionRule = function () {
    (dt.CSSGroupingRule.call(this), (this.cssRules = []));
  };
  dt.CSSConditionRule.prototype = new dt.CSSGroupingRule();
  dt.CSSConditionRule.prototype.constructor = dt.CSSConditionRule;
  dt.CSSConditionRule.prototype.conditionText = "";
  dt.CSSConditionRule.prototype.cssText = "";
  t0.CSSConditionRule = dt.CSSConditionRule;
});
var xs = N((u0) => {
  var _e = {
    CSSRule: de().CSSRule,
    CSSGroupingRule: Jt().CSSGroupingRule,
    CSSConditionRule: Su().CSSConditionRule,
    MediaList: Ss().MediaList,
  };
  _e.CSSMediaRule = function () {
    (_e.CSSConditionRule.call(this), (this.media = new _e.MediaList()));
  };
  _e.CSSMediaRule.prototype = new _e.CSSConditionRule();
  _e.CSSMediaRule.prototype.constructor = _e.CSSMediaRule;
  _e.CSSMediaRule.prototype.type = 4;
  Object.defineProperties(_e.CSSMediaRule.prototype, {
    conditionText: {
      get: function () {
        return this.media.mediaText;
      },
      set: function (t) {
        this.media.mediaText = t;
      },
      configurable: !0,
      enumerable: !0,
    },
    cssText: {
      get: function () {
        for (var t = [], e = 0, u = this.cssRules.length; e < u; e++)
          t.push(this.cssRules[e].cssText);
        return "@media " + this.media.mediaText + " {" + t.join("") + "}";
      },
      configurable: !0,
      enumerable: !0,
    },
  });
  u0.CSSMediaRule = _e.CSSMediaRule;
});
var Cs = N((r0) => {
  var ht = {
    CSSRule: de().CSSRule,
    CSSGroupingRule: Jt().CSSGroupingRule,
    CSSConditionRule: Su().CSSConditionRule,
  };
  ht.CSSSupportsRule = function () {
    ht.CSSConditionRule.call(this);
  };
  ht.CSSSupportsRule.prototype = new ht.CSSConditionRule();
  ht.CSSSupportsRule.prototype.constructor = ht.CSSSupportsRule;
  ht.CSSSupportsRule.prototype.type = 12;
  Object.defineProperty(ht.CSSSupportsRule.prototype, "cssText", {
    get: function () {
      for (var t = [], e = 0, u = this.cssRules.length; e < u; e++)
        t.push(this.cssRules[e].cssText);
      return "@supports " + this.conditionText + " {" + t.join("") + "}";
    },
  });
  r0.CSSSupportsRule = ht.CSSSupportsRule;
});
var Vn = N((s0) => {
  var Xe = { CSSStyleDeclaration: Yt().CSSStyleDeclaration, CSSRule: de().CSSRule };
  Xe.CSSFontFaceRule = function () {
    (Xe.CSSRule.call(this),
      (this.style = new Xe.CSSStyleDeclaration()),
      (this.style.parentRule = this));
  };
  Xe.CSSFontFaceRule.prototype = new Xe.CSSRule();
  Xe.CSSFontFaceRule.prototype.constructor = Xe.CSSFontFaceRule;
  Xe.CSSFontFaceRule.prototype.type = 5;
  Object.defineProperty(Xe.CSSFontFaceRule.prototype, "cssText", {
    get: function () {
      return "@font-face {" + this.style.cssText + "}";
    },
  });
  s0.CSSFontFaceRule = Xe.CSSFontFaceRule;
});
var qn = N((i0) => {
  var ft = { CSSRule: de().CSSRule };
  ft.CSSHostRule = function () {
    (ft.CSSRule.call(this), (this.cssRules = []));
  };
  ft.CSSHostRule.prototype = new ft.CSSRule();
  ft.CSSHostRule.prototype.constructor = ft.CSSHostRule;
  ft.CSSHostRule.prototype.type = 1001;
  Object.defineProperty(ft.CSSHostRule.prototype, "cssText", {
    get: function () {
      for (var t = [], e = 0, u = this.cssRules.length; e < u; e++)
        t.push(this.cssRules[e].cssText);
      return "@host {" + t.join("") + "}";
    },
  });
  i0.CSSHostRule = ft.CSSHostRule;
});
var Es = N((n0) => {
  var je = { CSSRule: de().CSSRule, CSSStyleDeclaration: Yt().CSSStyleDeclaration };
  je.CSSKeyframeRule = function () {
    (je.CSSRule.call(this),
      (this.keyText = ""),
      (this.style = new je.CSSStyleDeclaration()),
      (this.style.parentRule = this));
  };
  je.CSSKeyframeRule.prototype = new je.CSSRule();
  je.CSSKeyframeRule.prototype.constructor = je.CSSKeyframeRule;
  je.CSSKeyframeRule.prototype.type = 8;
  Object.defineProperty(je.CSSKeyframeRule.prototype, "cssText", {
    get: function () {
      return this.keyText + " {" + this.style.cssText + "} ";
    },
  });
  n0.CSSKeyframeRule = je.CSSKeyframeRule;
});
var ys = N((o0) => {
  var pt = { CSSRule: de().CSSRule };
  pt.CSSKeyframesRule = function () {
    (pt.CSSRule.call(this), (this.name = ""), (this.cssRules = []));
  };
  pt.CSSKeyframesRule.prototype = new pt.CSSRule();
  pt.CSSKeyframesRule.prototype.constructor = pt.CSSKeyframesRule;
  pt.CSSKeyframesRule.prototype.type = 7;
  Object.defineProperty(pt.CSSKeyframesRule.prototype, "cssText", {
    get: function () {
      for (var t = [], e = 0, u = this.cssRules.length; e < u; e++)
        t.push("  " + this.cssRules[e].cssText);
      return (
        "@" +
        (this._vendorPrefix || "") +
        "keyframes " +
        this.name +
        ` { 
` +
        t.join(`
`) +
        `
}`
      );
    },
  });
  o0.CSSKeyframesRule = pt.CSSKeyframesRule;
});
var Zn = N((a0) => {
  var ws = {};
  ws.CSSValue = function () {};
  ws.CSSValue.prototype = {
    constructor: ws.CSSValue,
    set cssText(t) {
      var e = this._getConstructorName();
      throw new Error(
        'DOMException: property "cssText" of "' +
          e +
          '" is readonly and can not be replaced with "' +
          t +
          '"!',
      );
    },
    get cssText() {
      var t = this._getConstructorName();
      throw new Error('getter "cssText" of "' + t + '" is not implemented!');
    },
    _getConstructorName: function () {
      var t = this.constructor.toString(),
        e = t.match(/function\s([^\(]+)/),
        u = e[1];
      return u;
    },
  };
  a0.CSSValue = ws.CSSValue;
});
var Pn = N((c0) => {
  var Ke = { CSSValue: Zn().CSSValue };
  Ke.CSSValueExpression = function (e, u) {
    ((this._token = e), (this._idx = u));
  };
  Ke.CSSValueExpression.prototype = new Ke.CSSValue();
  Ke.CSSValueExpression.prototype.constructor = Ke.CSSValueExpression;
  Ke.CSSValueExpression.prototype.parse = function () {
    for (var t = this._token, e = this._idx, u = "", r = "", s = "", i, n = []; ; ++e) {
      if (((u = t.charAt(e)), u === "")) {
        s = "css expression error: unfinished expression!";
        break;
      }
      switch (u) {
        case "(":
          (n.push(u), (r += u));
          break;
        case ")":
          (n.pop(u), (r += u));
          break;
        case "/":
          (i = this._parseJSComment(t, e))
            ? i.error
              ? (s = "css expression error: unfinished comment in expression!")
              : (e = i.idx)
            : (i = this._parseJSRexExp(t, e))
              ? ((e = i.idx), (r += i.text))
              : (r += u);
          break;
        case "'":
        case '"':
          ((i = this._parseJSString(t, e, u)), i ? ((e = i.idx), (r += i.text)) : (r += u));
          break;
        default:
          r += u;
          break;
      }
      if (s || n.length === 0) break;
    }
    var o;
    return (s ? (o = { error: s }) : (o = { idx: e, expression: r }), o);
  };
  Ke.CSSValueExpression.prototype._parseJSComment = function (t, e) {
    var u = t.charAt(e + 1),
      r;
    if (u === "/" || u === "*") {
      var s = e,
        i,
        n;
      if (
        (u === "/"
          ? (n = `
`)
          : u === "*" && (n = "*/"),
        (i = t.indexOf(n, s + 1 + 1)),
        i !== -1)
      )
        return ((i = i + n.length - 1), (r = t.substring(e, i + 1)), { idx: i, text: r });
      var o = "css expression error: unfinished comment in expression!";
      return { error: o };
    } else return !1;
  };
  Ke.CSSValueExpression.prototype._parseJSString = function (t, e, u) {
    var r = this._findMatchedIdx(t, e, u),
      s;
    return r === -1 ? !1 : ((s = t.substring(e, r + u.length)), { idx: r, text: s });
  };
  Ke.CSSValueExpression.prototype._parseJSRexExp = function (t, e) {
    var u = t.substring(0, e).replace(/\s+$/, ""),
      r = [
        /^$/,
        /\($/,
        /\[$/,
        /\!$/,
        /\+$/,
        /\-$/,
        /\*$/,
        /\/\s+/,
        /\%$/,
        /\=$/,
        /\>$/,
        /<$/,
        /\&$/,
        /\|$/,
        /\^$/,
        /\~$/,
        /\?$/,
        /\,$/,
        /delete$/,
        /in$/,
        /instanceof$/,
        /new$/,
        /typeof$/,
        /void$/,
      ],
      s = r.some(function (n) {
        return n.test(u);
      });
    if (s) {
      var i = "/";
      return this._parseJSString(t, e, i);
    } else return !1;
  };
  Ke.CSSValueExpression.prototype._findMatchedIdx = function (t, e, u) {
    for (var r = e, s, i = -1; ; )
      if (((s = t.indexOf(u, r + 1)), s === -1)) {
        s = i;
        break;
      } else {
        var n = t.substring(e + 1, s),
          o = n.match(/\\+$/);
        if (!o || o[0] % 2 === 0) break;
        r = s;
      }
    var a = t.indexOf(
      `
`,
      e + 1,
    );
    return (a < s && (s = i), s);
  };
  c0.CSSValueExpression = Ke.CSSValueExpression;
});
var _n = N((A0) => {
  var Is = {};
  Is.MatcherList = function () {
    this.length = 0;
  };
  Is.MatcherList.prototype = {
    constructor: Is.MatcherList,
    get matcherText() {
      return Array.prototype.join.call(this, ", ");
    },
    set matcherText(t) {
      for (var e = t.split(","), u = (this.length = e.length), r = 0; r < u; r++)
        this[r] = e[r].trim();
    },
    appendMatcher: function (t) {
      Array.prototype.indexOf.call(this, t) === -1 && ((this[this.length] = t), this.length++);
    },
    deleteMatcher: function (t) {
      var e = Array.prototype.indexOf.call(this, t);
      e !== -1 && Array.prototype.splice.call(this, e, 1);
    },
  };
  A0.MatcherList = Is.MatcherList;
});
var Xn = N((l0) => {
  var ze = { CSSRule: de().CSSRule, MatcherList: _n().MatcherList };
  ze.CSSDocumentRule = function () {
    (ze.CSSRule.call(this), (this.matcher = new ze.MatcherList()), (this.cssRules = []));
  };
  ze.CSSDocumentRule.prototype = new ze.CSSRule();
  ze.CSSDocumentRule.prototype.constructor = ze.CSSDocumentRule;
  ze.CSSDocumentRule.prototype.type = 10;
  Object.defineProperty(ze.CSSDocumentRule.prototype, "cssText", {
    get: function () {
      for (var t = [], e = 0, u = this.cssRules.length; e < u; e++)
        t.push(this.cssRules[e].cssText);
      return "@-moz-document " + this.matcher.matcherText + " {" + t.join("") + "}";
    },
  });
  l0.CSSDocumentRule = ze.CSSDocumentRule;
});
var ms = N((d0) => {
  var v = {};
  v.parse = function (e) {
    for (
      var u = 0,
        r = "before-selector",
        s,
        i = "",
        n = 0,
        o = {
          selector: !0,
          value: !0,
          "value-parenthesis": !0,
          atRule: !0,
          "importRule-begin": !0,
          importRule: !0,
          atBlock: !0,
          conditionBlock: !0,
          "documentRule-begin": !0,
        },
        a = new v.CSSStyleSheet(),
        c = a,
        d,
        m = [],
        x = !1,
        B,
        W,
        Ue = "",
        P,
        $e,
        et,
        gt,
        he,
        tt,
        ut,
        _t,
        mt = /@(-(?:\w+-)+)?keyframes/g,
        _ = function (ue) {
          var re = e.substring(0, u).split(`
`),
            Eu = re.length,
            ro = re.pop().length + 1,
            Er = new Error(ue + " (line " + Eu + ", char " + ro + ")");
          throw ((Er.line = Eu), (Er.char = ro), (Er.styleSheet = a), Er);
        },
        X;
      (X = e.charAt(u));
      u++
    )
      switch (X) {
        case " ":
        case "	":
        case "\r":
        case `
`:
        case "\f":
          o[r] && (i += X);
          break;
        case '"':
          s = u + 1;
          do ((s = e.indexOf('"', s) + 1), s || _('Unmatched "'));
          while (e[s - 2] === "\\");
          switch (((i += e.slice(u, s)), (u = s - 1), r)) {
            case "before-value":
              r = "value";
              break;
            case "importRule-begin":
              r = "importRule";
              break;
          }
          break;
        case "'":
          s = u + 1;
          do ((s = e.indexOf("'", s) + 1), s || _("Unmatched '"));
          while (e[s - 2] === "\\");
          switch (((i += e.slice(u, s)), (u = s - 1), r)) {
            case "before-value":
              r = "value";
              break;
            case "importRule-begin":
              r = "importRule";
              break;
          }
          break;
        case "/":
          (e.charAt(u + 1) === "*"
            ? ((u += 2), (s = e.indexOf("*/", u)), s === -1 ? _("Missing */") : (u = s + 1))
            : (i += X),
            r === "importRule-begin" && ((i += " "), (r = "importRule")));
          break;
        case "@":
          if (e.indexOf("@-moz-document", u) === u) {
            ((r = "documentRule-begin"),
              (ut = new v.CSSDocumentRule()),
              (ut.__starts = u),
              (u += 13),
              (i = ""));
            break;
          } else if (e.indexOf("@media", u) === u) {
            ((r = "atBlock"), ($e = new v.CSSMediaRule()), ($e.__starts = u), (u += 5), (i = ""));
            break;
          } else if (e.indexOf("@supports", u) === u) {
            ((r = "conditionBlock"),
              (et = new v.CSSSupportsRule()),
              (et.__starts = u),
              (u += 8),
              (i = ""));
            break;
          } else if (e.indexOf("@host", u) === u) {
            ((r = "hostRule-begin"),
              (u += 4),
              (_t = new v.CSSHostRule()),
              (_t.__starts = u),
              (i = ""));
            break;
          } else if (e.indexOf("@import", u) === u) {
            ((r = "importRule-begin"), (u += 6), (i += "@import"));
            break;
          } else if (e.indexOf("@font-face", u) === u) {
            ((r = "fontFaceRule-begin"),
              (u += 9),
              (he = new v.CSSFontFaceRule()),
              (he.__starts = u),
              (i = ""));
            break;
          } else {
            mt.lastIndex = u;
            var Bt = mt.exec(e);
            if (Bt && Bt.index === u) {
              ((r = "keyframesRule-begin"),
                (tt = new v.CSSKeyframesRule()),
                (tt.__starts = u),
                (tt._vendorPrefix = Bt[1]),
                (u += Bt[0].length - 1),
                (i = ""));
              break;
            } else r === "selector" && (r = "atRule");
          }
          i += X;
          break;
        case "{":
          r === "selector" || r === "atRule"
            ? ((P.selectorText = i.trim()), (P.style.__starts = u), (i = ""), (r = "before-name"))
            : r === "atBlock"
              ? (($e.media.mediaText = i.trim()),
                d && m.push(d),
                (c = d = $e),
                ($e.parentStyleSheet = a),
                (i = ""),
                (r = "before-selector"))
              : r === "conditionBlock"
                ? ((et.conditionText = i.trim()),
                  d && m.push(d),
                  (c = d = et),
                  (et.parentStyleSheet = a),
                  (i = ""),
                  (r = "before-selector"))
                : r === "hostRule-begin"
                  ? (d && m.push(d),
                    (c = d = _t),
                    (_t.parentStyleSheet = a),
                    (i = ""),
                    (r = "before-selector"))
                  : r === "fontFaceRule-begin"
                    ? (d && (he.parentRule = d),
                      (he.parentStyleSheet = a),
                      (P = he),
                      (i = ""),
                      (r = "before-name"))
                    : r === "keyframesRule-begin"
                      ? ((tt.name = i.trim()),
                        d && (m.push(d), (tt.parentRule = d)),
                        (tt.parentStyleSheet = a),
                        (c = d = tt),
                        (i = ""),
                        (r = "keyframeRule-begin"))
                      : r === "keyframeRule-begin"
                        ? ((P = new v.CSSKeyframeRule()),
                          (P.keyText = i.trim()),
                          (P.__starts = u),
                          (i = ""),
                          (r = "before-name"))
                        : r === "documentRule-begin" &&
                          ((ut.matcher.matcherText = i.trim()),
                          d && (m.push(d), (ut.parentRule = d)),
                          (c = d = ut),
                          (ut.parentStyleSheet = a),
                          (i = ""),
                          (r = "before-selector"));
          break;
        case ":":
          r === "name" ? ((W = i.trim()), (i = ""), (r = "before-value")) : (i += X);
          break;
        case "(":
          if (r === "value")
            if (i.trim() === "expression") {
              var fe = new v.CSSValueExpression(e, u).parse();
              fe.error ? _(fe.error) : ((i += fe.expression), (u = fe.idx));
            } else ((r = "value-parenthesis"), (n = 1), (i += X));
          else (r === "value-parenthesis" && n++, (i += X));
          break;
        case ")":
          (r === "value-parenthesis" && (n--, n === 0 && (r = "value")), (i += X));
          break;
        case "!":
          r === "value" && e.indexOf("!important", u) === u
            ? ((Ue = "important"), (u += 9))
            : (i += X);
          break;
        case ";":
          switch (r) {
            case "value":
              (P.style.setProperty(W, i.trim(), Ue), (Ue = ""), (i = ""), (r = "before-name"));
              break;
            case "atRule":
              ((i = ""), (r = "before-selector"));
              break;
            case "importRule":
              ((gt = new v.CSSImportRule()),
                (gt.parentStyleSheet = gt.styleSheet.parentStyleSheet = a),
                (gt.cssText = i + X),
                a.cssRules.push(gt),
                (i = ""),
                (r = "before-selector"));
              break;
            default:
              i += X;
              break;
          }
          break;
        case "}":
          switch (r) {
            case "value":
              (P.style.setProperty(W, i.trim(), Ue), (Ue = ""));
            case "before-name":
            case "name":
              ((P.__ends = u + 1),
                d && (P.parentRule = d),
                (P.parentStyleSheet = a),
                c.cssRules.push(P),
                (i = ""),
                c.constructor === v.CSSKeyframesRule
                  ? (r = "keyframeRule-begin")
                  : (r = "before-selector"));
              break;
            case "keyframeRule-begin":
            case "before-selector":
            case "selector":
              for (d || _("Unexpected }"), x = m.length > 0; m.length > 0; ) {
                if (
                  ((d = m.pop()),
                  d.constructor.name === "CSSMediaRule" || d.constructor.name === "CSSSupportsRule")
                ) {
                  ((B = c), (c = d), c.cssRules.push(B));
                  break;
                }
                m.length === 0 && (x = !1);
              }
              (x || ((c.__ends = u + 1), a.cssRules.push(c), (c = a), (d = null)),
                (i = ""),
                (r = "before-selector"));
              break;
          }
          break;
        default:
          switch (r) {
            case "before-selector":
              ((r = "selector"), (P = new v.CSSStyleRule()), (P.__starts = u));
              break;
            case "before-name":
              r = "name";
              break;
            case "before-value":
              r = "value";
              break;
            case "importRule-begin":
              r = "importRule";
              break;
          }
          i += X;
          break;
      }
    return a;
  };
  d0.parse = v.parse;
  v.CSSStyleSheet = nr().CSSStyleSheet;
  v.CSSStyleRule = ir().CSSStyleRule;
  v.CSSImportRule = Jn().CSSImportRule;
  v.CSSGroupingRule = Jt().CSSGroupingRule;
  v.CSSMediaRule = xs().CSSMediaRule;
  v.CSSConditionRule = Su().CSSConditionRule;
  v.CSSSupportsRule = Cs().CSSSupportsRule;
  v.CSSFontFaceRule = Vn().CSSFontFaceRule;
  v.CSSHostRule = qn().CSSHostRule;
  v.CSSStyleDeclaration = Yt().CSSStyleDeclaration;
  v.CSSKeyframeRule = Es().CSSKeyframeRule;
  v.CSSKeyframesRule = ys().CSSKeyframesRule;
  v.CSSValueExpression = Pn().CSSValueExpression;
  v.CSSDocumentRule = Xn().CSSDocumentRule;
});
var Yt = N((h0) => {
  var xu = {};
  xu.CSSStyleDeclaration = function () {
    ((this.length = 0), (this.parentRule = null), (this._importants = {}));
  };
  xu.CSSStyleDeclaration.prototype = {
    constructor: xu.CSSStyleDeclaration,
    getPropertyValue: function (t) {
      return this[t] || "";
    },
    setProperty: function (t, e, u) {
      if (this[t]) {
        var r = Array.prototype.indexOf.call(this, t);
        r < 0 && ((this[this.length] = t), this.length++);
      } else ((this[this.length] = t), this.length++);
      ((this[t] = e + ""), (this._importants[t] = u));
    },
    removeProperty: function (t) {
      if (!(t in this)) return "";
      var e = Array.prototype.indexOf.call(this, t);
      if (e < 0) return "";
      var u = this[t];
      return ((this[t] = ""), Array.prototype.splice.call(this, e, 1), u);
    },
    getPropertyCSSValue: function () {},
    getPropertyPriority: function (t) {
      return this._importants[t] || "";
    },
    getPropertyShorthand: function () {},
    isPropertyImplicit: function () {},
    get cssText() {
      for (var t = [], e = 0, u = this.length; e < u; ++e) {
        var r = this[e],
          s = this.getPropertyValue(r),
          i = this.getPropertyPriority(r);
        (i && (i = " !" + i), (t[e] = r + ": " + s + i + ";"));
      }
      return t.join(" ");
    },
    set cssText(t) {
      var e, u;
      for (e = this.length; e--; ) ((u = this[e]), (this[u] = ""));
      (Array.prototype.splice.call(this, 0, this.length), (this._importants = {}));
      var r = xu.parse("#bogus{" + t + "}").cssRules[0].style,
        s = r.length;
      for (e = 0; e < s; ++e)
        ((u = r[e]), this.setProperty(r[e], r.getPropertyValue(u), r.getPropertyPriority(u)));
    },
  };
  h0.CSSStyleDeclaration = xu.CSSStyleDeclaration;
  xu.parse = ms().parse;
});
var p0 = N((f0) => {
  var Ns = {
    CSSStyleSheet: nr().CSSStyleSheet,
    CSSRule: de().CSSRule,
    CSSStyleRule: ir().CSSStyleRule,
    CSSGroupingRule: Jt().CSSGroupingRule,
    CSSConditionRule: Su().CSSConditionRule,
    CSSMediaRule: xs().CSSMediaRule,
    CSSSupportsRule: Cs().CSSSupportsRule,
    CSSStyleDeclaration: Yt().CSSStyleDeclaration,
    CSSKeyframeRule: Es().CSSKeyframeRule,
    CSSKeyframesRule: ys().CSSKeyframesRule,
  };
  Ns.clone = function t(e) {
    var u = new Ns.CSSStyleSheet(),
      r = e.cssRules;
    if (!r) return u;
    for (var s = 0, i = r.length; s < i; s++) {
      var n = r[s],
        o = (u.cssRules[s] = new n.constructor()),
        a = n.style;
      if (a) {
        for (var c = (o.style = new Ns.CSSStyleDeclaration()), d = 0, m = a.length; d < m; d++) {
          var x = (c[d] = a[d]);
          ((c[x] = a[x]), (c._importants[x] = a.getPropertyPriority(x)));
        }
        c.length = a.length;
      }
      (n.hasOwnProperty("keyText") && (o.keyText = n.keyText),
        n.hasOwnProperty("selectorText") && (o.selectorText = n.selectorText),
        n.hasOwnProperty("mediaText") && (o.mediaText = n.mediaText),
        n.hasOwnProperty("conditionText") && (o.conditionText = n.conditionText),
        n.hasOwnProperty("cssRules") && (o.cssRules = t(n).cssRules));
    }
    return u;
  };
  f0.clone = Ns.clone;
});
var g0 = N((O) => {
  "use strict";
  O.CSSStyleDeclaration = Yt().CSSStyleDeclaration;
  O.CSSRule = de().CSSRule;
  O.CSSGroupingRule = Jt().CSSGroupingRule;
  O.CSSConditionRule = Su().CSSConditionRule;
  O.CSSStyleRule = ir().CSSStyleRule;
  O.MediaList = Ss().MediaList;
  O.CSSMediaRule = xs().CSSMediaRule;
  O.CSSSupportsRule = Cs().CSSSupportsRule;
  O.CSSImportRule = Jn().CSSImportRule;
  O.CSSFontFaceRule = Vn().CSSFontFaceRule;
  O.CSSHostRule = qn().CSSHostRule;
  O.StyleSheet = Yn().StyleSheet;
  O.CSSStyleSheet = nr().CSSStyleSheet;
  O.CSSKeyframesRule = ys().CSSKeyframesRule;
  O.CSSKeyframeRule = Es().CSSKeyframeRule;
  O.MatcherList = _n().MatcherList;
  O.CSSDocumentRule = Xn().CSSDocumentRule;
  O.CSSValue = Zn().CSSValue;
  O.CSSValueExpression = Pn().CSSValueExpression;
  O.parse = ms().parse;
  O.clone = p0().clone;
});
var E0 = N((vb, C0) => {
  var jn = class {
    constructor(e, u) {
      ((this.width = e), (this.height = u));
    }
    getContext() {
      return null;
    }
    toDataURL() {
      return "";
    }
  };
  C0.exports = { createCanvas: (t, e) => new jn(t, e) };
});
var y0 = N((Bb, zn) => {
  try {
    zn.exports = hc("canvas");
  } catch {
    zn.exports = E0();
  }
});
var Ni,
  pc = new Map([
    [0, 65533],
    [128, 8364],
    [130, 8218],
    [131, 402],
    [132, 8222],
    [133, 8230],
    [134, 8224],
    [135, 8225],
    [136, 710],
    [137, 8240],
    [138, 352],
    [139, 8249],
    [140, 338],
    [142, 381],
    [145, 8216],
    [146, 8217],
    [147, 8220],
    [148, 8221],
    [149, 8226],
    [150, 8211],
    [151, 8212],
    [152, 732],
    [153, 8482],
    [154, 353],
    [155, 8250],
    [156, 339],
    [158, 382],
    [159, 376],
  ]),
  Xt =
    (Ni = String.fromCodePoint) !== null && Ni !== void 0
      ? Ni
      : (t) => {
          let e = "";
          return (
            t > 65535 &&
              ((t -= 65536),
              (e += String.fromCharCode(((t >>> 10) & 1023) | 55296)),
              (t = 56320 | (t & 1023))),
            (e += String.fromCharCode(t)),
            e
          );
        };
function Ti(t) {
  var e;
  return (t >= 55296 && t <= 57343) || t > 1114111
    ? 65533
    : (e = pc.get(t)) !== null && e !== void 0
      ? e
      : t;
}
function yr(t) {
  let e =
      typeof atob == "function"
        ? atob(t)
        : typeof Buffer.from == "function"
          ? Buffer.from(t, "base64").toString("binary")
          : new Buffer(t, "base64").toString("binary"),
    u = e.length & -2,
    r = new Uint16Array(u / 2);
  for (let s = 0, i = 0; s < u; s += 2) {
    let n = e.charCodeAt(s),
      o = e.charCodeAt(s + 1);
    r[i++] = n | (o << 8);
  }
  return r;
}
var yu = yr(
  "QR08ALkAAgH6AYsDNQR2BO0EPgXZBQEGLAbdBxMISQrvCmQLfQurDKQNLw4fD4YPpA+6D/IPAAAAAAAAAAAAAAAAKhBMEY8TmxUWF2EYLBkxGuAa3RsJHDscWR8YIC8jSCSIJcMl6ie3Ku8rEC0CLjoupS7kLgAIRU1hYmNmZ2xtbm9wcnN0dVQAWgBeAGUAaQBzAHcAfgCBAIQAhwCSAJoAoACsALMAbABpAGcAO4DGAMZAUAA7gCYAJkBjAHUAdABlADuAwQDBQHIiZXZlAAJhAAFpeW0AcgByAGMAO4DCAMJAEGRyAADgNdgE3XIAYQB2AGUAO4DAAMBA8CFoYZFj4SFjcgBhZAAAoFMqAAFncIsAjgBvAG4ABGFmAADgNdg43fAlbHlGdW5jdGlvbgCgYSBpAG4AZwA7gMUAxUAAAWNzpACoAHIAAOA12Jzc6SFnbgCgVCJpAGwAZABlADuAwwDDQG0AbAA7gMQAxEAABGFjZWZvcnN1xQDYANoA7QDxAPYA+QD8AAABY3LJAM8AayNzbGFzaAAAoBYidgHTANUAAKDnKmUAZAAAoAYjeQARZIABY3J0AOAA5QDrAGEidXNlAACgNSLuI291bGxpcwCgLCFhAJJjcgAA4DXYBd1wAGYAAOA12Dnd5SF2ZdhiYwDyAOoAbSJwZXEAAKBOIgAHSE9hY2RlZmhpbG9yc3UXARoBHwE6AVIBVQFiAWQBZgGCAakB6QHtAfIBYwB5ACdkUABZADuAqQCpQIABY3B5ACUBKAE1AfUhdGUGYWmg0iJ0KGFsRGlmZmVyZW50aWFsRAAAoEUhbCJleXMAAKAtIQACYWVpb0EBRAFKAU0B8iFvbgxhZABpAGwAO4DHAMdAcgBjAAhhbiJpbnQAAKAwIm8AdAAKYQABZG5ZAV0BaSJsbGEAuGB0I2VyRG90ALdg8gA5AWkAp2NyImNsZQAAAkRNUFRwAXQBeQF9AW8AdAAAoJkiaSJudXMAAKCWIuwhdXMAoJUiaSJtZXMAAKCXIm8AAAFjc4cBlAFrKndpc2VDb250b3VySW50ZWdyYWwAAKAyImUjQ3VybHkAAAFEUZwBpAFvJXVibGVRdW90ZQAAoB0gdSJvdGUAAKAZIAACbG5wdbABtgHNAdgBbwBuAGWgNyIAoHQqgAFnaXQAvAHBAcUB8iJ1ZW50AKBhIm4AdAAAoC8i7yV1ckludGVncmFsAKAuIgABZnLRAdMBAKACIe8iZHVjdACgECJuLnRlckNsb2Nrd2lzZUNvbnRvdXJJbnRlZ3JhbAAAoDMi7yFzcwCgLypjAHIAAOA12J7ccABDoNMiYQBwAACgTSKABURKU1phY2VmaW9zAAsCEgIVAhgCGwIsAjQCOQI9AnMCfwNvoEUh9CJyYWhkAKARKWMAeQACZGMAeQAFZGMAeQAPZIABZ3JzACECJQIoAuchZXIAoCEgcgAAoKEhaAB2AACg5CoAAWF5MAIzAvIhb24OYRRkbAB0oAciYQCUY3IAAOA12AfdAAFhZkECawIAAWNtRQJnAvIjaXRpY2FsAAJBREdUUAJUAl8CYwJjInV0ZQC0YG8AdAFZAloC2WJiJGxlQWN1dGUA3WJyImF2ZQBgYGkibGRlANxi7yFuZACgxCJmJWVyZW50aWFsRAAAoEYhcAR9AgAAAAAAAIECjgIAABoDZgAA4DXYO91EoagAhQKJAm8AdAAAoNwgcSJ1YWwAAKBQIuIhbGUAA0NETFJVVpkCqAK1Au8C/wIRA28AbgB0AG8AdQByAEkAbgB0AGUAZwByAGEA7ADEAW8AdAKvAgAAAACwAqhgbiNBcnJvdwAAoNMhAAFlb7kC0AJmAHQAgAFBUlQAwQLGAs0CciJyb3cAAKDQIekkZ2h0QXJyb3cAoNQhZQDlACsCbgBnAAABTFLWAugC5SFmdAABQVLcAuECciJyb3cAAKD4J+kkZ2h0QXJyb3cAoPon6SRnaHRBcnJvdwCg+SdpImdodAAAAUFU9gL7AnIicm93AACg0iFlAGUAAKCoInAAQQIGAwAAAAALA3Iicm93AACg0SFvJHduQXJyb3cAAKDVIWUlcnRpY2FsQmFyAACgJSJuAAADQUJMUlRhJAM2AzoDWgNxA3oDciJyb3cAAKGTIUJVLAMwA2EAcgAAoBMpcCNBcnJvdwAAoPUhciJldmUAEWPlIWZ00gJDAwAASwMAAFIDaSVnaHRWZWN0b3IAAKBQKWUkZVZlY3RvcgAAoF4p5SJjdG9yQqC9IWEAcgAAoFYpaSJnaHQA1AFiAwAAaQNlJGVWZWN0b3IAAKBfKeUiY3RvckKgwSFhAHIAAKBXKWUAZQBBoKQiciJyb3cAAKCnIXIAcgBvAPcAtAIAAWN0gwOHA3IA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YwAAoN8i4SFycnCgtiEAoD0pgKIqImJjZG9zACsVMBU6FT4VQRVyImNhcAAAoEgqAAFhdTQVNxVwAACgRipwAACgSipvAHQAAKCNInIAAKBFKgDgKiIA/gACYWxydksVURVuFXMVcgByAG2gtyEAoDwpeQCAAWV2dwBYFWUVaRVxAHACXxUAAAAAYxVyAGUA4wAXFXUA4wAZFWUAZQAAoM4iZSJkZ2UAAKDPImUAbgA7gKQApEBlI2Fycm93AAABbHJ7FX8V5SFmdACgtiFpImdodAAAoLchZQDkAG0VAAFjaYsVkRVvAG4AaQBuAPQAkwFuAHQAAKAxImwiY3R5AACgLSOACUFIYWJjZGVmaGlqbG9yc3R1d3oAuBW7Fb8V1RXgFegV+RUKFhUWHxZUFlcWZRbFFtsW7xb7FgUXChdyAPIAtAJhAHIAAKBlKQACZ2xyc8YVyhXOFdAV5yFlcgCgICDlIXRoAKA4IfIA9QxoAHagECAAoKMiawHZFd4VYSJyb3cAAKAPKWEA4wBfAgABYXnkFecV8iFvbg9hNGQAoUYhYW/tFfQVAAFnciEC8RVyAACgyiF0InNlcQAAoHcqgAFnbG0A/xUCFgUWO4CwALBAdABhALRjcCJ0eXYAAKCxKQABaXIOFhIW8yFodACgfykA4DXYId1hAHIAAAFschsWHRYAoMMhAKDCIYACYWVnc3YAKBauAjYWOhY+Fm0AAKHEIm9zLhY0Fm4AZABzoMQi9SFpdACgZiZhIm1tYQDdY2kAbgAAoPIiAKH3AGlvQxZRFmQAZQAAgfcAO29KFksW90BuI3RpbWVzAACgxyJuAPgAUBZjAHkAUmRjAG8CXhYAAAAAYhZyAG4AAKAeI28AcAAAoA0jgAJscHR1dwBuFnEWdRaSFp4W7CFhciRgZgAA4DXYVd0AotkCZW1wc30WhBaJFo0WcQBkoFAibwB0AACgUSJpIm51cwAAoDgi7CF1cwCgFCLxInVhcmUAoKEiYgBsAGUAYgBhAHIAdwBlAGQAZwDlANcAbgCAAWFkaAClFqoWtBZyAHIAbwD3APUMbwB3AG4AYQByAHIAbwB3APMA8xVhI3Jwb29uAAABbHK8FsAWZQBmAPQAHBZpAGcAaAD0AB4WYgHJFs8WawBhAHIAbwD3AJILbwLUFgAAAADYFnIAbgAAoB8jbwBwAACgDCOAAWNvdADhFukW7BYAAXJ55RboFgDgNdi53FVkbAAAoPYp8iFvaxFhAAFkcvMW9xZvAHQAAKDxImkA5qC/JVsSAAFhaP8WAhdyAPIANQNhAPIA1wvhIm5nbGUAoKYpAAFjaQ4XEBd5AF9k5yJyYXJyAKD/JwAJRGFjZGVmZ2xtbm9wcXJzdHV4MRc4F0YXWxcyBF4XaRd5F40XrBe0F78X2RcVGCEYLRg1GEAYAAFEbzUXgRZvAPQA+BUAAWNzPBdCF3UAdABlADuA6QDpQPQhZXIAoG4qAAJhaW95TRdQF1YXWhfyIW9uG2FyAGOgViI7gOoA6kDsIW9uAKBVIk1kbwB0ABdhAAFEcmIXZhdvAHQAAKBSIgDgNdgi3XKhmipuF3QXYQB2AGUAO4DoAOhAZKCWKm8AdAAAoJgqgKGZKmlscwCAF4UXhxfuInRlcnMAoOcjAKATIWSglSpvAHQAAKCXKoABYXBzAJMXlheiF2MAcgATYXQAeQBzogUinxcAAAAAoRdlAHQAAKAFInAAMaADIDMBqRerFwCgBCAAoAUgAAFnc7AXsRdLYXAAAKACIAABZ3C4F7sXbwBuABlhZgAA4DXYVt2AAWFscwDFF8sXzxdyAHOg1SJsAACg4yl1AHMAAKBxKmkAAKG1A2x21RfYF28AbgC1Y/VjAAJjc3V24BfoF/0XEBgAAWlv5BdWF3IAYwAAoFYiaQLuFwAAAADwF+0ADQThIW50AAFnbPUX+Rd0AHIAAKCWKuUhc3MAoJUqgAFhZWkAAxgGGAoYbABzAD1gcwB0AACgXyJ2AESgYSJEAACgeCrwImFyc2wAoOUpAAFEYRkYHRhvAHQAAKBTInIAcgAAoHEpgAFjZGkAJxgqGO0XcgAAoC8hbwD0AIwCAAFhaDEYMhi3YzuA8ADwQAABbXI5GD0YbAA7gOsA60BvAACgrCCAAWNpcABGGEgYSxhsACFgcwD0ACwEAAFlb08YVxhjAHQAYQB0AGkAbwDuABoEbgBlAG4AdABpAGEAbADlADME4Ql1GAAAgRgAAIMYiBgAAAAAoRilGAAAqhgAALsYvhjRGAAA1xgnGWwAbABpAG4AZwBkAG8AdABzAGUA8QBlF3kARGRtImFsZQAAoEAmgAFpbHIAjRiRGJ0Y7CFpZwCgA/tpApcYAAAAAJoYZwAAoAD7aQBnAACgBPsA4DXYI93sIWlnAKAB++whaWcA4GYAagCAAWFsdACvGLIYthh0AACgbSZpAGcAAKAC+24AcwAAoLElbwBmAJJh8AHCGAAAxhhmAADgNdhX3QABYWvJGMwYbADsAGsEdqDUIgCg2SphI3J0aW50AACgDSoAAWFv2hgiGQABY3PeGB8ZsQPnGP0YBRkSGRUZAAAdGbID7xjyGPQY9xj5GAAA+xg7gL0AvUAAoFMhO4C8ALxAAKBVIQCgWSEAoFshswEBGQAAAxkAoFQhAKBWIbQCCxkOGQAAAAAQGTuAvgC+QACgVyEAoFwhNQAAoFghtgEZGQAAGxkAoFohAKBdITgAAKBeIWwAAKBEIHcAbgAAoCIjYwByAADgNdi73IAIRWFiY2RlZmdpamxub3JzdHYARhlKGVoZXhlmGWkZkhmWGZkZnRmgGa0ZxhnLGc8Z4BkjGmygZyIAoIwqgAFjbXAAUBlTGVgZ9SF0ZfVhbQBhAOSgswM6FgCghipyImV2ZQAfYQABaXliGWUZcgBjAB1hM2RvAHQAIWGAoWUibHFzAMYEcBl6GfGhZSLOBAAAdhlsAGEAbgD0AN8EgKF+KmNkbACBGYQZjBljAACgqSpvAHQAb6CAKmyggioAoIQqZeDbIgD+cwAAoJQqcgAA4DXYJN3noGsirATtIWVsAKA3IWMAeQBTZIChdyJFYWoApxmpGasZAKCSKgCgpSoAoKQqAAJFYWVztBm2Gb0ZwhkAoGkicABwoIoq8iFveACgiipxoIgq8aCIKrUZaQBtAACg5yJwAGYAAOA12FjdYQB2AOUAYwIAAWNp0xnWGXIAAKAKIW0AAKFzImVs3BneGQCgjioAoJAqAIM+ADtjZGxxco0E6xn0GfgZ/BkBGgABY2nvGfEZAKCnKnIAAKB6Km8AdAAAoNci0CFhcgCglSl1ImVzdAAAoHwqgAJhZGVscwAKGvQZFhrVBCAa8AEPGgAAFBpwAHIAbwD4AFkZcgAAoHgpcQAAAWxxxAQbGmwAZQBzAPMASRlpAO0A5AQAAWVuJxouGnIjdG5lcXEAAOBpIgD+xQAsGgAFQWFiY2Vma29zeUAaQxpmGmoabRqDGocalhrCGtMacgDyAMwCAAJpbG1yShpOGlAaVBpyAHMA8ABxD2YAvWBpAGwA9AASBQABZHJYGlsaYwB5AEpkAKGUIWN3YBpkGmkAcgAAoEgpAKCtIWEAcgAAoA8h6SFyYyVhgAFhbHIAcxp7Gn8a8iF0c3WgZSZpAHQAAKBlJuwhaXAAoCYg4yFvbgCguSJyAADgNdgl3XMAAAFld4wakRphInJvdwAAoCUpYSJyb3cAAKAmKYACYW1vcHIAnxqjGqcauhq+GnIAcgAAoP8h9CFodACgOyJrAAABbHKsGrMaZSRmdGFycm93AACgqSHpJGdodGFycm93AKCqIWYAAOA12Fnd4iFhcgCgFSCAAWNsdADIGswa0BpyAADgNdi93GEAcwDoAGka8iFvaydhAAFicNca2xr1IWxsAKBDIOghZW4AoBAg4Qr2GgAA/RoAAAgbExsaGwAAIRs7GwAAAAA+G2IbmRuVG6sbAACyG80b0htjAHUAdABlADuA7QDtQAChYyBpeQEbBhtyAGMAO4DuAO5AOGQAAWN4CxsNG3kANWRjAGwAO4ChAKFAAAFmcssCFhsA4DXYJt1yAGEAdgBlADuA7ADsQIChSCFpbm8AJxsyGzYbAAFpbisbLxtuAHQAAKAMKnQAAKAtIuYhaW4AoNwpdABhAACgKSHsIWlnM2GAAWFvcABDG1sbXhuAAWNndABJG0sbWRtyACthgAFlbHAAcQVRG1UbaQBuAOUAyAVhAHIA9AByBWgAMWFmAACgtyJlAGQAtWEAoggiY2ZvdGkbbRt1G3kb4SFyZQCgBSFpAG4AdKAeImkAZQAAoN0pZABvAPQAWxsAoisiY2VscIEbhRuPG5QbYQBsAACguiIAAWdyiRuNG2UAcgDzACMQ4wCCG2EicmhrAACgFyryIW9kAKA8KgACY2dwdJ8boRukG6gbeQBRZG8AbgAvYWYAAOA12FrdYQC5Y3UAZQBzAHQAO4C/AL9AAAFjabUbuRtyAADgNdi+3G4AAKIIIkVkc3bCG8QbyBvQAwCg+SJvAHQAAKD1Inag9CIAoPMiaaBiIOwhZGUpYesB1hsAANkbYwB5AFZkbAA7gO8A70AAA2NmbW9zdeYb7hvyG/Ub+hsFHAABaXnqG+0bcgBjADVhOWRyAADgNdgn3eEhdGg3YnAAZgAA4DXYW93jAf8bAAADHHIAAOA12L/c8iFjeVhk6yFjeVRkAARhY2ZnaGpvcxUcGhwiHCYcKhwtHDAcNRzwIXBhdqC6A/BjAAFleR4cIRzkIWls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ZmdobG1vcHJzdHV3CiwNLBEsHSwnLDEsQCxLLFIsYix6LIQsjyzLLOgs7Sz/LAotcgDyAAkDYQByAACgYykAAWNyFSwbLHUAdABlADuA+gD6QPIACQ1yAOMBIywAACUseQBeZHYAZQBtYQABaXkrLDAscgBjADuA+wD7QENkgAFhYmgANyw6LD0scgDyANEO7CFhY3FhYQDyAOAOAAFpckQsSCzzIWh0AKB+KQDgNdgy3XIAYQB2AGUAO4D5APlAYQFWLF8scgAAAWxyWixcLACgvyEAoL4hbABrAACggCUAAWN0Zix2LG8CbCwAAAAAcyxyAG4AZaAcI3IAAKAcI28AcAAAoA8jcgBpAACg+CUAAWFsfiyBLGMAcgBrYTuAqACoQAABZ3CILIssbwBuAHNhZgAA4DXYZt0AA2FkaGxzdZksniynLLgsuyzFLHIAcgBvAPcACQ1vAHcAbgBhAHIAcgBvAPcA2A5hI3Jwb29uAAABbHKvLLMsZQBmAPQAWyxpAGcAaAD0AF0sdQDzAKYOaQAAocUDaGzBLMIs0mNvAG4AxWPwI2Fycm93cwCgyCGAAWNpdADRLOEs5CxvAtcsAAAAAN4scgBuAGWgHSNyAACgHSNvAHAAAKAOI24AZwBvYXIAaQAAoPklYwByAADgNdjK3IABZGlyAPMs9yz6LG8AdAAAoPAi7CFkZWlhaQBmoLUlAKC0JQABYW0DLQYtcgDyAMosbAA7gPwA/EDhIm5nbGUAoKcpgAdBQkRhY2RlZmxub3Byc3oAJy0qLTAtNC2bLZ0toS2/LcMtxy3TLdgt3C3gLfwtcgDyABADYQByAHag6CoAoOkqYQBzAOgA/gIAAW5yOC08LechcnQAoJwpgANla25wcnN0AJkpSC1NLVQtXi1iLYItYQBwAHAA4QAaHG8AdABoAGkAbgDnAKEXgAFoaXIAoSmzJFotbwBwAPQAdCVooJUh7wD4JgABaXVmLWotZwBtAOEAuygAAWJwbi14LXMjZXRuZXEAceCKIgD+AODLKgD+cyNldG5lcQBx4IsiAP4A4MwqAP4AAWhyhi2KLWUAdADhABIraSNhbmdsZQAAAWxyki2WLeUhZnQAoLIiaSJnaHQAAKCzInkAMmThIXNoAKCiIoABZWxyAKcttC24LWKiKCKuLQAAAACyLWEAcgAAoLsicQAAoFoi7CFpcACg7iIAAWJ0vC1eD2EA8gBfD3IAAOA12DPddAByAOkAlS1zAHUAAAFicM0t0C0A4IIi0iAA4IMi0iBwAGYAAOA12GfdcgBvAPAAWQt0AHIA6QCaLQABY3XkLegtcgAA4DXYy9wAAWJw7C30LW4AAAFFZXUt8S0A4IoiAP5uAAABRWV/LfktAOCLIgD+6SJnemFnAKCaKYADY2Vmb3BycwANLhAuJS4pLiMuLi40LukhcmN1YQABZGkULiEuAAFiZxguHC5hAHIAAKBfKmUAcaAnIgCgWSLlIXJwAKAYIXIAAOA12DTdcABmAADgNdho3WWgQCJhAHQA6ABqD2MAcgAA4DXYzNzjCuQRUC4AAFQuAABYLmIuAAAAAGMubS5wLnQuAAAAAIguki4AAJouJxIqEnQAcgDpAB0ScgAA4DXYNd0AAUFhWy5eLnIA8gDnAnIA8gCTB75jAAFBYWYuaS5yAPIA4AJyAPIAjAdhAPAAeh5pAHMAAKD7IoABZHB0APgReS6DLgABZmx9LoAuAOA12GnddQDzAP8RaQBtAOUABBIAAUFhiy6OLnIA8gDuAnIA8gCaBwABY3GVLgoScgAA4DXYzdwAAXB0nS6hLmwAdQDzACUScgDpACASAARhY2VmaW9zdbEuvC7ELsguzC7PLtQu2S5jAAABdXm2LrsudABlADuA/QD9QE9kAAFpecAuwy5yAGMAd2FLZG4AO4ClAKVAcgAA4DXYNt1jAHkAV2RwAGYAAOA12GrdYwByAADgNdjO3AABY23dLt8ueQBOZGwAO4D/AP9AAAVhY2RlZmhpb3N38y73Lv8uAi8MLxAvEy8YLx0vIi9jInV0ZQB6YQABYXn7Lv4u8iFvbn5hN2RvAHQAfGEAAWV0Bi8KL3QAcgDmAB8QYQC2Y3IAAOA12DfdYwB5ADZk5yJyYXJyAKDdIXAAZgAA4DXYa91jAHIAAOA12M/cAAFqbiYvKC8AoA0gagAAoAwg",
);
var wr = yr("AAJhZ2xxBwARABMAFQBtAg0AAAAAAA8AcAAmYG8AcwAnYHQAPmB0ADxg9SFvdCJg");
var z;
(function (t) {
  ((t[(t.VALUE_LENGTH = 49152)] = "VALUE_LENGTH"),
    (t[(t.FLAG13 = 8192)] = "FLAG13"),
    (t[(t.BRANCH_LENGTH = 8064)] = "BRANCH_LENGTH"),
    (t[(t.JUMP_TABLE = 127)] = "JUMP_TABLE"));
})(z || (z = {}));
var M;
(function (t) {
  ((t[(t.NUM = 35)] = "NUM"),
    (t[(t.SEMI = 59)] = "SEMI"),
    (t[(t.EQUALS = 61)] = "EQUALS"),
    (t[(t.ZERO = 48)] = "ZERO"),
    (t[(t.NINE = 57)] = "NINE"),
    (t[(t.LOWER_A = 97)] = "LOWER_A"),
    (t[(t.LOWER_F = 102)] = "LOWER_F"),
    (t[(t.LOWER_X = 120)] = "LOWER_X"),
    (t[(t.LOWER_Z = 122)] = "LOWER_Z"),
    (t[(t.UPPER_A = 65)] = "UPPER_A"),
    (t[(t.UPPER_F = 70)] = "UPPER_F"),
    (t[(t.UPPER_Z = 90)] = "UPPER_Z"));
})(M || (M = {}));
var so = 32;
function Di(t) {
  return t >= M.ZERO && t <= M.NINE;
}
function gc(t) {
  return (t >= M.UPPER_A && t <= M.UPPER_F) || (t >= M.LOWER_A && t <= M.LOWER_F);
}
function mc(t) {
  return (t >= M.UPPER_A && t <= M.UPPER_Z) || (t >= M.LOWER_A && t <= M.LOWER_Z) || Di(t);
}
function bc(t) {
  return t === M.EQUALS || mc(t);
}
var Y;
(function (t) {
  ((t[(t.EntityStart = 0)] = "EntityStart"),
    (t[(t.NumericStart = 1)] = "NumericStart"),
    (t[(t.NumericDecimal = 2)] = "NumericDecimal"),
    (t[(t.NumericHex = 3)] = "NumericHex"),
    (t[(t.NamedEntity = 4)] = "NamedEntity"));
})(Y || (Y = {}));
var pe;
(function (t) {
  ((t[(t.Legacy = 0)] = "Legacy"),
    (t[(t.Strict = 1)] = "Strict"),
    (t[(t.Attribute = 2)] = "Attribute"));
})(pe || (pe = {}));
var wu = class {
  constructor(e, u, r) {
    ((this.decodeTree = e),
      (this.emitCodePoint = u),
      (this.errors = r),
      (this.state = Y.EntityStart),
      (this.consumed = 1),
      (this.result = 0),
      (this.treeIndex = 0),
      (this.excess = 1),
      (this.decodeMode = pe.Strict),
      (this.runConsumed = 0));
  }
  startEntity(e) {
    ((this.decodeMode = e),
      (this.state = Y.EntityStart),
      (this.result = 0),
      (this.treeIndex = 0),
      (this.excess = 1),
      (this.consumed = 1),
      (this.runConsumed = 0));
  }
  write(e, u) {
    switch (this.state) {
      case Y.EntityStart:
        return e.charCodeAt(u) === M.NUM
          ? ((this.state = Y.NumericStart), (this.consumed += 1), this.stateNumericStart(e, u + 1))
          : ((this.state = Y.NamedEntity), this.stateNamedEntity(e, u));
      case Y.NumericStart:
        return this.stateNumericStart(e, u);
      case Y.NumericDecimal:
        return this.stateNumericDecimal(e, u);
      case Y.NumericHex:
        return this.stateNumericHex(e, u);
      case Y.NamedEntity:
        return this.stateNamedEntity(e, u);
    }
  }
  stateNumericStart(e, u) {
    return u >= e.length
      ? -1
      : (e.charCodeAt(u) | so) === M.LOWER_X
        ? ((this.state = Y.NumericHex), (this.consumed += 1), this.stateNumericHex(e, u + 1))
        : ((this.state = Y.NumericDecimal), this.stateNumericDecimal(e, u));
  }
  stateNumericHex(e, u) {
    for (; u < e.length; ) {
      let r = e.charCodeAt(u);
      if (Di(r) || gc(r)) {
        let s = r <= M.NINE ? r - M.ZERO : (r | so) - M.LOWER_A + 10;
        ((this.result = this.result * 16 + s), this.consumed++, u++);
      } else return this.emitNumericEntity(r, 3);
    }
    return -1;
  }
  stateNumericDecimal(e, u) {
    for (; u < e.length; ) {
      let r = e.charCodeAt(u);
      if (Di(r)) ((this.result = this.result * 10 + (r - M.ZERO)), this.consumed++, u++);
      else return this.emitNumericEntity(r, 2);
    }
    return -1;
  }
  emitNumericEntity(e, u) {
    var r;
    if (this.consumed <= u)
      return (
        (r = this.errors) === null ||
          r === void 0 ||
          r.absenceOfDigitsInNumericCharacterReference(this.consumed),
        0
      );
    if (e === M.SEMI) this.consumed += 1;
    else if (this.decodeMode === pe.Strict) return 0;
    return (
      this.emitCodePoint(Ti(this.result), this.consumed),
      this.errors &&
        (e !== M.SEMI && this.errors.missingSemicolonAfterCharacterReference(),
        this.errors.validateNumericCharacterReference(this.result)),
      this.consumed
    );
  }
  stateNamedEntity(e, u) {
    let { decodeTree: r } = this,
      s = r[this.treeIndex],
      i = (s & z.VALUE_LENGTH) >> 14;
    for (; u < e.length; ) {
      if (i === 0 && (s & z.FLAG13) !== 0) {
        let o = (s & z.BRANCH_LENGTH) >> 7;
        if (this.runConsumed === 0) {
          let a = s & z.JUMP_TABLE;
          if (e.charCodeAt(u) !== a)
            return this.result === 0 ? 0 : this.emitNotTerminatedNamedEntity();
          (u++, this.excess++, this.runConsumed++);
        }
        for (; this.runConsumed < o; ) {
          if (u >= e.length) return -1;
          let a = this.runConsumed - 1,
            c = r[this.treeIndex + 1 + (a >> 1)],
            d = a % 2 === 0 ? c & 255 : (c >> 8) & 255;
          if (e.charCodeAt(u) !== d)
            return (
              (this.runConsumed = 0), this.result === 0 ? 0 : this.emitNotTerminatedNamedEntity()
            );
          (u++, this.excess++, this.runConsumed++);
        }
        ((this.runConsumed = 0),
          (this.treeIndex += 1 + (o >> 1)),
          (s = r[this.treeIndex]),
          (i = (s & z.VALUE_LENGTH) >> 14));
      }
      if (u >= e.length) break;
      let n = e.charCodeAt(u);
      if (n === M.SEMI && i !== 0 && (s & z.FLAG13) !== 0)
        return this.emitNamedEntityData(this.treeIndex, i, this.consumed + this.excess);
      if (((this.treeIndex = xc(r, s, this.treeIndex + Math.max(1, i), n)), this.treeIndex < 0))
        return this.result === 0 || (this.decodeMode === pe.Attribute && (i === 0 || bc(n)))
          ? 0
          : this.emitNotTerminatedNamedEntity();
      if (((s = r[this.treeIndex]), (i = (s & z.VALUE_LENGTH) >> 14), i !== 0)) {
        if (n === M.SEMI)
          return this.emitNamedEntityData(this.treeIndex, i, this.consumed + this.excess);
        this.decodeMode !== pe.Strict &&
          (s & z.FLAG13) === 0 &&
          ((this.result = this.treeIndex), (this.consumed += this.excess), (this.excess = 0));
      }
      (u++, this.excess++);
    }
    return -1;
  }
  emitNotTerminatedNamedEntity() {
    var e;
    let { result: u, decodeTree: r } = this,
      s = (r[u] & z.VALUE_LENGTH) >> 14;
    return (
      this.emitNamedEntityData(u, s, this.consumed),
      (e = this.errors) === null || e === void 0 || e.missingSemicolonAfterCharacterReference(),
      this.consumed
    );
  }
  emitNamedEntityData(e, u, r) {
    let { decodeTree: s } = this;
    return (
      this.emitCodePoint(u === 1 ? s[e] & ~(z.VALUE_LENGTH | z.FLAG13) : s[e + 1], r),
      u === 3 && this.emitCodePoint(s[e + 2], r),
      r
    );
  }
  end() {
    var e;
    switch (this.state) {
      case Y.NamedEntity:
        return this.result !== 0 &&
          (this.decodeMode !== pe.Attribute || this.result === this.treeIndex)
          ? this.emitNotTerminatedNamedEntity()
          : 0;
      case Y.NumericDecimal:
        return this.emitNumericEntity(0, 2);
      case Y.NumericHex:
        return this.emitNumericEntity(0, 3);
      case Y.NumericStart:
        return (
          (e = this.errors) === null ||
            e === void 0 ||
            e.absenceOfDigitsInNumericCharacterReference(this.consumed),
          0
        );
      case Y.EntityStart:
        return 0;
    }
  }
};
function Sc(t) {
  let e = "",
    u = new wu(t, (r) => (e += Xt(r)));
  return function (s, i) {
    let n = 0,
      o = 0;
    for (; (o = s.indexOf("&", o)) >= 0; ) {
      ((e += s.slice(n, o)), u.startEntity(i));
      let c = u.write(s, o + 1);
      if (c < 0) {
        n = o + u.end();
        break;
      }
      ((n = o + c), (o = c === 0 ? n + 1 : n));
    }
    let a = e + s.slice(n);
    return ((e = ""), a);
  };
}
function xc(t, e, u, r) {
  let s = (e & z.BRANCH_LENGTH) >> 7,
    i = e & z.JUMP_TABLE;
  if (s === 0) return i !== 0 && r === i ? u : -1;
  if (i) {
    let c = r - i;
    return c < 0 || c >= s ? -1 : t[u + c] - 1;
  }
  let n = (s + 1) >> 1,
    o = 0,
    a = s - 1;
  for (; o <= a; ) {
    let c = (o + a) >>> 1,
      d = c >> 1,
      x = (t[u + d] >> ((c & 1) * 8)) & 255;
    if (x < r) o = c + 1;
    else if (x > r) a = c - 1;
    else return t[u + n + c];
  }
  return -1;
}
var io = Sc(yu);
function vi(t, e = pe.Legacy) {
  return io(t, e);
}
function no(t) {
  return io(t, pe.Attribute);
}
var jt = Symbol("changed"),
  bt = Symbol("classList"),
  se = Symbol("CustomElements"),
  Iu = Symbol("content"),
  Ir = Symbol("dataset"),
  St = Symbol("doctype"),
  Nu = Symbol("DOMParser"),
  g = Symbol("end"),
  zt = Symbol("EventTarget"),
  $t = Symbol("globals"),
  ge = Symbol("image"),
  Be = Symbol("mime"),
  We = Symbol("MutationObserver"),
  p = Symbol("next"),
  Bi = Symbol("ownerElement"),
  T = Symbol("prev"),
  G = Symbol("private"),
  Rt = Symbol("sheet"),
  J = Symbol("start"),
  Nr = Symbol("style"),
  xt = Symbol("upgrade"),
  y = Symbol("value");
var en = {};
Ii(en, {
  DefaultHandler: () => st,
  DomHandler: () => st,
  DomUtils: () => iu,
  ElementType: () => Dr,
  Parser: () => Ct,
  QuoteType: () => me,
  Tokenizer: () => Mt,
  createDocumentStream: () => bA,
  createDomStream: () => SA,
  getFeed: () => Gu,
  parseDOM: () => Qo,
  parseDocument: () => Go,
  parseFeed: () => CA,
});
var b;
(function (t) {
  ((t[(t.Tab = 9)] = "Tab"),
    (t[(t.NewLine = 10)] = "NewLine"),
    (t[(t.FormFeed = 12)] = "FormFeed"),
    (t[(t.CarriageReturn = 13)] = "CarriageReturn"),
    (t[(t.Space = 32)] = "Space"),
    (t[(t.ExclamationMark = 33)] = "ExclamationMark"),
    (t[(t.Number = 35)] = "Number"),
    (t[(t.Amp = 38)] = "Amp"),
    (t[(t.SingleQuote = 39)] = "SingleQuote"),
    (t[(t.DoubleQuote = 34)] = "DoubleQuote"),
    (t[(t.Dash = 45)] = "Dash"),
    (t[(t.Slash = 47)] = "Slash"),
    (t[(t.Zero = 48)] = "Zero"),
    (t[(t.Nine = 57)] = "Nine"),
    (t[(t.Semi = 59)] = "Semi"),
    (t[(t.Lt = 60)] = "Lt"),
    (t[(t.Eq = 61)] = "Eq"),
    (t[(t.Gt = 62)] = "Gt"),
    (t[(t.Questionmark = 63)] = "Questionmark"),
    (t[(t.UpperA = 65)] = "UpperA"),
    (t[(t.LowerA = 97)] = "LowerA"),
    (t[(t.UpperF = 70)] = "UpperF"),
    (t[(t.LowerF = 102)] = "LowerF"),
    (t[(t.UpperZ = 90)] = "UpperZ"),
    (t[(t.LowerZ = 122)] = "LowerZ"),
    (t[(t.LowerX = 120)] = "LowerX"),
    (t[(t.OpeningSquareBracket = 91)] = "OpeningSquareBracket"));
})(b || (b = {}));
var f;
(function (t) {
  ((t[(t.Text = 1)] = "Text"),
    (t[(t.BeforeTagName = 2)] = "BeforeTagName"),
    (t[(t.InTagName = 3)] = "InTagName"),
    (t[(t.InSelfClosingTag = 4)] = "InSelfClosingTag"),
    (t[(t.BeforeClosingTagName = 5)] = "BeforeClosingTagName"),
    (t[(t.InClosingTagName = 6)] = "InClosingTagName"),
    (t[(t.AfterClosingTagName = 7)] = "AfterClosingTagName"),
    (t[(t.BeforeAttributeName = 8)] = "BeforeAttributeName"),
    (t[(t.InAttributeName = 9)] = "InAttributeName"),
    (t[(t.AfterAttributeName = 10)] = "AfterAttributeName"),
    (t[(t.BeforeAttributeValue = 11)] = "BeforeAttributeValue"),
    (t[(t.InAttributeValueDq = 12)] = "InAttributeValueDq"),
    (t[(t.InAttributeValueSq = 13)] = "InAttributeValueSq"),
    (t[(t.InAttributeValueNq = 14)] = "InAttributeValueNq"),
    (t[(t.BeforeDeclaration = 15)] = "BeforeDeclaration"),
    (t[(t.InDeclaration = 16)] = "InDeclaration"),
    (t[(t.InProcessingInstruction = 17)] = "InProcessingInstruction"),
    (t[(t.BeforeComment = 18)] = "BeforeComment"),
    (t[(t.CDATASequence = 19)] = "CDATASequence"),
    (t[(t.InSpecialComment = 20)] = "InSpecialComment"),
    (t[(t.InCommentLike = 21)] = "InCommentLike"),
    (t[(t.BeforeSpecialS = 22)] = "BeforeSpecialS"),
    (t[(t.BeforeSpecialT = 23)] = "BeforeSpecialT"),
    (t[(t.SpecialStartSequence = 24)] = "SpecialStartSequence"),
    (t[(t.InSpecialTag = 25)] = "InSpecialTag"),
    (t[(t.InEntity = 26)] = "InEntity"));
})(f || (f = {}));
function rt(t) {
  return (
    t === b.Space || t === b.NewLine || t === b.Tab || t === b.FormFeed || t === b.CarriageReturn
  );
}
function Tr(t) {
  return t === b.Slash || t === b.Gt || rt(t);
}
function Cc(t) {
  return (t >= b.LowerA && t <= b.LowerZ) || (t >= b.UpperA && t <= b.UpperZ);
}
var me;
(function (t) {
  ((t[(t.NoValue = 0)] = "NoValue"),
    (t[(t.Unquoted = 1)] = "Unquoted"),
    (t[(t.Single = 2)] = "Single"),
    (t[(t.Double = 3)] = "Double"));
})(me || (me = {}));
var Q = {
    Cdata: new Uint8Array([67, 68, 65, 84, 65, 91]),
    CdataEnd: new Uint8Array([93, 93, 62]),
    CommentEnd: new Uint8Array([45, 45, 62]),
    ScriptEnd: new Uint8Array([60, 47, 115, 99, 114, 105, 112, 116]),
    StyleEnd: new Uint8Array([60, 47, 115, 116, 121, 108, 101]),
    TitleEnd: new Uint8Array([60, 47, 116, 105, 116, 108, 101]),
    TextareaEnd: new Uint8Array([60, 47, 116, 101, 120, 116, 97, 114, 101, 97]),
    XmpEnd: new Uint8Array([60, 47, 120, 109, 112]),
  },
  Mt = class {
    constructor({ xmlMode: e = !1, decodeEntities: u = !0 }, r) {
      ((this.cbs = r),
        (this.state = f.Text),
        (this.buffer = ""),
        (this.sectionStart = 0),
        (this.index = 0),
        (this.entityStart = 0),
        (this.baseState = f.Text),
        (this.isSpecial = !1),
        (this.running = !0),
        (this.offset = 0),
        (this.currentSequence = void 0),
        (this.sequenceIndex = 0),
        (this.xmlMode = e),
        (this.decodeEntities = u),
        (this.entityDecoder = new wu(e ? wr : yu, (s, i) => this.emitCodePoint(s, i))));
    }
    reset() {
      ((this.state = f.Text),
        (this.buffer = ""),
        (this.sectionStart = 0),
        (this.index = 0),
        (this.baseState = f.Text),
        (this.currentSequence = void 0),
        (this.running = !0),
        (this.offset = 0));
    }
    write(e) {
      ((this.offset += this.buffer.length), (this.buffer = e), this.parse());
    }
    end() {
      this.running && this.finish();
    }
    pause() {
      this.running = !1;
    }
    resume() {
      ((this.running = !0), this.index < this.buffer.length + this.offset && this.parse());
    }
    stateText(e) {
      e === b.Lt || (!this.decodeEntities && this.fastForwardTo(b.Lt))
        ? (this.index > this.sectionStart && this.cbs.ontext(this.sectionStart, this.index),
          (this.state = f.BeforeTagName),
          (this.sectionStart = this.index))
        : this.decodeEntities && e === b.Amp && this.startEntity();
    }
    stateSpecialStartSequence(e) {
      let u = this.sequenceIndex === this.currentSequence.length;
      if (!(u ? Tr(e) : (e | 32) === this.currentSequence[this.sequenceIndex])) this.isSpecial = !1;
      else if (!u) {
        this.sequenceIndex++;
        return;
      }
      ((this.sequenceIndex = 0), (this.state = f.InTagName), this.stateInTagName(e));
    }
    stateInSpecialTag(e) {
      if (this.sequenceIndex === this.currentSequence.length) {
        if (e === b.Gt || rt(e)) {
          let u = this.index - this.currentSequence.length;
          if (this.sectionStart < u) {
            let r = this.index;
            ((this.index = u), this.cbs.ontext(this.sectionStart, u), (this.index = r));
          }
          ((this.isSpecial = !1), (this.sectionStart = u + 2), this.stateInClosingTagName(e));
          return;
        }
        this.sequenceIndex = 0;
      }
      (e | 32) === this.currentSequence[this.sequenceIndex]
        ? (this.sequenceIndex += 1)
        : this.sequenceIndex === 0
          ? this.currentSequence === Q.TitleEnd
            ? this.decodeEntities && e === b.Amp && this.startEntity()
            : this.fastForwardTo(b.Lt) && (this.sequenceIndex = 1)
          : (this.sequenceIndex = +(e === b.Lt));
    }
    stateCDATASequence(e) {
      e === Q.Cdata[this.sequenceIndex]
        ? ++this.sequenceIndex === Q.Cdata.length &&
          ((this.state = f.InCommentLike),
          (this.currentSequence = Q.CdataEnd),
          (this.sequenceIndex = 0),
          (this.sectionStart = this.index + 1))
        : ((this.sequenceIndex = 0), (this.state = f.InDeclaration), this.stateInDeclaration(e));
    }
    fastForwardTo(e) {
      for (; ++this.index < this.buffer.length + this.offset; )
        if (this.buffer.charCodeAt(this.index - this.offset) === e) return !0;
      return ((this.index = this.buffer.length + this.offset - 1), !1);
    }
    stateInCommentLike(e) {
      e === this.currentSequence[this.sequenceIndex]
        ? ++this.sequenceIndex === this.currentSequence.length &&
          (this.currentSequence === Q.CdataEnd
            ? this.cbs.oncdata(this.sectionStart, this.index, 2)
            : this.cbs.oncomment(this.sectionStart, this.index, 2),
          (this.sequenceIndex = 0),
          (this.sectionStart = this.index + 1),
          (this.state = f.Text))
        : this.sequenceIndex === 0
          ? this.fastForwardTo(this.currentSequence[0]) && (this.sequenceIndex = 1)
          : e !== this.currentSequence[this.sequenceIndex - 1] && (this.sequenceIndex = 0);
    }
    isTagStartChar(e) {
      return this.xmlMode ? !Tr(e) : Cc(e);
    }
    startSpecial(e, u) {
      ((this.isSpecial = !0),
        (this.currentSequence = e),
        (this.sequenceIndex = u),
        (this.state = f.SpecialStartSequence));
    }
    stateBeforeTagName(e) {
      if (e === b.ExclamationMark)
        ((this.state = f.BeforeDeclaration), (this.sectionStart = this.index + 1));
      else if (e === b.Questionmark)
        ((this.state = f.InProcessingInstruction), (this.sectionStart = this.index + 1));
      else if (this.isTagStartChar(e)) {
        let u = e | 32;
        ((this.sectionStart = this.index),
          this.xmlMode
            ? (this.state = f.InTagName)
            : u === Q.ScriptEnd[2]
              ? (this.state = f.BeforeSpecialS)
              : u === Q.TitleEnd[2] || u === Q.XmpEnd[2]
                ? (this.state = f.BeforeSpecialT)
                : (this.state = f.InTagName));
      } else
        e === b.Slash
          ? (this.state = f.BeforeClosingTagName)
          : ((this.state = f.Text), this.stateText(e));
    }
    stateInTagName(e) {
      Tr(e) &&
        (this.cbs.onopentagname(this.sectionStart, this.index),
        (this.sectionStart = -1),
        (this.state = f.BeforeAttributeName),
        this.stateBeforeAttributeName(e));
    }
    stateBeforeClosingTagName(e) {
      rt(e) ||
        (e === b.Gt
          ? (this.state = f.Text)
          : ((this.state = this.isTagStartChar(e) ? f.InClosingTagName : f.InSpecialComment),
            (this.sectionStart = this.index)));
    }
    stateInClosingTagName(e) {
      (e === b.Gt || rt(e)) &&
        (this.cbs.onclosetag(this.sectionStart, this.index),
        (this.sectionStart = -1),
        (this.state = f.AfterClosingTagName),
        this.stateAfterClosingTagName(e));
    }
    stateAfterClosingTagName(e) {
      (e === b.Gt || this.fastForwardTo(b.Gt)) &&
        ((this.state = f.Text), (this.sectionStart = this.index + 1));
    }
    stateBeforeAttributeName(e) {
      e === b.Gt
        ? (this.cbs.onopentagend(this.index),
          this.isSpecial
            ? ((this.state = f.InSpecialTag), (this.sequenceIndex = 0))
            : (this.state = f.Text),
          (this.sectionStart = this.index + 1))
        : e === b.Slash
          ? (this.state = f.InSelfClosingTag)
          : rt(e) || ((this.state = f.InAttributeName), (this.sectionStart = this.index));
    }
    stateInSelfClosingTag(e) {
      e === b.Gt
        ? (this.cbs.onselfclosingtag(this.index),
          (this.state = f.Text),
          (this.sectionStart = this.index + 1),
          (this.isSpecial = !1))
        : rt(e) || ((this.state = f.BeforeAttributeName), this.stateBeforeAttributeName(e));
    }
    stateInAttributeName(e) {
      (e === b.Eq || Tr(e)) &&
        (this.cbs.onattribname(this.sectionStart, this.index),
        (this.sectionStart = this.index),
        (this.state = f.AfterAttributeName),
        this.stateAfterAttributeName(e));
    }
    stateAfterAttributeName(e) {
      e === b.Eq
        ? (this.state = f.BeforeAttributeValue)
        : e === b.Slash || e === b.Gt
          ? (this.cbs.onattribend(me.NoValue, this.sectionStart),
            (this.sectionStart = -1),
            (this.state = f.BeforeAttributeName),
            this.stateBeforeAttributeName(e))
          : rt(e) ||
            (this.cbs.onattribend(me.NoValue, this.sectionStart),
            (this.state = f.InAttributeName),
            (this.sectionStart = this.index));
    }
    stateBeforeAttributeValue(e) {
      e === b.DoubleQuote
        ? ((this.state = f.InAttributeValueDq), (this.sectionStart = this.index + 1))
        : e === b.SingleQuote
          ? ((this.state = f.InAttributeValueSq), (this.sectionStart = this.index + 1))
          : rt(e) ||
            ((this.sectionStart = this.index),
            (this.state = f.InAttributeValueNq),
            this.stateInAttributeValueNoQuotes(e));
    }
    handleInAttributeValue(e, u) {
      e === u || (!this.decodeEntities && this.fastForwardTo(u))
        ? (this.cbs.onattribdata(this.sectionStart, this.index),
          (this.sectionStart = -1),
          this.cbs.onattribend(u === b.DoubleQuote ? me.Double : me.Single, this.index + 1),
          (this.state = f.BeforeAttributeName))
        : this.decodeEntities && e === b.Amp && this.startEntity();
    }
    stateInAttributeValueDoubleQuotes(e) {
      this.handleInAttributeValue(e, b.DoubleQuote);
    }
    stateInAttributeValueSingleQuotes(e) {
      this.handleInAttributeValue(e, b.SingleQuote);
    }
    stateInAttributeValueNoQuotes(e) {
      rt(e) || e === b.Gt
        ? (this.cbs.onattribdata(this.sectionStart, this.index),
          (this.sectionStart = -1),
          this.cbs.onattribend(me.Unquoted, this.index),
          (this.state = f.BeforeAttributeName),
          this.stateBeforeAttributeName(e))
        : this.decodeEntities && e === b.Amp && this.startEntity();
    }
    stateBeforeDeclaration(e) {
      e === b.OpeningSquareBracket
        ? ((this.state = f.CDATASequence), (this.sequenceIndex = 0))
        : (this.state = e === b.Dash ? f.BeforeComment : f.InDeclaration);
    }
    stateInDeclaration(e) {
      (e === b.Gt || this.fastForwardTo(b.Gt)) &&
        (this.cbs.ondeclaration(this.sectionStart, this.index),
        (this.state = f.Text),
        (this.sectionStart = this.index + 1));
    }
    stateInProcessingInstruction(e) {
      (e === b.Gt || this.fastForwardTo(b.Gt)) &&
        (this.cbs.onprocessinginstruction(this.sectionStart, this.index),
        (this.state = f.Text),
        (this.sectionStart = this.index + 1));
    }
    stateBeforeComment(e) {
      e === b.Dash
        ? ((this.state = f.InCommentLike),
          (this.currentSequence = Q.CommentEnd),
          (this.sequenceIndex = 2),
          (this.sectionStart = this.index + 1))
        : (this.state = f.InDeclaration);
    }
    stateInSpecialComment(e) {
      (e === b.Gt || this.fastForwardTo(b.Gt)) &&
        (this.cbs.oncomment(this.sectionStart, this.index, 0),
        (this.state = f.Text),
        (this.sectionStart = this.index + 1));
    }
    stateBeforeSpecialS(e) {
      let u = e | 32;
      u === Q.ScriptEnd[3]
        ? this.startSpecial(Q.ScriptEnd, 4)
        : u === Q.StyleEnd[3]
          ? this.startSpecial(Q.StyleEnd, 4)
          : ((this.state = f.InTagName), this.stateInTagName(e));
    }
    stateBeforeSpecialT(e) {
      switch (e | 32) {
        case Q.TitleEnd[3]: {
          this.startSpecial(Q.TitleEnd, 4);
          break;
        }
        case Q.TextareaEnd[3]: {
          this.startSpecial(Q.TextareaEnd, 4);
          break;
        }
        case Q.XmpEnd[3]: {
          this.startSpecial(Q.XmpEnd, 4);
          break;
        }
        default:
          ((this.state = f.InTagName), this.stateInTagName(e));
      }
    }
    startEntity() {
      ((this.baseState = this.state),
        (this.state = f.InEntity),
        (this.entityStart = this.index),
        this.entityDecoder.startEntity(
          this.xmlMode
            ? pe.Strict
            : this.baseState === f.Text || this.baseState === f.InSpecialTag
              ? pe.Legacy
              : pe.Attribute,
        ));
    }
    stateInEntity() {
      let e = this.index - this.offset,
        u = this.entityDecoder.write(this.buffer, e);
      if (u >= 0) ((this.state = this.baseState), u === 0 && (this.index -= 1));
      else {
        if (e < this.buffer.length && this.buffer.charCodeAt(e) === b.Amp) {
          ((this.state = this.baseState), (this.index -= 1));
          return;
        }
        this.index = this.offset + this.buffer.length - 1;
      }
    }
    cleanup() {
      this.running &&
        this.sectionStart !== this.index &&
        (this.state === f.Text || (this.state === f.InSpecialTag && this.sequenceIndex === 0)
          ? (this.cbs.ontext(this.sectionStart, this.index), (this.sectionStart = this.index))
          : (this.state === f.InAttributeValueDq ||
              this.state === f.InAttributeValueSq ||
              this.state === f.InAttributeValueNq) &&
            (this.cbs.onattribdata(this.sectionStart, this.index),
            (this.sectionStart = this.index)));
    }
    shouldContinue() {
      return this.index < this.buffer.length + this.offset && this.running;
    }
    parse() {
      for (; this.shouldContinue(); ) {
        let e = this.buffer.charCodeAt(this.index - this.offset);
        switch (this.state) {
          case f.Text: {
            this.stateText(e);
            break;
          }
          case f.SpecialStartSequence: {
            this.stateSpecialStartSequence(e);
            break;
          }
          case f.InSpecialTag: {
            this.stateInSpecialTag(e);
            break;
          }
          case f.CDATASequence: {
            this.stateCDATASequence(e);
            break;
          }
          case f.InAttributeValueDq: {
            this.stateInAttributeValueDoubleQuotes(e);
            break;
          }
          case f.InAttributeName: {
            this.stateInAttributeName(e);
            break;
          }
          case f.InCommentLike: {
            this.stateInCommentLike(e);
            break;
          }
          case f.InSpecialComment: {
            this.stateInSpecialComment(e);
            break;
          }
          case f.BeforeAttributeName: {
            this.stateBeforeAttributeName(e);
            break;
          }
          case f.InTagName: {
            this.stateInTagName(e);
            break;
          }
          case f.InClosingTagName: {
            this.stateInClosingTagName(e);
            break;
          }
          case f.BeforeTagName: {
            this.stateBeforeTagName(e);
            break;
          }
          case f.AfterAttributeName: {
            this.stateAfterAttributeName(e);
            break;
          }
          case f.InAttributeValueSq: {
            this.stateInAttributeValueSingleQuotes(e);
            break;
          }
          case f.BeforeAttributeValue: {
            this.stateBeforeAttributeValue(e);
            break;
          }
          case f.BeforeClosingTagName: {
            this.stateBeforeClosingTagName(e);
            break;
          }
          case f.AfterClosingTagName: {
            this.stateAfterClosingTagName(e);
            break;
          }
          case f.BeforeSpecialS: {
            this.stateBeforeSpecialS(e);
            break;
          }
          case f.BeforeSpecialT: {
            this.stateBeforeSpecialT(e);
            break;
          }
          case f.InAttributeValueNq: {
            this.stateInAttributeValueNoQuotes(e);
            break;
          }
          case f.InSelfClosingTag: {
            this.stateInSelfClosingTag(e);
            break;
          }
          case f.InDeclaration: {
            this.stateInDeclaration(e);
            break;
          }
          case f.BeforeDeclaration: {
            this.stateBeforeDeclaration(e);
            break;
          }
          case f.BeforeComment: {
            this.stateBeforeComment(e);
            break;
          }
          case f.InProcessingInstruction: {
            this.stateInProcessingInstruction(e);
            break;
          }
          case f.InEntity: {
            this.stateInEntity();
            break;
          }
        }
        this.index++;
      }
      this.cleanup();
    }
    finish() {
      (this.state === f.InEntity && (this.entityDecoder.end(), (this.state = this.baseState)),
        this.handleTrailingData(),
        this.cbs.onend());
    }
    handleTrailingData() {
      let e = this.buffer.length + this.offset;
      this.sectionStart >= e ||
        (this.state === f.InCommentLike
          ? this.currentSequence === Q.CdataEnd
            ? this.cbs.oncdata(this.sectionStart, e, 0)
            : this.cbs.oncomment(this.sectionStart, e, 0)
          : this.state === f.InTagName ||
            this.state === f.BeforeAttributeName ||
            this.state === f.BeforeAttributeValue ||
            this.state === f.AfterAttributeName ||
            this.state === f.InAttributeName ||
            this.state === f.InAttributeValueSq ||
            this.state === f.InAttributeValueDq ||
            this.state === f.InAttributeValueNq ||
            this.state === f.InClosingTagName ||
            this.cbs.ontext(this.sectionStart, e));
    }
    emitCodePoint(e, u) {
      this.baseState !== f.Text && this.baseState !== f.InSpecialTag
        ? (this.sectionStart < this.entityStart &&
            this.cbs.onattribdata(this.sectionStart, this.entityStart),
          (this.sectionStart = this.entityStart + u),
          (this.index = this.sectionStart - 1),
          this.cbs.onattribentity(e))
        : (this.sectionStart < this.entityStart &&
            this.cbs.ontext(this.sectionStart, this.entityStart),
          (this.sectionStart = this.entityStart + u),
          (this.index = this.sectionStart - 1),
          this.cbs.ontextentity(e, this.sectionStart));
    }
  };
var eu = new Set(["input", "option", "optgroup", "select", "button", "datalist", "textarea"]),
  D = new Set(["p"]),
  oo = new Set(["thead", "tbody"]),
  ao = new Set(["dd", "dt"]),
  co = new Set(["rt", "rp"]),
  Ec = new Map([
    ["tr", new Set(["tr", "th", "td"])],
    ["th", new Set(["th"])],
    ["td", new Set(["thead", "th", "td"])],
    ["body", new Set(["head", "link", "script"])],
    ["li", new Set(["li"])],
    ["p", D],
    ["h1", D],
    ["h2", D],
    ["h3", D],
    ["h4", D],
    ["h5", D],
    ["h6", D],
    ["select", eu],
    ["input", eu],
    ["output", eu],
    ["button", eu],
    ["datalist", eu],
    ["textarea", eu],
    ["option", new Set(["option"])],
    ["optgroup", new Set(["optgroup", "option"])],
    ["dd", ao],
    ["dt", ao],
    ["address", D],
    ["article", D],
    ["aside", D],
    ["blockquote", D],
    ["details", D],
    ["div", D],
    ["dl", D],
    ["fieldset", D],
    ["figcaption", D],
    ["figure", D],
    ["footer", D],
    ["form", D],
    ["header", D],
    ["hr", D],
    ["main", D],
    ["nav", D],
    ["ol", D],
    ["pre", D],
    ["section", D],
    ["table", D],
    ["ul", D],
    ["rt", co],
    ["rp", co],
    ["tbody", oo],
    ["tfoot", oo],
  ]),
  yc = new Set([
    "area",
    "base",
    "basefont",
    "br",
    "col",
    "command",
    "embed",
    "frame",
    "hr",
    "img",
    "input",
    "isindex",
    "keygen",
    "link",
    "meta",
    "param",
    "source",
    "track",
    "wbr",
  ]),
  Ao = new Set(["math", "svg"]),
  lo = new Set([
    "mi",
    "mo",
    "mn",
    "ms",
    "mtext",
    "annotation-xml",
    "foreignobject",
    "desc",
    "title",
  ]),
  wc = /\s|\//,
  Ct = class {
    constructor(e, u = {}) {
      var r, s, i, n, o, a;
      ((this.options = u),
        (this.startIndex = 0),
        (this.endIndex = 0),
        (this.openTagStart = 0),
        (this.tagname = ""),
        (this.attribname = ""),
        (this.attribvalue = ""),
        (this.attribs = null),
        (this.stack = []),
        (this.buffers = []),
        (this.bufferOffset = 0),
        (this.writeIndex = 0),
        (this.ended = !1),
        (this.cbs = e ?? {}),
        (this.htmlMode = !this.options.xmlMode),
        (this.lowerCaseTagNames =
          (r = u.lowerCaseTags) !== null && r !== void 0 ? r : this.htmlMode),
        (this.lowerCaseAttributeNames =
          (s = u.lowerCaseAttributeNames) !== null && s !== void 0 ? s : this.htmlMode),
        (this.recognizeSelfClosing =
          (i = u.recognizeSelfClosing) !== null && i !== void 0 ? i : !this.htmlMode),
        (this.tokenizer = new ((n = u.Tokenizer) !== null && n !== void 0 ? n : Mt)(
          this.options,
          this,
        )),
        (this.foreignContext = [!this.htmlMode]),
        (a = (o = this.cbs).onparserinit) === null || a === void 0 || a.call(o, this));
    }
    ontext(e, u) {
      var r, s;
      let i = this.getSlice(e, u);
      ((this.endIndex = u - 1),
        (s = (r = this.cbs).ontext) === null || s === void 0 || s.call(r, i),
        (this.startIndex = u));
    }
    ontextentity(e, u) {
      var r, s;
      ((this.endIndex = u - 1),
        (s = (r = this.cbs).ontext) === null || s === void 0 || s.call(r, Xt(e)),
        (this.startIndex = u));
    }
    isVoidElement(e) {
      return this.htmlMode && yc.has(e);
    }
    onopentagname(e, u) {
      this.endIndex = u;
      let r = this.getSlice(e, u);
      (this.lowerCaseTagNames && (r = r.toLowerCase()), this.emitOpenTag(r));
    }
    emitOpenTag(e) {
      var u, r, s, i;
      ((this.openTagStart = this.startIndex), (this.tagname = e));
      let n = this.htmlMode && Ec.get(e);
      if (n)
        for (; this.stack.length > 0 && n.has(this.stack[0]); ) {
          let o = this.stack.shift();
          (r = (u = this.cbs).onclosetag) === null || r === void 0 || r.call(u, o, !0);
        }
      (this.isVoidElement(e) ||
        (this.stack.unshift(e),
        this.htmlMode &&
          (Ao.has(e)
            ? this.foreignContext.unshift(!0)
            : lo.has(e) && this.foreignContext.unshift(!1))),
        (i = (s = this.cbs).onopentagname) === null || i === void 0 || i.call(s, e),
        this.cbs.onopentag && (this.attribs = {}));
    }
    endOpenTag(e) {
      var u, r;
      ((this.startIndex = this.openTagStart),
        this.attribs &&
          ((r = (u = this.cbs).onopentag) === null ||
            r === void 0 ||
            r.call(u, this.tagname, this.attribs, e),
          (this.attribs = null)),
        this.cbs.onclosetag &&
          this.isVoidElement(this.tagname) &&
          this.cbs.onclosetag(this.tagname, !0),
        (this.tagname = ""));
    }
    onopentagend(e) {
      ((this.endIndex = e), this.endOpenTag(!1), (this.startIndex = e + 1));
    }
    onclosetag(e, u) {
      var r, s, i, n, o, a, c, d;
      this.endIndex = u;
      let m = this.getSlice(e, u);
      if (
        (this.lowerCaseTagNames && (m = m.toLowerCase()),
        this.htmlMode && (Ao.has(m) || lo.has(m)) && this.foreignContext.shift(),
        this.isVoidElement(m))
      )
        this.htmlMode &&
          m === "br" &&
          ((n = (i = this.cbs).onopentagname) === null || n === void 0 || n.call(i, "br"),
          (a = (o = this.cbs).onopentag) === null || a === void 0 || a.call(o, "br", {}, !0),
          (d = (c = this.cbs).onclosetag) === null || d === void 0 || d.call(c, "br", !1));
      else {
        let x = this.stack.indexOf(m);
        if (x !== -1)
          for (let B = 0; B <= x; B++) {
            let W = this.stack.shift();
            (s = (r = this.cbs).onclosetag) === null || s === void 0 || s.call(r, W, B !== x);
          }
        else this.htmlMode && m === "p" && (this.emitOpenTag("p"), this.closeCurrentTag(!0));
      }
      this.startIndex = u + 1;
    }
    onselfclosingtag(e) {
      ((this.endIndex = e),
        this.recognizeSelfClosing || this.foreignContext[0]
          ? (this.closeCurrentTag(!1), (this.startIndex = e + 1))
          : this.onopentagend(e));
    }
    closeCurrentTag(e) {
      var u, r;
      let s = this.tagname;
      (this.endOpenTag(e),
        this.stack[0] === s &&
          ((r = (u = this.cbs).onclosetag) === null || r === void 0 || r.call(u, s, !e),
          this.stack.shift()));
    }
    onattribname(e, u) {
      this.startIndex = e;
      let r = this.getSlice(e, u);
      this.attribname = this.lowerCaseAttributeNames ? r.toLowerCase() : r;
    }
    onattribdata(e, u) {
      this.attribvalue += this.getSlice(e, u);
    }
    onattribentity(e) {
      this.attribvalue += Xt(e);
    }
    onattribend(e, u) {
      var r, s;
      ((this.endIndex = u),
        (s = (r = this.cbs).onattribute) === null ||
          s === void 0 ||
          s.call(
            r,
            this.attribname,
            this.attribvalue,
            e === me.Double ? '"' : e === me.Single ? "'" : e === me.NoValue ? void 0 : null,
          ),
        this.attribs &&
          !Object.prototype.hasOwnProperty.call(this.attribs, this.attribname) &&
          (this.attribs[this.attribname] = this.attribvalue),
        (this.attribvalue = ""));
    }
    getInstructionName(e) {
      let u = e.search(wc),
        r = u < 0 ? e : e.substr(0, u);
      return (this.lowerCaseTagNames && (r = r.toLowerCase()), r);
    }
    ondeclaration(e, u) {
      this.endIndex = u;
      let r = this.getSlice(e, u);
      if (this.cbs.onprocessinginstruction) {
        let s = this.getInstructionName(r);
        this.cbs.onprocessinginstruction(`!${s}`, `!${r}`);
      }
      this.startIndex = u + 1;
    }
    onprocessinginstruction(e, u) {
      this.endIndex = u;
      let r = this.getSlice(e, u);
      if (this.cbs.onprocessinginstruction) {
        let s = this.getInstructionName(r);
        this.cbs.onprocessinginstruction(`?${s}`, `?${r}`);
      }
      this.startIndex = u + 1;
    }
    oncomment(e, u, r) {
      var s, i, n, o;
      ((this.endIndex = u),
        (i = (s = this.cbs).oncomment) === null ||
          i === void 0 ||
          i.call(s, this.getSlice(e, u - r)),
        (o = (n = this.cbs).oncommentend) === null || o === void 0 || o.call(n),
        (this.startIndex = u + 1));
    }
    oncdata(e, u, r) {
      var s, i, n, o, a, c, d, m, x, B;
      this.endIndex = u;
      let W = this.getSlice(e, u - r);
      (!this.htmlMode || this.options.recognizeCDATA
        ? ((i = (s = this.cbs).oncdatastart) === null || i === void 0 || i.call(s),
          (o = (n = this.cbs).ontext) === null || o === void 0 || o.call(n, W),
          (c = (a = this.cbs).oncdataend) === null || c === void 0 || c.call(a))
        : ((m = (d = this.cbs).oncomment) === null || m === void 0 || m.call(d, `[CDATA[${W}]]`),
          (B = (x = this.cbs).oncommentend) === null || B === void 0 || B.call(x)),
        (this.startIndex = u + 1));
    }
    onend() {
      var e, u;
      if (this.cbs.onclosetag) {
        this.endIndex = this.startIndex;
        for (let r = 0; r < this.stack.length; r++) this.cbs.onclosetag(this.stack[r], !0);
      }
      (u = (e = this.cbs).onend) === null || u === void 0 || u.call(e);
    }
    reset() {
      var e, u, r, s;
      ((u = (e = this.cbs).onreset) === null || u === void 0 || u.call(e),
        this.tokenizer.reset(),
        (this.tagname = ""),
        (this.attribname = ""),
        (this.attribs = null),
        (this.stack.length = 0),
        (this.startIndex = 0),
        (this.endIndex = 0),
        (s = (r = this.cbs).onparserinit) === null || s === void 0 || s.call(r, this),
        (this.buffers.length = 0),
        (this.foreignContext.length = 0),
        this.foreignContext.unshift(!this.htmlMode),
        (this.bufferOffset = 0),
        (this.writeIndex = 0),
        (this.ended = !1));
    }
    parseComplete(e) {
      (this.reset(), this.end(e));
    }
    getSlice(e, u) {
      for (; e - this.bufferOffset >= this.buffers[0].length; ) this.shiftBuffer();
      let r = this.buffers[0].slice(e - this.bufferOffset, u - this.bufferOffset);
      for (; u - this.bufferOffset > this.buffers[0].length; )
        (this.shiftBuffer(), (r += this.buffers[0].slice(0, u - this.bufferOffset)));
      return r;
    }
    shiftBuffer() {
      ((this.bufferOffset += this.buffers[0].length), this.writeIndex--, this.buffers.shift());
    }
    write(e) {
      var u, r;
      if (this.ended) {
        (r = (u = this.cbs).onerror) === null ||
          r === void 0 ||
          r.call(u, new Error(".write() after done!"));
        return;
      }
      (this.buffers.push(e),
        this.tokenizer.running && (this.tokenizer.write(e), this.writeIndex++));
    }
    end(e) {
      var u, r;
      if (this.ended) {
        (r = (u = this.cbs).onerror) === null ||
          r === void 0 ||
          r.call(u, new Error(".end() after done!"));
        return;
      }
      (e && this.write(e), (this.ended = !0), this.tokenizer.end());
    }
    pause() {
      this.tokenizer.pause();
    }
    resume() {
      for (
        this.tokenizer.resume();
        this.tokenizer.running && this.writeIndex < this.buffers.length;
      )
        this.tokenizer.write(this.buffers[this.writeIndex++]);
      this.ended && this.tokenizer.end();
    }
    parseChunk(e) {
      this.write(e);
    }
    done(e) {
      this.end(e);
    }
  };
var Dr = {};
Ii(Dr, {
  CDATA: () => Hi,
  Comment: () => Oi,
  Directive: () => ki,
  Doctype: () => Ki,
  ElementType: () => w,
  Root: () => Mi,
  Script: () => Li,
  Style: () => Gi,
  Tag: () => Qi,
  Text: () => Fi,
  isTag: () => Ri,
});
var w;
(function (t) {
  ((t.Root = "root"),
    (t.Text = "text"),
    (t.Directive = "directive"),
    (t.Comment = "comment"),
    (t.Script = "script"),
    (t.Style = "style"),
    (t.Tag = "tag"),
    (t.CDATA = "cdata"),
    (t.Doctype = "doctype"));
})(w || (w = {}));
function Ri(t) {
  return t.type === w.Tag || t.type === w.Script || t.type === w.Style;
}
var Mi = w.Root,
  Fi = w.Text,
  ki = w.Directive,
  Oi = w.Comment,
  Li = w.Script,
  Gi = w.Style,
  Qi = w.Tag,
  Hi = w.CDATA,
  Ki = w.Doctype;
var vr = class {
    constructor() {
      ((this.parent = null),
        (this.prev = null),
        (this.next = null),
        (this.startIndex = null),
        (this.endIndex = null));
    }
    get parentNode() {
      return this.parent;
    }
    set parentNode(e) {
      this.parent = e;
    }
    get previousSibling() {
      return this.prev;
    }
    set previousSibling(e) {
      this.prev = e;
    }
    get nextSibling() {
      return this.next;
    }
    set nextSibling(e) {
      this.next = e;
    }
    cloneNode(e = !1) {
      return ho(this, e);
    }
  },
  Tu = class extends vr {
    constructor(e) {
      (super(), (this.data = e));
    }
    get nodeValue() {
      return this.data;
    }
    set nodeValue(e) {
      this.data = e;
    }
  },
  tu = class extends Tu {
    constructor() {
      (super(...arguments), (this.type = w.Text));
    }
    get nodeType() {
      return 3;
    }
  },
  Du = class extends Tu {
    constructor() {
      (super(...arguments), (this.type = w.Comment));
    }
    get nodeType() {
      return 8;
    }
  },
  vu = class extends Tu {
    constructor(e, u) {
      (super(u), (this.name = e), (this.type = w.Directive));
    }
    get nodeType() {
      return 1;
    }
  },
  Bu = class extends vr {
    constructor(e) {
      (super(), (this.children = e));
    }
    get firstChild() {
      var e;
      return (e = this.children[0]) !== null && e !== void 0 ? e : null;
    }
    get lastChild() {
      return this.children.length > 0 ? this.children[this.children.length - 1] : null;
    }
    get childNodes() {
      return this.children;
    }
    set childNodes(e) {
      this.children = e;
    }
  },
  Ru = class extends Bu {
    constructor() {
      (super(...arguments), (this.type = w.CDATA));
    }
    get nodeType() {
      return 4;
    }
  },
  uu = class extends Bu {
    constructor() {
      (super(...arguments), (this.type = w.Root));
    }
    get nodeType() {
      return 9;
    }
  },
  Mu = class extends Bu {
    constructor(e, u, r = [], s = e === "script" ? w.Script : e === "style" ? w.Style : w.Tag) {
      (super(r), (this.name = e), (this.attribs = u), (this.type = s));
    }
    get nodeType() {
      return 1;
    }
    get tagName() {
      return this.name;
    }
    set tagName(e) {
      this.name = e;
    }
    get attributes() {
      return Object.keys(this.attribs).map((e) => {
        var u, r;
        return {
          name: e,
          value: this.attribs[e],
          namespace: (u = this["x-attribsNamespace"]) === null || u === void 0 ? void 0 : u[e],
          prefix: (r = this["x-attribsPrefix"]) === null || r === void 0 ? void 0 : r[e],
        };
      });
    }
  };
function V(t) {
  return Ri(t);
}
function ru(t) {
  return t.type === w.CDATA;
}
function Ye(t) {
  return t.type === w.Text;
}
function Fu(t) {
  return t.type === w.Comment;
}
function Ic(t) {
  return t.type === w.Directive;
}
function Wi(t) {
  return t.type === w.Root;
}
function $(t) {
  return Object.prototype.hasOwnProperty.call(t, "children");
}
function ho(t, e = !1) {
  let u;
  if (Ye(t)) u = new tu(t.data);
  else if (Fu(t)) u = new Du(t.data);
  else if (V(t)) {
    let r = e ? Ui(t.children) : [],
      s = new Mu(t.name, { ...t.attribs }, r);
    (r.forEach((i) => (i.parent = s)),
      t.namespace != null && (s.namespace = t.namespace),
      t["x-attribsNamespace"] && (s["x-attribsNamespace"] = { ...t["x-attribsNamespace"] }),
      t["x-attribsPrefix"] && (s["x-attribsPrefix"] = { ...t["x-attribsPrefix"] }),
      (u = s));
  } else if (ru(t)) {
    let r = e ? Ui(t.children) : [],
      s = new Ru(r);
    (r.forEach((i) => (i.parent = s)), (u = s));
  } else if (Wi(t)) {
    let r = e ? Ui(t.children) : [],
      s = new uu(r);
    (r.forEach((i) => (i.parent = s)), t["x-mode"] && (s["x-mode"] = t["x-mode"]), (u = s));
  } else if (Ic(t)) {
    let r = new vu(t.name, t.data);
    (t["x-name"] != null &&
      ((r["x-name"] = t["x-name"]),
      (r["x-publicId"] = t["x-publicId"]),
      (r["x-systemId"] = t["x-systemId"])),
      (u = r));
  } else throw new Error(`Not implemented yet: ${t.type}`);
  return (
    (u.startIndex = t.startIndex),
    (u.endIndex = t.endIndex),
    t.sourceCodeLocation != null && (u.sourceCodeLocation = t.sourceCodeLocation),
    u
  );
}
function Ui(t) {
  let e = t.map((u) => ho(u, !0));
  for (let u = 1; u < e.length; u++) ((e[u].prev = e[u - 1]), (e[u - 1].next = e[u]));
  return e;
}
var fo = { withStartIndices: !1, withEndIndices: !1, xmlMode: !1 },
  st = class {
    constructor(e, u, r) {
      ((this.dom = []),
        (this.root = new uu(this.dom)),
        (this.done = !1),
        (this.tagStack = [this.root]),
        (this.lastNode = null),
        (this.parser = null),
        typeof u == "function" && ((r = u), (u = fo)),
        typeof e == "object" && ((u = e), (e = void 0)),
        (this.callback = e ?? null),
        (this.options = u ?? fo),
        (this.elementCB = r ?? null));
    }
    onparserinit(e) {
      this.parser = e;
    }
    onreset() {
      ((this.dom = []),
        (this.root = new uu(this.dom)),
        (this.done = !1),
        (this.tagStack = [this.root]),
        (this.lastNode = null),
        (this.parser = null));
    }
    onend() {
      this.done || ((this.done = !0), (this.parser = null), this.handleCallback(null));
    }
    onerror(e) {
      this.handleCallback(e);
    }
    onclosetag() {
      this.lastNode = null;
      let e = this.tagStack.pop();
      (this.options.withEndIndices && (e.endIndex = this.parser.endIndex),
        this.elementCB && this.elementCB(e));
    }
    onopentag(e, u) {
      let r = this.options.xmlMode ? w.Tag : void 0,
        s = new Mu(e, u, void 0, r);
      (this.addNode(s), this.tagStack.push(s));
    }
    ontext(e) {
      let { lastNode: u } = this;
      if (u && u.type === w.Text)
        ((u.data += e), this.options.withEndIndices && (u.endIndex = this.parser.endIndex));
      else {
        let r = new tu(e);
        (this.addNode(r), (this.lastNode = r));
      }
    }
    oncomment(e) {
      if (this.lastNode && this.lastNode.type === w.Comment) {
        this.lastNode.data += e;
        return;
      }
      let u = new Du(e);
      (this.addNode(u), (this.lastNode = u));
    }
    oncommentend() {
      this.lastNode = null;
    }
    oncdatastart() {
      let e = new tu(""),
        u = new Ru([e]);
      (this.addNode(u), (e.parent = u), (this.lastNode = e));
    }
    oncdataend() {
      this.lastNode = null;
    }
    onprocessinginstruction(e, u) {
      let r = new vu(e, u);
      this.addNode(r);
    }
    handleCallback(e) {
      if (typeof this.callback == "function") this.callback(e, this.dom);
      else if (e) throw e;
    }
    addNode(e) {
      let u = this.tagStack[this.tagStack.length - 1],
        r = u.children[u.children.length - 1];
      (this.options.withStartIndices && (e.startIndex = this.parser.startIndex),
        this.options.withEndIndices && (e.endIndex = this.parser.endIndex),
        u.children.push(e),
        r && ((e.prev = r), (r.next = e)),
        (e.parent = u),
        (this.lastNode = null));
    }
  };
var iu = {};
Ii(iu, {
  DocumentPosition: () => Ee,
  append: () => eA,
  appendChild: () => $c,
  compareDocumentPosition: () => Oo,
  existsOne: () => Fo,
  filter: () => su,
  find: () => Mo,
  findAll: () => sA,
  findOne: () => Or,
  findOneChild: () => rA,
  getAttributeValue: () => Zc,
  getChildren: () => Bo,
  getElementById: () => aA,
  getElements: () => oA,
  getElementsByClassName: () => cA,
  getElementsByTagName: () => Ft,
  getElementsByTagType: () => AA,
  getFeed: () => Gu,
  getInnerHTML: () => Vc,
  getName: () => _c,
  getOuterHTML: () => vo,
  getParent: () => Ro,
  getSiblings: () => qc,
  getText: () => kr,
  hasAttrib: () => Pc,
  hasChildren: () => $,
  innerText: () => zi,
  isCDATA: () => ru,
  isComment: () => Fu,
  isDocument: () => Wi,
  isTag: () => V,
  isText: () => Ye,
  nextElementSibling: () => Xc,
  prepend: () => uA,
  prependChild: () => tA,
  prevElementSibling: () => jc,
  removeElement: () => Lu,
  removeSubsets: () => lA,
  replaceElement: () => zc,
  testElement: () => nA,
  textContent: () => Ou,
  uniqueSort: () => dA,
});
var po = new Uint16Array(
  '\u1D41<\xD5\u0131\u028A\u049D\u057B\u05D0\u0675\u06DE\u07A2\u07D6\u080F\u0A4A\u0A91\u0DA1\u0E6D\u0F09\u0F26\u10CA\u1228\u12E1\u1415\u149D\u14C3\u14DF\u1525\0\0\0\0\0\0\u156B\u16CD\u198D\u1C12\u1DDD\u1F7E\u2060\u21B0\u228D\u23C0\u23FB\u2442\u2824\u2912\u2D08\u2E48\u2FCE\u3016\u32BA\u3639\u37AC\u38FE\u3A28\u3A71\u3AE0\u3B2E\u0800EMabcfglmnoprstu\\bfms\x7F\x84\x8B\x90\x95\x98\xA6\xB3\xB9\xC8\xCFlig\u803B\xC6\u40C6P\u803B&\u4026cute\u803B\xC1\u40C1reve;\u4102\u0100iyx}rc\u803B\xC2\u40C2;\u4410r;\uC000\u{1D504}rave\u803B\xC0\u40C0pha;\u4391acr;\u4100d;\u6A53\u0100gp\x9D\xA1on;\u4104f;\uC000\u{1D538}plyFunction;\u6061ing\u803B\xC5\u40C5\u0100cs\xBE\xC3r;\uC000\u{1D49C}ign;\u6254ilde\u803B\xC3\u40C3ml\u803B\xC4\u40C4\u0400aceforsu\xE5\xFB\xFE\u0117\u011C\u0122\u0127\u012A\u0100cr\xEA\xF2kslash;\u6216\u0176\xF6\xF8;\u6AE7ed;\u6306y;\u4411\u0180crt\u0105\u010B\u0114ause;\u6235noullis;\u612Ca;\u4392r;\uC000\u{1D505}pf;\uC000\u{1D539}eve;\u42D8c\xF2\u0113mpeq;\u624E\u0700HOacdefhilorsu\u014D\u0151\u0156\u0180\u019E\u01A2\u01B5\u01B7\u01BA\u01DC\u0215\u0273\u0278\u027Ecy;\u4427PY\u803B\xA9\u40A9\u0180cpy\u015D\u0162\u017Aute;\u4106\u0100;i\u0167\u0168\u62D2talDifferentialD;\u6145leys;\u612D\u0200aeio\u0189\u018E\u0194\u0198ron;\u410Cdil\u803B\xC7\u40C7rc;\u4108nint;\u6230ot;\u410A\u0100dn\u01A7\u01ADilla;\u40B8terDot;\u40B7\xF2\u017Fi;\u43A7rcle\u0200DMPT\u01C7\u01CB\u01D1\u01D6ot;\u6299inus;\u6296lus;\u6295imes;\u6297o\u0100cs\u01E2\u01F8kwiseContourIntegral;\u6232eCurly\u0100DQ\u0203\u020FoubleQuote;\u601Duote;\u6019\u0200lnpu\u021E\u0228\u0247\u0255on\u0100;e\u0225\u0226\u6237;\u6A74\u0180git\u022F\u0236\u023Aruent;\u6261nt;\u622FourIntegral;\u622E\u0100fr\u024C\u024E;\u6102oduct;\u6210nterClockwiseContourIntegral;\u6233oss;\u6A2Fcr;\uC000\u{1D49E}p\u0100;C\u0284\u0285\u62D3ap;\u624D\u0580DJSZacefios\u02A0\u02AC\u02B0\u02B4\u02B8\u02CB\u02D7\u02E1\u02E6\u0333\u048D\u0100;o\u0179\u02A5trahd;\u6911cy;\u4402cy;\u4405cy;\u440F\u0180grs\u02BF\u02C4\u02C7ger;\u6021r;\u61A1hv;\u6AE4\u0100ay\u02D0\u02D5ron;\u410E;\u4414l\u0100;t\u02DD\u02DE\u6207a;\u4394r;\uC000\u{1D507}\u0100af\u02EB\u0327\u0100cm\u02F0\u0322ritical\u0200ADGT\u0300\u0306\u0316\u031Ccute;\u40B4o\u0174\u030B\u030D;\u42D9bleAcute;\u42DDrave;\u4060ilde;\u42DCond;\u62C4ferentialD;\u6146\u0470\u033D\0\0\0\u0342\u0354\0\u0405f;\uC000\u{1D53B}\u0180;DE\u0348\u0349\u034D\u40A8ot;\u60DCqual;\u6250ble\u0300CDLRUV\u0363\u0372\u0382\u03CF\u03E2\u03F8ontourIntegra\xEC\u0239o\u0274\u0379\0\0\u037B\xBB\u0349nArrow;\u61D3\u0100eo\u0387\u03A4ft\u0180ART\u0390\u0396\u03A1rrow;\u61D0ightArrow;\u61D4e\xE5\u02CAng\u0100LR\u03AB\u03C4eft\u0100AR\u03B3\u03B9rrow;\u67F8ightArrow;\u67FAightArrow;\u67F9ight\u0100AT\u03D8\u03DErrow;\u61D2ee;\u62A8p\u0241\u03E9\0\0\u03EFrrow;\u61D1ownArrow;\u61D5erticalBar;\u6225n\u0300ABLRTa\u0412\u042A\u0430\u045E\u047F\u037Crrow\u0180;BU\u041D\u041E\u0422\u6193ar;\u6913pArrow;\u61F5reve;\u4311eft\u02D2\u043A\0\u0446\0\u0450ightVector;\u6950eeVector;\u695Eector\u0100;B\u0459\u045A\u61BDar;\u6956ight\u01D4\u0467\0\u0471eeVector;\u695Fector\u0100;B\u047A\u047B\u61C1ar;\u6957ee\u0100;A\u0486\u0487\u62A4rrow;\u61A7\u0100ct\u0492\u0497r;\uC000\u{1D49F}rok;\u4110\u0800NTacdfglmopqstux\u04BD\u04C0\u04C4\u04CB\u04DE\u04E2\u04E7\u04EE\u04F5\u0521\u052F\u0536\u0552\u055D\u0560\u0565G;\u414AH\u803B\xD0\u40D0cute\u803B\xC9\u40C9\u0180aiy\u04D2\u04D7\u04DCron;\u411Arc\u803B\xCA\u40CA;\u442Dot;\u4116r;\uC000\u{1D508}rave\u803B\xC8\u40C8ement;\u6208\u0100ap\u04FA\u04FEcr;\u4112ty\u0253\u0506\0\0\u0512mallSquare;\u65FBerySmallSquare;\u65AB\u0100gp\u0526\u052Aon;\u4118f;\uC000\u{1D53C}silon;\u4395u\u0100ai\u053C\u0549l\u0100;T\u0542\u0543\u6A75ilde;\u6242librium;\u61CC\u0100ci\u0557\u055Ar;\u6130m;\u6A73a;\u4397ml\u803B\xCB\u40CB\u0100ip\u056A\u056Fsts;\u6203onentialE;\u6147\u0280cfios\u0585\u0588\u058D\u05B2\u05CCy;\u4424r;\uC000\u{1D509}lled\u0253\u0597\0\0\u05A3mallSquare;\u65FCerySmallSquare;\u65AA\u0370\u05BA\0\u05BF\0\0\u05C4f;\uC000\u{1D53D}All;\u6200riertrf;\u6131c\xF2\u05CB\u0600JTabcdfgorst\u05E8\u05EC\u05EF\u05FA\u0600\u0612\u0616\u061B\u061D\u0623\u066C\u0672cy;\u4403\u803B>\u403Emma\u0100;d\u05F7\u05F8\u4393;\u43DCreve;\u411E\u0180eiy\u0607\u060C\u0610dil;\u4122rc;\u411C;\u4413ot;\u4120r;\uC000\u{1D50A};\u62D9pf;\uC000\u{1D53E}eater\u0300EFGLST\u0635\u0644\u064E\u0656\u065B\u0666qual\u0100;L\u063E\u063F\u6265ess;\u62DBullEqual;\u6267reater;\u6AA2ess;\u6277lantEqual;\u6A7Eilde;\u6273cr;\uC000\u{1D4A2};\u626B\u0400Aacfiosu\u0685\u068B\u0696\u069B\u069E\u06AA\u06BE\u06CARDcy;\u442A\u0100ct\u0690\u0694ek;\u42C7;\u405Eirc;\u4124r;\u610ClbertSpace;\u610B\u01F0\u06AF\0\u06B2f;\u610DizontalLine;\u6500\u0100ct\u06C3\u06C5\xF2\u06A9rok;\u4126mp\u0144\u06D0\u06D8ownHum\xF0\u012Fqual;\u624F\u0700EJOacdfgmnostu\u06FA\u06FE\u0703\u0707\u070E\u071A\u071E\u0721\u0728\u0744\u0778\u078B\u078F\u0795cy;\u4415lig;\u4132cy;\u4401cute\u803B\xCD\u40CD\u0100iy\u0713\u0718rc\u803B\xCE\u40CE;\u4418ot;\u4130r;\u6111rave\u803B\xCC\u40CC\u0180;ap\u0720\u072F\u073F\u0100cg\u0734\u0737r;\u412AinaryI;\u6148lie\xF3\u03DD\u01F4\u0749\0\u0762\u0100;e\u074D\u074E\u622C\u0100gr\u0753\u0758ral;\u622Bsection;\u62C2isible\u0100CT\u076C\u0772omma;\u6063imes;\u6062\u0180gpt\u077F\u0783\u0788on;\u412Ef;\uC000\u{1D540}a;\u4399cr;\u6110ilde;\u4128\u01EB\u079A\0\u079Ecy;\u4406l\u803B\xCF\u40CF\u0280cfosu\u07AC\u07B7\u07BC\u07C2\u07D0\u0100iy\u07B1\u07B5rc;\u4134;\u4419r;\uC000\u{1D50D}pf;\uC000\u{1D541}\u01E3\u07C7\0\u07CCr;\uC000\u{1D4A5}rcy;\u4408kcy;\u4404\u0380HJacfos\u07E4\u07E8\u07EC\u07F1\u07FD\u0802\u0808cy;\u4425cy;\u440Cppa;\u439A\u0100ey\u07F6\u07FBdil;\u4136;\u441Ar;\uC000\u{1D50E}pf;\uC000\u{1D542}cr;\uC000\u{1D4A6}\u0580JTaceflmost\u0825\u0829\u082C\u0850\u0863\u09B3\u09B8\u09C7\u09CD\u0A37\u0A47cy;\u4409\u803B<\u403C\u0280cmnpr\u0837\u083C\u0841\u0844\u084Dute;\u4139bda;\u439Bg;\u67EAlacetrf;\u6112r;\u619E\u0180aey\u0857\u085C\u0861ron;\u413Ddil;\u413B;\u441B\u0100fs\u0868\u0970t\u0500ACDFRTUVar\u087E\u08A9\u08B1\u08E0\u08E6\u08FC\u092F\u095B\u0390\u096A\u0100nr\u0883\u088FgleBracket;\u67E8row\u0180;BR\u0899\u089A\u089E\u6190ar;\u61E4ightArrow;\u61C6eiling;\u6308o\u01F5\u08B7\0\u08C3bleBracket;\u67E6n\u01D4\u08C8\0\u08D2eeVector;\u6961ector\u0100;B\u08DB\u08DC\u61C3ar;\u6959loor;\u630Aight\u0100AV\u08EF\u08F5rrow;\u6194ector;\u694E\u0100er\u0901\u0917e\u0180;AV\u0909\u090A\u0910\u62A3rrow;\u61A4ector;\u695Aiangle\u0180;BE\u0924\u0925\u0929\u62B2ar;\u69CFqual;\u62B4p\u0180DTV\u0937\u0942\u094CownVector;\u6951eeVector;\u6960ector\u0100;B\u0956\u0957\u61BFar;\u6958ector\u0100;B\u0965\u0966\u61BCar;\u6952ight\xE1\u039Cs\u0300EFGLST\u097E\u098B\u0995\u099D\u09A2\u09ADqualGreater;\u62DAullEqual;\u6266reater;\u6276ess;\u6AA1lantEqual;\u6A7Dilde;\u6272r;\uC000\u{1D50F}\u0100;e\u09BD\u09BE\u62D8ftarrow;\u61DAidot;\u413F\u0180npw\u09D4\u0A16\u0A1Bg\u0200LRlr\u09DE\u09F7\u0A02\u0A10eft\u0100AR\u09E6\u09ECrrow;\u67F5ightArrow;\u67F7ightArrow;\u67F6eft\u0100ar\u03B3\u0A0Aight\xE1\u03BFight\xE1\u03CAf;\uC000\u{1D543}er\u0100LR\u0A22\u0A2CeftArrow;\u6199ightArrow;\u6198\u0180cht\u0A3E\u0A40\u0A42\xF2\u084C;\u61B0rok;\u4141;\u626A\u0400acefiosu\u0A5A\u0A5D\u0A60\u0A77\u0A7C\u0A85\u0A8B\u0A8Ep;\u6905y;\u441C\u0100dl\u0A65\u0A6FiumSpace;\u605Flintrf;\u6133r;\uC000\u{1D510}nusPlus;\u6213pf;\uC000\u{1D544}c\xF2\u0A76;\u439C\u0480Jacefostu\u0AA3\u0AA7\u0AAD\u0AC0\u0B14\u0B19\u0D91\u0D97\u0D9Ecy;\u440Acute;\u4143\u0180aey\u0AB4\u0AB9\u0ABEron;\u4147dil;\u4145;\u441D\u0180gsw\u0AC7\u0AF0\u0B0Eative\u0180MTV\u0AD3\u0ADF\u0AE8ediumSpace;\u600Bhi\u0100cn\u0AE6\u0AD8\xEB\u0AD9eryThi\xEE\u0AD9ted\u0100GL\u0AF8\u0B06reaterGreate\xF2\u0673essLes\xF3\u0A48Line;\u400Ar;\uC000\u{1D511}\u0200Bnpt\u0B22\u0B28\u0B37\u0B3Areak;\u6060BreakingSpace;\u40A0f;\u6115\u0680;CDEGHLNPRSTV\u0B55\u0B56\u0B6A\u0B7C\u0BA1\u0BEB\u0C04\u0C5E\u0C84\u0CA6\u0CD8\u0D61\u0D85\u6AEC\u0100ou\u0B5B\u0B64ngruent;\u6262pCap;\u626DoubleVerticalBar;\u6226\u0180lqx\u0B83\u0B8A\u0B9Bement;\u6209ual\u0100;T\u0B92\u0B93\u6260ilde;\uC000\u2242\u0338ists;\u6204reater\u0380;EFGLST\u0BB6\u0BB7\u0BBD\u0BC9\u0BD3\u0BD8\u0BE5\u626Fqual;\u6271ullEqual;\uC000\u2267\u0338reater;\uC000\u226B\u0338ess;\u6279lantEqual;\uC000\u2A7E\u0338ilde;\u6275ump\u0144\u0BF2\u0BFDownHump;\uC000\u224E\u0338qual;\uC000\u224F\u0338e\u0100fs\u0C0A\u0C27tTriangle\u0180;BE\u0C1A\u0C1B\u0C21\u62EAar;\uC000\u29CF\u0338qual;\u62ECs\u0300;EGLST\u0C35\u0C36\u0C3C\u0C44\u0C4B\u0C58\u626Equal;\u6270reater;\u6278ess;\uC000\u226A\u0338lantEqual;\uC000\u2A7D\u0338ilde;\u6274ested\u0100GL\u0C68\u0C79reaterGreater;\uC000\u2AA2\u0338essLess;\uC000\u2AA1\u0338recedes\u0180;ES\u0C92\u0C93\u0C9B\u6280qual;\uC000\u2AAF\u0338lantEqual;\u62E0\u0100ei\u0CAB\u0CB9verseElement;\u620CghtTriangle\u0180;BE\u0CCB\u0CCC\u0CD2\u62EBar;\uC000\u29D0\u0338qual;\u62ED\u0100qu\u0CDD\u0D0CuareSu\u0100bp\u0CE8\u0CF9set\u0100;E\u0CF0\u0CF3\uC000\u228F\u0338qual;\u62E2erset\u0100;E\u0D03\u0D06\uC000\u2290\u0338qual;\u62E3\u0180bcp\u0D13\u0D24\u0D4Eset\u0100;E\u0D1B\u0D1E\uC000\u2282\u20D2qual;\u6288ceeds\u0200;EST\u0D32\u0D33\u0D3B\u0D46\u6281qual;\uC000\u2AB0\u0338lantEqual;\u62E1ilde;\uC000\u227F\u0338erset\u0100;E\u0D58\u0D5B\uC000\u2283\u20D2qual;\u6289ilde\u0200;EFT\u0D6E\u0D6F\u0D75\u0D7F\u6241qual;\u6244ullEqual;\u6247ilde;\u6249erticalBar;\u6224cr;\uC000\u{1D4A9}ilde\u803B\xD1\u40D1;\u439D\u0700Eacdfgmoprstuv\u0DBD\u0DC2\u0DC9\u0DD5\u0DDB\u0DE0\u0DE7\u0DFC\u0E02\u0E20\u0E22\u0E32\u0E3F\u0E44lig;\u4152cute\u803B\xD3\u40D3\u0100iy\u0DCE\u0DD3rc\u803B\xD4\u40D4;\u441Eblac;\u4150r;\uC000\u{1D512}rave\u803B\xD2\u40D2\u0180aei\u0DEE\u0DF2\u0DF6cr;\u414Cga;\u43A9cron;\u439Fpf;\uC000\u{1D546}enCurly\u0100DQ\u0E0E\u0E1AoubleQuote;\u601Cuote;\u6018;\u6A54\u0100cl\u0E27\u0E2Cr;\uC000\u{1D4AA}ash\u803B\xD8\u40D8i\u016C\u0E37\u0E3Cde\u803B\xD5\u40D5es;\u6A37ml\u803B\xD6\u40D6er\u0100BP\u0E4B\u0E60\u0100ar\u0E50\u0E53r;\u603Eac\u0100ek\u0E5A\u0E5C;\u63DEet;\u63B4arenthesis;\u63DC\u0480acfhilors\u0E7F\u0E87\u0E8A\u0E8F\u0E92\u0E94\u0E9D\u0EB0\u0EFCrtialD;\u6202y;\u441Fr;\uC000\u{1D513}i;\u43A6;\u43A0usMinus;\u40B1\u0100ip\u0EA2\u0EADncareplan\xE5\u069Df;\u6119\u0200;eio\u0EB9\u0EBA\u0EE0\u0EE4\u6ABBcedes\u0200;EST\u0EC8\u0EC9\u0ECF\u0EDA\u627Aqual;\u6AAFlantEqual;\u627Cilde;\u627Eme;\u6033\u0100dp\u0EE9\u0EEEuct;\u620Fortion\u0100;a\u0225\u0EF9l;\u621D\u0100ci\u0F01\u0F06r;\uC000\u{1D4AB};\u43A8\u0200Ufos\u0F11\u0F16\u0F1B\u0F1FOT\u803B"\u4022r;\uC000\u{1D514}pf;\u611Acr;\uC000\u{1D4AC}\u0600BEacefhiorsu\u0F3E\u0F43\u0F47\u0F60\u0F73\u0FA7\u0FAA\u0FAD\u1096\u10A9\u10B4\u10BEarr;\u6910G\u803B\xAE\u40AE\u0180cnr\u0F4E\u0F53\u0F56ute;\u4154g;\u67EBr\u0100;t\u0F5C\u0F5D\u61A0l;\u6916\u0180aey\u0F67\u0F6C\u0F71ron;\u4158dil;\u4156;\u4420\u0100;v\u0F78\u0F79\u611Cerse\u0100EU\u0F82\u0F99\u0100lq\u0F87\u0F8Eement;\u620Builibrium;\u61CBpEquilibrium;\u696Fr\xBB\u0F79o;\u43A1ght\u0400ACDFTUVa\u0FC1\u0FEB\u0FF3\u1022\u1028\u105B\u1087\u03D8\u0100nr\u0FC6\u0FD2gleBracket;\u67E9row\u0180;BL\u0FDC\u0FDD\u0FE1\u6192ar;\u61E5eftArrow;\u61C4eiling;\u6309o\u01F5\u0FF9\0\u1005bleBracket;\u67E7n\u01D4\u100A\0\u1014eeVector;\u695Dector\u0100;B\u101D\u101E\u61C2ar;\u6955loor;\u630B\u0100er\u102D\u1043e\u0180;AV\u1035\u1036\u103C\u62A2rrow;\u61A6ector;\u695Biangle\u0180;BE\u1050\u1051\u1055\u62B3ar;\u69D0qual;\u62B5p\u0180DTV\u1063\u106E\u1078ownVector;\u694FeeVector;\u695Cector\u0100;B\u1082\u1083\u61BEar;\u6954ector\u0100;B\u1091\u1092\u61C0ar;\u6953\u0100pu\u109B\u109Ef;\u611DndImplies;\u6970ightarrow;\u61DB\u0100ch\u10B9\u10BCr;\u611B;\u61B1leDelayed;\u69F4\u0680HOacfhimoqstu\u10E4\u10F1\u10F7\u10FD\u1119\u111E\u1151\u1156\u1161\u1167\u11B5\u11BB\u11BF\u0100Cc\u10E9\u10EEHcy;\u4429y;\u4428FTcy;\u442Ccute;\u415A\u0280;aeiy\u1108\u1109\u110E\u1113\u1117\u6ABCron;\u4160dil;\u415Erc;\u415C;\u4421r;\uC000\u{1D516}ort\u0200DLRU\u112A\u1134\u113E\u1149ownArrow\xBB\u041EeftArrow\xBB\u089AightArrow\xBB\u0FDDpArrow;\u6191gma;\u43A3allCircle;\u6218pf;\uC000\u{1D54A}\u0272\u116D\0\0\u1170t;\u621Aare\u0200;ISU\u117B\u117C\u1189\u11AF\u65A1ntersection;\u6293u\u0100bp\u118F\u119Eset\u0100;E\u1197\u1198\u628Fqual;\u6291erset\u0100;E\u11A8\u11A9\u6290qual;\u6292nion;\u6294cr;\uC000\u{1D4AE}ar;\u62C6\u0200bcmp\u11C8\u11DB\u1209\u120B\u0100;s\u11CD\u11CE\u62D0et\u0100;E\u11CD\u11D5qual;\u6286\u0100ch\u11E0\u1205eeds\u0200;EST\u11ED\u11EE\u11F4\u11FF\u627Bqual;\u6AB0lantEqual;\u627Dilde;\u627FTh\xE1\u0F8C;\u6211\u0180;es\u1212\u1213\u1223\u62D1rset\u0100;E\u121C\u121D\u6283qual;\u6287et\xBB\u1213\u0580HRSacfhiors\u123E\u1244\u1249\u1255\u125E\u1271\u1276\u129F\u12C2\u12C8\u12D1ORN\u803B\xDE\u40DEADE;\u6122\u0100Hc\u124E\u1252cy;\u440By;\u4426\u0100bu\u125A\u125C;\u4009;\u43A4\u0180aey\u1265\u126A\u126Fron;\u4164dil;\u4162;\u4422r;\uC000\u{1D517}\u0100ei\u127B\u1289\u01F2\u1280\0\u1287efore;\u6234a;\u4398\u0100cn\u128E\u1298kSpace;\uC000\u205F\u200ASpace;\u6009lde\u0200;EFT\u12AB\u12AC\u12B2\u12BC\u623Cqual;\u6243ullEqual;\u6245ilde;\u6248pf;\uC000\u{1D54B}ipleDot;\u60DB\u0100ct\u12D6\u12DBr;\uC000\u{1D4AF}rok;\u4166\u0AE1\u12F7\u130E\u131A\u1326\0\u132C\u1331\0\0\0\0\0\u1338\u133D\u1377\u1385\0\u13FF\u1404\u140A\u1410\u0100cr\u12FB\u1301ute\u803B\xDA\u40DAr\u0100;o\u1307\u1308\u619Fcir;\u6949r\u01E3\u1313\0\u1316y;\u440Eve;\u416C\u0100iy\u131E\u1323rc\u803B\xDB\u40DB;\u4423blac;\u4170r;\uC000\u{1D518}rave\u803B\xD9\u40D9acr;\u416A\u0100di\u1341\u1369er\u0100BP\u1348\u135D\u0100ar\u134D\u1350r;\u405Fac\u0100ek\u1357\u1359;\u63DFet;\u63B5arenthesis;\u63DDon\u0100;P\u1370\u1371\u62C3lus;\u628E\u0100gp\u137B\u137Fon;\u4172f;\uC000\u{1D54C}\u0400ADETadps\u1395\u13AE\u13B8\u13C4\u03E8\u13D2\u13D7\u13F3rrow\u0180;BD\u1150\u13A0\u13A4ar;\u6912ownArrow;\u61C5ownArrow;\u6195quilibrium;\u696Eee\u0100;A\u13CB\u13CC\u62A5rrow;\u61A5own\xE1\u03F3er\u0100LR\u13DE\u13E8eftArrow;\u6196ightArrow;\u6197i\u0100;l\u13F9\u13FA\u43D2on;\u43A5ing;\u416Ecr;\uC000\u{1D4B0}ilde;\u4168ml\u803B\xDC\u40DC\u0480Dbcdefosv\u1427\u142C\u1430\u1433\u143E\u1485\u148A\u1490\u1496ash;\u62ABar;\u6AEBy;\u4412ash\u0100;l\u143B\u143C\u62A9;\u6AE6\u0100er\u1443\u1445;\u62C1\u0180bty\u144C\u1450\u147Aar;\u6016\u0100;i\u144F\u1455cal\u0200BLST\u1461\u1465\u146A\u1474ar;\u6223ine;\u407Ceparator;\u6758ilde;\u6240ThinSpace;\u600Ar;\uC000\u{1D519}pf;\uC000\u{1D54D}cr;\uC000\u{1D4B1}dash;\u62AA\u0280cefos\u14A7\u14AC\u14B1\u14B6\u14BCirc;\u4174dge;\u62C0r;\uC000\u{1D51A}pf;\uC000\u{1D54E}cr;\uC000\u{1D4B2}\u0200fios\u14CB\u14D0\u14D2\u14D8r;\uC000\u{1D51B};\u439Epf;\uC000\u{1D54F}cr;\uC000\u{1D4B3}\u0480AIUacfosu\u14F1\u14F5\u14F9\u14FD\u1504\u150F\u1514\u151A\u1520cy;\u442Fcy;\u4407cy;\u442Ecute\u803B\xDD\u40DD\u0100iy\u1509\u150Drc;\u4176;\u442Br;\uC000\u{1D51C}pf;\uC000\u{1D550}cr;\uC000\u{1D4B4}ml;\u4178\u0400Hacdefos\u1535\u1539\u153F\u154B\u154F\u155D\u1560\u1564cy;\u4416cute;\u4179\u0100ay\u1544\u1549ron;\u417D;\u4417ot;\u417B\u01F2\u1554\0\u155BoWidt\xE8\u0AD9a;\u4396r;\u6128pf;\u6124cr;\uC000\u{1D4B5}\u0BE1\u1583\u158A\u1590\0\u15B0\u15B6\u15BF\0\0\0\0\u15C6\u15DB\u15EB\u165F\u166D\0\u1695\u169B\u16B2\u16B9\0\u16BEcute\u803B\xE1\u40E1reve;\u4103\u0300;Ediuy\u159C\u159D\u15A1\u15A3\u15A8\u15AD\u623E;\uC000\u223E\u0333;\u623Frc\u803B\xE2\u40E2te\u80BB\xB4\u0306;\u4430lig\u803B\xE6\u40E6\u0100;r\xB2\u15BA;\uC000\u{1D51E}rave\u803B\xE0\u40E0\u0100ep\u15CA\u15D6\u0100fp\u15CF\u15D4sym;\u6135\xE8\u15D3ha;\u43B1\u0100ap\u15DFc\u0100cl\u15E4\u15E7r;\u4101g;\u6A3F\u0264\u15F0\0\0\u160A\u0280;adsv\u15FA\u15FB\u15FF\u1601\u1607\u6227nd;\u6A55;\u6A5Clope;\u6A58;\u6A5A\u0380;elmrsz\u1618\u1619\u161B\u161E\u163F\u164F\u1659\u6220;\u69A4e\xBB\u1619sd\u0100;a\u1625\u1626\u6221\u0461\u1630\u1632\u1634\u1636\u1638\u163A\u163C\u163E;\u69A8;\u69A9;\u69AA;\u69AB;\u69AC;\u69AD;\u69AE;\u69AFt\u0100;v\u1645\u1646\u621Fb\u0100;d\u164C\u164D\u62BE;\u699D\u0100pt\u1654\u1657h;\u6222\xBB\xB9arr;\u637C\u0100gp\u1663\u1667on;\u4105f;\uC000\u{1D552}\u0380;Eaeiop\u12C1\u167B\u167D\u1682\u1684\u1687\u168A;\u6A70cir;\u6A6F;\u624Ad;\u624Bs;\u4027rox\u0100;e\u12C1\u1692\xF1\u1683ing\u803B\xE5\u40E5\u0180cty\u16A1\u16A6\u16A8r;\uC000\u{1D4B6};\u402Amp\u0100;e\u12C1\u16AF\xF1\u0288ilde\u803B\xE3\u40E3ml\u803B\xE4\u40E4\u0100ci\u16C2\u16C8onin\xF4\u0272nt;\u6A11\u0800Nabcdefiklnoprsu\u16ED\u16F1\u1730\u173C\u1743\u1748\u1778\u177D\u17E0\u17E6\u1839\u1850\u170D\u193D\u1948\u1970ot;\u6AED\u0100cr\u16F6\u171Ek\u0200ceps\u1700\u1705\u170D\u1713ong;\u624Cpsilon;\u43F6rime;\u6035im\u0100;e\u171A\u171B\u623Dq;\u62CD\u0176\u1722\u1726ee;\u62BDed\u0100;g\u172C\u172D\u6305e\xBB\u172Drk\u0100;t\u135C\u1737brk;\u63B6\u0100oy\u1701\u1741;\u4431quo;\u601E\u0280cmprt\u1753\u175B\u1761\u1764\u1768aus\u0100;e\u010A\u0109ptyv;\u69B0s\xE9\u170Cno\xF5\u0113\u0180ahw\u176F\u1771\u1773;\u43B2;\u6136een;\u626Cr;\uC000\u{1D51F}g\u0380costuvw\u178D\u179D\u17B3\u17C1\u17D5\u17DB\u17DE\u0180aiu\u1794\u1796\u179A\xF0\u0760rc;\u65EFp\xBB\u1371\u0180dpt\u17A4\u17A8\u17ADot;\u6A00lus;\u6A01imes;\u6A02\u0271\u17B9\0\0\u17BEcup;\u6A06ar;\u6605riangle\u0100du\u17CD\u17D2own;\u65BDp;\u65B3plus;\u6A04e\xE5\u1444\xE5\u14ADarow;\u690D\u0180ako\u17ED\u1826\u1835\u0100cn\u17F2\u1823k\u0180lst\u17FA\u05AB\u1802ozenge;\u69EBriangle\u0200;dlr\u1812\u1813\u1818\u181D\u65B4own;\u65BEeft;\u65C2ight;\u65B8k;\u6423\u01B1\u182B\0\u1833\u01B2\u182F\0\u1831;\u6592;\u65914;\u6593ck;\u6588\u0100eo\u183E\u184D\u0100;q\u1843\u1846\uC000=\u20E5uiv;\uC000\u2261\u20E5t;\u6310\u0200ptwx\u1859\u185E\u1867\u186Cf;\uC000\u{1D553}\u0100;t\u13CB\u1863om\xBB\u13CCtie;\u62C8\u0600DHUVbdhmptuv\u1885\u1896\u18AA\u18BB\u18D7\u18DB\u18EC\u18FF\u1905\u190A\u1910\u1921\u0200LRlr\u188E\u1890\u1892\u1894;\u6557;\u6554;\u6556;\u6553\u0280;DUdu\u18A1\u18A2\u18A4\u18A6\u18A8\u6550;\u6566;\u6569;\u6564;\u6567\u0200LRlr\u18B3\u18B5\u18B7\u18B9;\u655D;\u655A;\u655C;\u6559\u0380;HLRhlr\u18CA\u18CB\u18CD\u18CF\u18D1\u18D3\u18D5\u6551;\u656C;\u6563;\u6560;\u656B;\u6562;\u655Fox;\u69C9\u0200LRlr\u18E4\u18E6\u18E8\u18EA;\u6555;\u6552;\u6510;\u650C\u0280;DUdu\u06BD\u18F7\u18F9\u18FB\u18FD;\u6565;\u6568;\u652C;\u6534inus;\u629Flus;\u629Eimes;\u62A0\u0200LRlr\u1919\u191B\u191D\u191F;\u655B;\u6558;\u6518;\u6514\u0380;HLRhlr\u1930\u1931\u1933\u1935\u1937\u1939\u193B\u6502;\u656A;\u6561;\u655E;\u653C;\u6524;\u651C\u0100ev\u0123\u1942bar\u803B\xA6\u40A6\u0200ceio\u1951\u1956\u195A\u1960r;\uC000\u{1D4B7}mi;\u604Fm\u0100;e\u171A\u171Cl\u0180;bh\u1968\u1969\u196B\u405C;\u69C5sub;\u67C8\u016C\u1974\u197El\u0100;e\u1979\u197A\u6022t\xBB\u197Ap\u0180;Ee\u012F\u1985\u1987;\u6AAE\u0100;q\u06DC\u06DB\u0CE1\u19A7\0\u19E8\u1A11\u1A15\u1A32\0\u1A37\u1A50\0\0\u1AB4\0\0\u1AC1\0\0\u1B21\u1B2E\u1B4D\u1B52\0\u1BFD\0\u1C0C\u0180cpr\u19AD\u19B2\u19DDute;\u4107\u0300;abcds\u19BF\u19C0\u19C4\u19CA\u19D5\u19D9\u6229nd;\u6A44rcup;\u6A49\u0100au\u19CF\u19D2p;\u6A4Bp;\u6A47ot;\u6A40;\uC000\u2229\uFE00\u0100eo\u19E2\u19E5t;\u6041\xEE\u0693\u0200aeiu\u19F0\u19FB\u1A01\u1A05\u01F0\u19F5\0\u19F8s;\u6A4Don;\u410Ddil\u803B\xE7\u40E7rc;\u4109ps\u0100;s\u1A0C\u1A0D\u6A4Cm;\u6A50ot;\u410B\u0180dmn\u1A1B\u1A20\u1A26il\u80BB\xB8\u01ADptyv;\u69B2t\u8100\xA2;e\u1A2D\u1A2E\u40A2r\xE4\u01B2r;\uC000\u{1D520}\u0180cei\u1A3D\u1A40\u1A4Dy;\u4447ck\u0100;m\u1A47\u1A48\u6713ark\xBB\u1A48;\u43C7r\u0380;Ecefms\u1A5F\u1A60\u1A62\u1A6B\u1AA4\u1AAA\u1AAE\u65CB;\u69C3\u0180;el\u1A69\u1A6A\u1A6D\u42C6q;\u6257e\u0261\u1A74\0\0\u1A88rrow\u0100lr\u1A7C\u1A81eft;\u61BAight;\u61BB\u0280RSacd\u1A92\u1A94\u1A96\u1A9A\u1A9F\xBB\u0F47;\u64C8st;\u629Birc;\u629Aash;\u629Dnint;\u6A10id;\u6AEFcir;\u69C2ubs\u0100;u\u1ABB\u1ABC\u6663it\xBB\u1ABC\u02EC\u1AC7\u1AD4\u1AFA\0\u1B0Aon\u0100;e\u1ACD\u1ACE\u403A\u0100;q\xC7\xC6\u026D\u1AD9\0\0\u1AE2a\u0100;t\u1ADE\u1ADF\u402C;\u4040\u0180;fl\u1AE8\u1AE9\u1AEB\u6201\xEE\u1160e\u0100mx\u1AF1\u1AF6ent\xBB\u1AE9e\xF3\u024D\u01E7\u1AFE\0\u1B07\u0100;d\u12BB\u1B02ot;\u6A6Dn\xF4\u0246\u0180fry\u1B10\u1B14\u1B17;\uC000\u{1D554}o\xE4\u0254\u8100\xA9;s\u0155\u1B1Dr;\u6117\u0100ao\u1B25\u1B29rr;\u61B5ss;\u6717\u0100cu\u1B32\u1B37r;\uC000\u{1D4B8}\u0100bp\u1B3C\u1B44\u0100;e\u1B41\u1B42\u6ACF;\u6AD1\u0100;e\u1B49\u1B4A\u6AD0;\u6AD2dot;\u62EF\u0380delprvw\u1B60\u1B6C\u1B77\u1B82\u1BAC\u1BD4\u1BF9arr\u0100lr\u1B68\u1B6A;\u6938;\u6935\u0270\u1B72\0\0\u1B75r;\u62DEc;\u62DFarr\u0100;p\u1B7F\u1B80\u61B6;\u693D\u0300;bcdos\u1B8F\u1B90\u1B96\u1BA1\u1BA5\u1BA8\u622Arcap;\u6A48\u0100au\u1B9B\u1B9Ep;\u6A46p;\u6A4Aot;\u628Dr;\u6A45;\uC000\u222A\uFE00\u0200alrv\u1BB5\u1BBF\u1BDE\u1BE3rr\u0100;m\u1BBC\u1BBD\u61B7;\u693Cy\u0180evw\u1BC7\u1BD4\u1BD8q\u0270\u1BCE\0\0\u1BD2re\xE3\u1B73u\xE3\u1B75ee;\u62CEedge;\u62CFen\u803B\xA4\u40A4earrow\u0100lr\u1BEE\u1BF3eft\xBB\u1B80ight\xBB\u1BBDe\xE4\u1BDD\u0100ci\u1C01\u1C07onin\xF4\u01F7nt;\u6231lcty;\u632D\u0980AHabcdefhijlorstuwz\u1C38\u1C3B\u1C3F\u1C5D\u1C69\u1C75\u1C8A\u1C9E\u1CAC\u1CB7\u1CFB\u1CFF\u1D0D\u1D7B\u1D91\u1DAB\u1DBB\u1DC6\u1DCDr\xF2\u0381ar;\u6965\u0200glrs\u1C48\u1C4D\u1C52\u1C54ger;\u6020eth;\u6138\xF2\u1133h\u0100;v\u1C5A\u1C5B\u6010\xBB\u090A\u016B\u1C61\u1C67arow;\u690Fa\xE3\u0315\u0100ay\u1C6E\u1C73ron;\u410F;\u4434\u0180;ao\u0332\u1C7C\u1C84\u0100gr\u02BF\u1C81r;\u61CAtseq;\u6A77\u0180glm\u1C91\u1C94\u1C98\u803B\xB0\u40B0ta;\u43B4ptyv;\u69B1\u0100ir\u1CA3\u1CA8sht;\u697F;\uC000\u{1D521}ar\u0100lr\u1CB3\u1CB5\xBB\u08DC\xBB\u101E\u0280aegsv\u1CC2\u0378\u1CD6\u1CDC\u1CE0m\u0180;os\u0326\u1CCA\u1CD4nd\u0100;s\u0326\u1CD1uit;\u6666amma;\u43DDin;\u62F2\u0180;io\u1CE7\u1CE8\u1CF8\u40F7de\u8100\xF7;o\u1CE7\u1CF0ntimes;\u62C7n\xF8\u1CF7cy;\u4452c\u026F\u1D06\0\0\u1D0Arn;\u631Eop;\u630D\u0280lptuw\u1D18\u1D1D\u1D22\u1D49\u1D55lar;\u4024f;\uC000\u{1D555}\u0280;emps\u030B\u1D2D\u1D37\u1D3D\u1D42q\u0100;d\u0352\u1D33ot;\u6251inus;\u6238lus;\u6214quare;\u62A1blebarwedg\xE5\xFAn\u0180adh\u112E\u1D5D\u1D67ownarrow\xF3\u1C83arpoon\u0100lr\u1D72\u1D76ef\xF4\u1CB4igh\xF4\u1CB6\u0162\u1D7F\u1D85karo\xF7\u0F42\u026F\u1D8A\0\0\u1D8Ern;\u631Fop;\u630C\u0180cot\u1D98\u1DA3\u1DA6\u0100ry\u1D9D\u1DA1;\uC000\u{1D4B9};\u4455l;\u69F6rok;\u4111\u0100dr\u1DB0\u1DB4ot;\u62F1i\u0100;f\u1DBA\u1816\u65BF\u0100ah\u1DC0\u1DC3r\xF2\u0429a\xF2\u0FA6angle;\u69A6\u0100ci\u1DD2\u1DD5y;\u445Fgrarr;\u67FF\u0900Dacdefglmnopqrstux\u1E01\u1E09\u1E19\u1E38\u0578\u1E3C\u1E49\u1E61\u1E7E\u1EA5\u1EAF\u1EBD\u1EE1\u1F2A\u1F37\u1F44\u1F4E\u1F5A\u0100Do\u1E06\u1D34o\xF4\u1C89\u0100cs\u1E0E\u1E14ute\u803B\xE9\u40E9ter;\u6A6E\u0200aioy\u1E22\u1E27\u1E31\u1E36ron;\u411Br\u0100;c\u1E2D\u1E2E\u6256\u803B\xEA\u40EAlon;\u6255;\u444Dot;\u4117\u0100Dr\u1E41\u1E45ot;\u6252;\uC000\u{1D522}\u0180;rs\u1E50\u1E51\u1E57\u6A9Aave\u803B\xE8\u40E8\u0100;d\u1E5C\u1E5D\u6A96ot;\u6A98\u0200;ils\u1E6A\u1E6B\u1E72\u1E74\u6A99nters;\u63E7;\u6113\u0100;d\u1E79\u1E7A\u6A95ot;\u6A97\u0180aps\u1E85\u1E89\u1E97cr;\u4113ty\u0180;sv\u1E92\u1E93\u1E95\u6205et\xBB\u1E93p\u01001;\u1E9D\u1EA4\u0133\u1EA1\u1EA3;\u6004;\u6005\u6003\u0100gs\u1EAA\u1EAC;\u414Bp;\u6002\u0100gp\u1EB4\u1EB8on;\u4119f;\uC000\u{1D556}\u0180als\u1EC4\u1ECE\u1ED2r\u0100;s\u1ECA\u1ECB\u62D5l;\u69E3us;\u6A71i\u0180;lv\u1EDA\u1EDB\u1EDF\u43B5on\xBB\u1EDB;\u43F5\u0200csuv\u1EEA\u1EF3\u1F0B\u1F23\u0100io\u1EEF\u1E31rc\xBB\u1E2E\u0269\u1EF9\0\0\u1EFB\xED\u0548ant\u0100gl\u1F02\u1F06tr\xBB\u1E5Dess\xBB\u1E7A\u0180aei\u1F12\u1F16\u1F1Als;\u403Dst;\u625Fv\u0100;D\u0235\u1F20D;\u6A78parsl;\u69E5\u0100Da\u1F2F\u1F33ot;\u6253rr;\u6971\u0180cdi\u1F3E\u1F41\u1EF8r;\u612Fo\xF4\u0352\u0100ah\u1F49\u1F4B;\u43B7\u803B\xF0\u40F0\u0100mr\u1F53\u1F57l\u803B\xEB\u40EBo;\u60AC\u0180cip\u1F61\u1F64\u1F67l;\u4021s\xF4\u056E\u0100eo\u1F6C\u1F74ctatio\xEE\u0559nential\xE5\u0579\u09E1\u1F92\0\u1F9E\0\u1FA1\u1FA7\0\0\u1FC6\u1FCC\0\u1FD3\0\u1FE6\u1FEA\u2000\0\u2008\u205Allingdotse\xF1\u1E44y;\u4444male;\u6640\u0180ilr\u1FAD\u1FB3\u1FC1lig;\u8000\uFB03\u0269\u1FB9\0\0\u1FBDg;\u8000\uFB00ig;\u8000\uFB04;\uC000\u{1D523}lig;\u8000\uFB01lig;\uC000fj\u0180alt\u1FD9\u1FDC\u1FE1t;\u666Dig;\u8000\uFB02ns;\u65B1of;\u4192\u01F0\u1FEE\0\u1FF3f;\uC000\u{1D557}\u0100ak\u05BF\u1FF7\u0100;v\u1FFC\u1FFD\u62D4;\u6AD9artint;\u6A0D\u0100ao\u200C\u2055\u0100cs\u2011\u2052\u03B1\u201A\u2030\u2038\u2045\u2048\0\u2050\u03B2\u2022\u2025\u2027\u202A\u202C\0\u202E\u803B\xBD\u40BD;\u6153\u803B\xBC\u40BC;\u6155;\u6159;\u615B\u01B3\u2034\0\u2036;\u6154;\u6156\u02B4\u203E\u2041\0\0\u2043\u803B\xBE\u40BE;\u6157;\u615C5;\u6158\u01B6\u204C\0\u204E;\u615A;\u615D8;\u615El;\u6044wn;\u6322cr;\uC000\u{1D4BB}\u0880Eabcdefgijlnorstv\u2082\u2089\u209F\u20A5\u20B0\u20B4\u20F0\u20F5\u20FA\u20FF\u2103\u2112\u2138\u0317\u213E\u2152\u219E\u0100;l\u064D\u2087;\u6A8C\u0180cmp\u2090\u2095\u209Dute;\u41F5ma\u0100;d\u209C\u1CDA\u43B3;\u6A86reve;\u411F\u0100iy\u20AA\u20AErc;\u411D;\u4433ot;\u4121\u0200;lqs\u063E\u0642\u20BD\u20C9\u0180;qs\u063E\u064C\u20C4lan\xF4\u0665\u0200;cdl\u0665\u20D2\u20D5\u20E5c;\u6AA9ot\u0100;o\u20DC\u20DD\u6A80\u0100;l\u20E2\u20E3\u6A82;\u6A84\u0100;e\u20EA\u20ED\uC000\u22DB\uFE00s;\u6A94r;\uC000\u{1D524}\u0100;g\u0673\u061Bmel;\u6137cy;\u4453\u0200;Eaj\u065A\u210C\u210E\u2110;\u6A92;\u6AA5;\u6AA4\u0200Eaes\u211B\u211D\u2129\u2134;\u6269p\u0100;p\u2123\u2124\u6A8Arox\xBB\u2124\u0100;q\u212E\u212F\u6A88\u0100;q\u212E\u211Bim;\u62E7pf;\uC000\u{1D558}\u0100ci\u2143\u2146r;\u610Am\u0180;el\u066B\u214E\u2150;\u6A8E;\u6A90\u8300>;cdlqr\u05EE\u2160\u216A\u216E\u2173\u2179\u0100ci\u2165\u2167;\u6AA7r;\u6A7Aot;\u62D7Par;\u6995uest;\u6A7C\u0280adels\u2184\u216A\u2190\u0656\u219B\u01F0\u2189\0\u218Epro\xF8\u209Er;\u6978q\u0100lq\u063F\u2196les\xF3\u2088i\xED\u066B\u0100en\u21A3\u21ADrtneqq;\uC000\u2269\uFE00\xC5\u21AA\u0500Aabcefkosy\u21C4\u21C7\u21F1\u21F5\u21FA\u2218\u221D\u222F\u2268\u227Dr\xF2\u03A0\u0200ilmr\u21D0\u21D4\u21D7\u21DBrs\xF0\u1484f\xBB\u2024il\xF4\u06A9\u0100dr\u21E0\u21E4cy;\u444A\u0180;cw\u08F4\u21EB\u21EFir;\u6948;\u61ADar;\u610Firc;\u4125\u0180alr\u2201\u220E\u2213rts\u0100;u\u2209\u220A\u6665it\xBB\u220Alip;\u6026con;\u62B9r;\uC000\u{1D525}s\u0100ew\u2223\u2229arow;\u6925arow;\u6926\u0280amopr\u223A\u223E\u2243\u225E\u2263rr;\u61FFtht;\u623Bk\u0100lr\u2249\u2253eftarrow;\u61A9ightarrow;\u61AAf;\uC000\u{1D559}bar;\u6015\u0180clt\u226F\u2274\u2278r;\uC000\u{1D4BD}as\xE8\u21F4rok;\u4127\u0100bp\u2282\u2287ull;\u6043hen\xBB\u1C5B\u0AE1\u22A3\0\u22AA\0\u22B8\u22C5\u22CE\0\u22D5\u22F3\0\0\u22F8\u2322\u2367\u2362\u237F\0\u2386\u23AA\u23B4cute\u803B\xED\u40ED\u0180;iy\u0771\u22B0\u22B5rc\u803B\xEE\u40EE;\u4438\u0100cx\u22BC\u22BFy;\u4435cl\u803B\xA1\u40A1\u0100fr\u039F\u22C9;\uC000\u{1D526}rave\u803B\xEC\u40EC\u0200;ino\u073E\u22DD\u22E9\u22EE\u0100in\u22E2\u22E6nt;\u6A0Ct;\u622Dfin;\u69DCta;\u6129lig;\u4133\u0180aop\u22FE\u231A\u231D\u0180cgt\u2305\u2308\u2317r;\u412B\u0180elp\u071F\u230F\u2313in\xE5\u078Ear\xF4\u0720h;\u4131f;\u62B7ed;\u41B5\u0280;cfot\u04F4\u232C\u2331\u233D\u2341are;\u6105in\u0100;t\u2338\u2339\u621Eie;\u69DDdo\xF4\u2319\u0280;celp\u0757\u234C\u2350\u235B\u2361al;\u62BA\u0100gr\u2355\u2359er\xF3\u1563\xE3\u234Darhk;\u6A17rod;\u6A3C\u0200cgpt\u236F\u2372\u2376\u237By;\u4451on;\u412Ff;\uC000\u{1D55A}a;\u43B9uest\u803B\xBF\u40BF\u0100ci\u238A\u238Fr;\uC000\u{1D4BE}n\u0280;Edsv\u04F4\u239B\u239D\u23A1\u04F3;\u62F9ot;\u62F5\u0100;v\u23A6\u23A7\u62F4;\u62F3\u0100;i\u0777\u23AElde;\u4129\u01EB\u23B8\0\u23BCcy;\u4456l\u803B\xEF\u40EF\u0300cfmosu\u23CC\u23D7\u23DC\u23E1\u23E7\u23F5\u0100iy\u23D1\u23D5rc;\u4135;\u4439r;\uC000\u{1D527}ath;\u4237pf;\uC000\u{1D55B}\u01E3\u23EC\0\u23F1r;\uC000\u{1D4BF}rcy;\u4458kcy;\u4454\u0400acfghjos\u240B\u2416\u2422\u2427\u242D\u2431\u2435\u243Bppa\u0100;v\u2413\u2414\u43BA;\u43F0\u0100ey\u241B\u2420dil;\u4137;\u443Ar;\uC000\u{1D528}reen;\u4138cy;\u4445cy;\u445Cpf;\uC000\u{1D55C}cr;\uC000\u{1D4C0}\u0B80ABEHabcdefghjlmnoprstuv\u2470\u2481\u2486\u248D\u2491\u250E\u253D\u255A\u2580\u264E\u265E\u2665\u2679\u267D\u269A\u26B2\u26D8\u275D\u2768\u278B\u27C0\u2801\u2812\u0180art\u2477\u247A\u247Cr\xF2\u09C6\xF2\u0395ail;\u691Barr;\u690E\u0100;g\u0994\u248B;\u6A8Bar;\u6962\u0963\u24A5\0\u24AA\0\u24B1\0\0\0\0\0\u24B5\u24BA\0\u24C6\u24C8\u24CD\0\u24F9ute;\u413Amptyv;\u69B4ra\xEE\u084Cbda;\u43BBg\u0180;dl\u088E\u24C1\u24C3;\u6991\xE5\u088E;\u6A85uo\u803B\xAB\u40ABr\u0400;bfhlpst\u0899\u24DE\u24E6\u24E9\u24EB\u24EE\u24F1\u24F5\u0100;f\u089D\u24E3s;\u691Fs;\u691D\xEB\u2252p;\u61ABl;\u6939im;\u6973l;\u61A2\u0180;ae\u24FF\u2500\u2504\u6AABil;\u6919\u0100;s\u2509\u250A\u6AAD;\uC000\u2AAD\uFE00\u0180abr\u2515\u2519\u251Drr;\u690Crk;\u6772\u0100ak\u2522\u252Cc\u0100ek\u2528\u252A;\u407B;\u405B\u0100es\u2531\u2533;\u698Bl\u0100du\u2539\u253B;\u698F;\u698D\u0200aeuy\u2546\u254B\u2556\u2558ron;\u413E\u0100di\u2550\u2554il;\u413C\xEC\u08B0\xE2\u2529;\u443B\u0200cqrs\u2563\u2566\u256D\u257Da;\u6936uo\u0100;r\u0E19\u1746\u0100du\u2572\u2577har;\u6967shar;\u694Bh;\u61B2\u0280;fgqs\u258B\u258C\u0989\u25F3\u25FF\u6264t\u0280ahlrt\u2598\u25A4\u25B7\u25C2\u25E8rrow\u0100;t\u0899\u25A1a\xE9\u24F6arpoon\u0100du\u25AF\u25B4own\xBB\u045Ap\xBB\u0966eftarrows;\u61C7ight\u0180ahs\u25CD\u25D6\u25DErrow\u0100;s\u08F4\u08A7arpoon\xF3\u0F98quigarro\xF7\u21F0hreetimes;\u62CB\u0180;qs\u258B\u0993\u25FAlan\xF4\u09AC\u0280;cdgs\u09AC\u260A\u260D\u261D\u2628c;\u6AA8ot\u0100;o\u2614\u2615\u6A7F\u0100;r\u261A\u261B\u6A81;\u6A83\u0100;e\u2622\u2625\uC000\u22DA\uFE00s;\u6A93\u0280adegs\u2633\u2639\u263D\u2649\u264Bppro\xF8\u24C6ot;\u62D6q\u0100gq\u2643\u2645\xF4\u0989gt\xF2\u248C\xF4\u099Bi\xED\u09B2\u0180ilr\u2655\u08E1\u265Asht;\u697C;\uC000\u{1D529}\u0100;E\u099C\u2663;\u6A91\u0161\u2669\u2676r\u0100du\u25B2\u266E\u0100;l\u0965\u2673;\u696Alk;\u6584cy;\u4459\u0280;acht\u0A48\u2688\u268B\u2691\u2696r\xF2\u25C1orne\xF2\u1D08ard;\u696Bri;\u65FA\u0100io\u269F\u26A4dot;\u4140ust\u0100;a\u26AC\u26AD\u63B0che\xBB\u26AD\u0200Eaes\u26BB\u26BD\u26C9\u26D4;\u6268p\u0100;p\u26C3\u26C4\u6A89rox\xBB\u26C4\u0100;q\u26CE\u26CF\u6A87\u0100;q\u26CE\u26BBim;\u62E6\u0400abnoptwz\u26E9\u26F4\u26F7\u271A\u272F\u2741\u2747\u2750\u0100nr\u26EE\u26F1g;\u67ECr;\u61FDr\xEB\u08C1g\u0180lmr\u26FF\u270D\u2714eft\u0100ar\u09E6\u2707ight\xE1\u09F2apsto;\u67FCight\xE1\u09FDparrow\u0100lr\u2725\u2729ef\xF4\u24EDight;\u61AC\u0180afl\u2736\u2739\u273Dr;\u6985;\uC000\u{1D55D}us;\u6A2Dimes;\u6A34\u0161\u274B\u274Fst;\u6217\xE1\u134E\u0180;ef\u2757\u2758\u1800\u65CAnge\xBB\u2758ar\u0100;l\u2764\u2765\u4028t;\u6993\u0280achmt\u2773\u2776\u277C\u2785\u2787r\xF2\u08A8orne\xF2\u1D8Car\u0100;d\u0F98\u2783;\u696D;\u600Eri;\u62BF\u0300achiqt\u2798\u279D\u0A40\u27A2\u27AE\u27BBquo;\u6039r;\uC000\u{1D4C1}m\u0180;eg\u09B2\u27AA\u27AC;\u6A8D;\u6A8F\u0100bu\u252A\u27B3o\u0100;r\u0E1F\u27B9;\u601Arok;\u4142\u8400<;cdhilqr\u082B\u27D2\u2639\u27DC\u27E0\u27E5\u27EA\u27F0\u0100ci\u27D7\u27D9;\u6AA6r;\u6A79re\xE5\u25F2mes;\u62C9arr;\u6976uest;\u6A7B\u0100Pi\u27F5\u27F9ar;\u6996\u0180;ef\u2800\u092D\u181B\u65C3r\u0100du\u2807\u280Dshar;\u694Ahar;\u6966\u0100en\u2817\u2821rtneqq;\uC000\u2268\uFE00\xC5\u281E\u0700Dacdefhilnopsu\u2840\u2845\u2882\u288E\u2893\u28A0\u28A5\u28A8\u28DA\u28E2\u28E4\u0A83\u28F3\u2902Dot;\u623A\u0200clpr\u284E\u2852\u2863\u287Dr\u803B\xAF\u40AF\u0100et\u2857\u2859;\u6642\u0100;e\u285E\u285F\u6720se\xBB\u285F\u0100;s\u103B\u2868to\u0200;dlu\u103B\u2873\u2877\u287Bow\xEE\u048Cef\xF4\u090F\xF0\u13D1ker;\u65AE\u0100oy\u2887\u288Cmma;\u6A29;\u443Cash;\u6014asuredangle\xBB\u1626r;\uC000\u{1D52A}o;\u6127\u0180cdn\u28AF\u28B4\u28C9ro\u803B\xB5\u40B5\u0200;acd\u1464\u28BD\u28C0\u28C4s\xF4\u16A7ir;\u6AF0ot\u80BB\xB7\u01B5us\u0180;bd\u28D2\u1903\u28D3\u6212\u0100;u\u1D3C\u28D8;\u6A2A\u0163\u28DE\u28E1p;\u6ADB\xF2\u2212\xF0\u0A81\u0100dp\u28E9\u28EEels;\u62A7f;\uC000\u{1D55E}\u0100ct\u28F8\u28FDr;\uC000\u{1D4C2}pos\xBB\u159D\u0180;lm\u2909\u290A\u290D\u43BCtimap;\u62B8\u0C00GLRVabcdefghijlmoprstuvw\u2942\u2953\u297E\u2989\u2998\u29DA\u29E9\u2A15\u2A1A\u2A58\u2A5D\u2A83\u2A95\u2AA4\u2AA8\u2B04\u2B07\u2B44\u2B7F\u2BAE\u2C34\u2C67\u2C7C\u2CE9\u0100gt\u2947\u294B;\uC000\u22D9\u0338\u0100;v\u2950\u0BCF\uC000\u226B\u20D2\u0180elt\u295A\u2972\u2976ft\u0100ar\u2961\u2967rrow;\u61CDightarrow;\u61CE;\uC000\u22D8\u0338\u0100;v\u297B\u0C47\uC000\u226A\u20D2ightarrow;\u61CF\u0100Dd\u298E\u2993ash;\u62AFash;\u62AE\u0280bcnpt\u29A3\u29A7\u29AC\u29B1\u29CCla\xBB\u02DEute;\u4144g;\uC000\u2220\u20D2\u0280;Eiop\u0D84\u29BC\u29C0\u29C5\u29C8;\uC000\u2A70\u0338d;\uC000\u224B\u0338s;\u4149ro\xF8\u0D84ur\u0100;a\u29D3\u29D4\u666El\u0100;s\u29D3\u0B38\u01F3\u29DF\0\u29E3p\u80BB\xA0\u0B37mp\u0100;e\u0BF9\u0C00\u0280aeouy\u29F4\u29FE\u2A03\u2A10\u2A13\u01F0\u29F9\0\u29FB;\u6A43on;\u4148dil;\u4146ng\u0100;d\u0D7E\u2A0Aot;\uC000\u2A6D\u0338p;\u6A42;\u443Dash;\u6013\u0380;Aadqsx\u0B92\u2A29\u2A2D\u2A3B\u2A41\u2A45\u2A50rr;\u61D7r\u0100hr\u2A33\u2A36k;\u6924\u0100;o\u13F2\u13F0ot;\uC000\u2250\u0338ui\xF6\u0B63\u0100ei\u2A4A\u2A4Ear;\u6928\xED\u0B98ist\u0100;s\u0BA0\u0B9Fr;\uC000\u{1D52B}\u0200Eest\u0BC5\u2A66\u2A79\u2A7C\u0180;qs\u0BBC\u2A6D\u0BE1\u0180;qs\u0BBC\u0BC5\u2A74lan\xF4\u0BE2i\xED\u0BEA\u0100;r\u0BB6\u2A81\xBB\u0BB7\u0180Aap\u2A8A\u2A8D\u2A91r\xF2\u2971rr;\u61AEar;\u6AF2\u0180;sv\u0F8D\u2A9C\u0F8C\u0100;d\u2AA1\u2AA2\u62FC;\u62FAcy;\u445A\u0380AEadest\u2AB7\u2ABA\u2ABE\u2AC2\u2AC5\u2AF6\u2AF9r\xF2\u2966;\uC000\u2266\u0338rr;\u619Ar;\u6025\u0200;fqs\u0C3B\u2ACE\u2AE3\u2AEFt\u0100ar\u2AD4\u2AD9rro\xF7\u2AC1ightarro\xF7\u2A90\u0180;qs\u0C3B\u2ABA\u2AEAlan\xF4\u0C55\u0100;s\u0C55\u2AF4\xBB\u0C36i\xED\u0C5D\u0100;r\u0C35\u2AFEi\u0100;e\u0C1A\u0C25i\xE4\u0D90\u0100pt\u2B0C\u2B11f;\uC000\u{1D55F}\u8180\xAC;in\u2B19\u2B1A\u2B36\u40ACn\u0200;Edv\u0B89\u2B24\u2B28\u2B2E;\uC000\u22F9\u0338ot;\uC000\u22F5\u0338\u01E1\u0B89\u2B33\u2B35;\u62F7;\u62F6i\u0100;v\u0CB8\u2B3C\u01E1\u0CB8\u2B41\u2B43;\u62FE;\u62FD\u0180aor\u2B4B\u2B63\u2B69r\u0200;ast\u0B7B\u2B55\u2B5A\u2B5Flle\xEC\u0B7Bl;\uC000\u2AFD\u20E5;\uC000\u2202\u0338lint;\u6A14\u0180;ce\u0C92\u2B70\u2B73u\xE5\u0CA5\u0100;c\u0C98\u2B78\u0100;e\u0C92\u2B7D\xF1\u0C98\u0200Aait\u2B88\u2B8B\u2B9D\u2BA7r\xF2\u2988rr\u0180;cw\u2B94\u2B95\u2B99\u619B;\uC000\u2933\u0338;\uC000\u219D\u0338ghtarrow\xBB\u2B95ri\u0100;e\u0CCB\u0CD6\u0380chimpqu\u2BBD\u2BCD\u2BD9\u2B04\u0B78\u2BE4\u2BEF\u0200;cer\u0D32\u2BC6\u0D37\u2BC9u\xE5\u0D45;\uC000\u{1D4C3}ort\u026D\u2B05\0\0\u2BD6ar\xE1\u2B56m\u0100;e\u0D6E\u2BDF\u0100;q\u0D74\u0D73su\u0100bp\u2BEB\u2BED\xE5\u0CF8\xE5\u0D0B\u0180bcp\u2BF6\u2C11\u2C19\u0200;Ees\u2BFF\u2C00\u0D22\u2C04\u6284;\uC000\u2AC5\u0338et\u0100;e\u0D1B\u2C0Bq\u0100;q\u0D23\u2C00c\u0100;e\u0D32\u2C17\xF1\u0D38\u0200;Ees\u2C22\u2C23\u0D5F\u2C27\u6285;\uC000\u2AC6\u0338et\u0100;e\u0D58\u2C2Eq\u0100;q\u0D60\u2C23\u0200gilr\u2C3D\u2C3F\u2C45\u2C47\xEC\u0BD7lde\u803B\xF1\u40F1\xE7\u0C43iangle\u0100lr\u2C52\u2C5Ceft\u0100;e\u0C1A\u2C5A\xF1\u0C26ight\u0100;e\u0CCB\u2C65\xF1\u0CD7\u0100;m\u2C6C\u2C6D\u43BD\u0180;es\u2C74\u2C75\u2C79\u4023ro;\u6116p;\u6007\u0480DHadgilrs\u2C8F\u2C94\u2C99\u2C9E\u2CA3\u2CB0\u2CB6\u2CD3\u2CE3ash;\u62ADarr;\u6904p;\uC000\u224D\u20D2ash;\u62AC\u0100et\u2CA8\u2CAC;\uC000\u2265\u20D2;\uC000>\u20D2nfin;\u69DE\u0180Aet\u2CBD\u2CC1\u2CC5rr;\u6902;\uC000\u2264\u20D2\u0100;r\u2CCA\u2CCD\uC000<\u20D2ie;\uC000\u22B4\u20D2\u0100At\u2CD8\u2CDCrr;\u6903rie;\uC000\u22B5\u20D2im;\uC000\u223C\u20D2\u0180Aan\u2CF0\u2CF4\u2D02rr;\u61D6r\u0100hr\u2CFA\u2CFDk;\u6923\u0100;o\u13E7\u13E5ear;\u6927\u1253\u1A95\0\0\0\0\0\0\0\0\0\0\0\0\0\u2D2D\0\u2D38\u2D48\u2D60\u2D65\u2D72\u2D84\u1B07\0\0\u2D8D\u2DAB\0\u2DC8\u2DCE\0\u2DDC\u2E19\u2E2B\u2E3E\u2E43\u0100cs\u2D31\u1A97ute\u803B\xF3\u40F3\u0100iy\u2D3C\u2D45r\u0100;c\u1A9E\u2D42\u803B\xF4\u40F4;\u443E\u0280abios\u1AA0\u2D52\u2D57\u01C8\u2D5Alac;\u4151v;\u6A38old;\u69BClig;\u4153\u0100cr\u2D69\u2D6Dir;\u69BF;\uC000\u{1D52C}\u036F\u2D79\0\0\u2D7C\0\u2D82n;\u42DBave\u803B\xF2\u40F2;\u69C1\u0100bm\u2D88\u0DF4ar;\u69B5\u0200acit\u2D95\u2D98\u2DA5\u2DA8r\xF2\u1A80\u0100ir\u2D9D\u2DA0r;\u69BEoss;\u69BBn\xE5\u0E52;\u69C0\u0180aei\u2DB1\u2DB5\u2DB9cr;\u414Dga;\u43C9\u0180cdn\u2DC0\u2DC5\u01CDron;\u43BF;\u69B6pf;\uC000\u{1D560}\u0180ael\u2DD4\u2DD7\u01D2r;\u69B7rp;\u69B9\u0380;adiosv\u2DEA\u2DEB\u2DEE\u2E08\u2E0D\u2E10\u2E16\u6228r\xF2\u1A86\u0200;efm\u2DF7\u2DF8\u2E02\u2E05\u6A5Dr\u0100;o\u2DFE\u2DFF\u6134f\xBB\u2DFF\u803B\xAA\u40AA\u803B\xBA\u40BAgof;\u62B6r;\u6A56lope;\u6A57;\u6A5B\u0180clo\u2E1F\u2E21\u2E27\xF2\u2E01ash\u803B\xF8\u40F8l;\u6298i\u016C\u2E2F\u2E34de\u803B\xF5\u40F5es\u0100;a\u01DB\u2E3As;\u6A36ml\u803B\xF6\u40F6bar;\u633D\u0AE1\u2E5E\0\u2E7D\0\u2E80\u2E9D\0\u2EA2\u2EB9\0\0\u2ECB\u0E9C\0\u2F13\0\0\u2F2B\u2FBC\0\u2FC8r\u0200;ast\u0403\u2E67\u2E72\u0E85\u8100\xB6;l\u2E6D\u2E6E\u40B6le\xEC\u0403\u0269\u2E78\0\0\u2E7Bm;\u6AF3;\u6AFDy;\u443Fr\u0280cimpt\u2E8B\u2E8F\u2E93\u1865\u2E97nt;\u4025od;\u402Eil;\u6030enk;\u6031r;\uC000\u{1D52D}\u0180imo\u2EA8\u2EB0\u2EB4\u0100;v\u2EAD\u2EAE\u43C6;\u43D5ma\xF4\u0A76ne;\u660E\u0180;tv\u2EBF\u2EC0\u2EC8\u43C0chfork\xBB\u1FFD;\u43D6\u0100au\u2ECF\u2EDFn\u0100ck\u2ED5\u2EDDk\u0100;h\u21F4\u2EDB;\u610E\xF6\u21F4s\u0480;abcdemst\u2EF3\u2EF4\u1908\u2EF9\u2EFD\u2F04\u2F06\u2F0A\u2F0E\u402Bcir;\u6A23ir;\u6A22\u0100ou\u1D40\u2F02;\u6A25;\u6A72n\u80BB\xB1\u0E9Dim;\u6A26wo;\u6A27\u0180ipu\u2F19\u2F20\u2F25ntint;\u6A15f;\uC000\u{1D561}nd\u803B\xA3\u40A3\u0500;Eaceinosu\u0EC8\u2F3F\u2F41\u2F44\u2F47\u2F81\u2F89\u2F92\u2F7E\u2FB6;\u6AB3p;\u6AB7u\xE5\u0ED9\u0100;c\u0ECE\u2F4C\u0300;acens\u0EC8\u2F59\u2F5F\u2F66\u2F68\u2F7Eppro\xF8\u2F43urlye\xF1\u0ED9\xF1\u0ECE\u0180aes\u2F6F\u2F76\u2F7Approx;\u6AB9qq;\u6AB5im;\u62E8i\xED\u0EDFme\u0100;s\u2F88\u0EAE\u6032\u0180Eas\u2F78\u2F90\u2F7A\xF0\u2F75\u0180dfp\u0EEC\u2F99\u2FAF\u0180als\u2FA0\u2FA5\u2FAAlar;\u632Eine;\u6312urf;\u6313\u0100;t\u0EFB\u2FB4\xEF\u0EFBrel;\u62B0\u0100ci\u2FC0\u2FC5r;\uC000\u{1D4C5};\u43C8ncsp;\u6008\u0300fiopsu\u2FDA\u22E2\u2FDF\u2FE5\u2FEB\u2FF1r;\uC000\u{1D52E}pf;\uC000\u{1D562}rime;\u6057cr;\uC000\u{1D4C6}\u0180aeo\u2FF8\u3009\u3013t\u0100ei\u2FFE\u3005rnion\xF3\u06B0nt;\u6A16st\u0100;e\u3010\u3011\u403F\xF1\u1F19\xF4\u0F14\u0A80ABHabcdefhilmnoprstux\u3040\u3051\u3055\u3059\u30E0\u310E\u312B\u3147\u3162\u3172\u318E\u3206\u3215\u3224\u3229\u3258\u326E\u3272\u3290\u32B0\u32B7\u0180art\u3047\u304A\u304Cr\xF2\u10B3\xF2\u03DDail;\u691Car\xF2\u1C65ar;\u6964\u0380cdenqrt\u3068\u3075\u3078\u307F\u308F\u3094\u30CC\u0100eu\u306D\u3071;\uC000\u223D\u0331te;\u4155i\xE3\u116Emptyv;\u69B3g\u0200;del\u0FD1\u3089\u308B\u308D;\u6992;\u69A5\xE5\u0FD1uo\u803B\xBB\u40BBr\u0580;abcfhlpstw\u0FDC\u30AC\u30AF\u30B7\u30B9\u30BC\u30BE\u30C0\u30C3\u30C7\u30CAp;\u6975\u0100;f\u0FE0\u30B4s;\u6920;\u6933s;\u691E\xEB\u225D\xF0\u272El;\u6945im;\u6974l;\u61A3;\u619D\u0100ai\u30D1\u30D5il;\u691Ao\u0100;n\u30DB\u30DC\u6236al\xF3\u0F1E\u0180abr\u30E7\u30EA\u30EEr\xF2\u17E5rk;\u6773\u0100ak\u30F3\u30FDc\u0100ek\u30F9\u30FB;\u407D;\u405D\u0100es\u3102\u3104;\u698Cl\u0100du\u310A\u310C;\u698E;\u6990\u0200aeuy\u3117\u311C\u3127\u3129ron;\u4159\u0100di\u3121\u3125il;\u4157\xEC\u0FF2\xE2\u30FA;\u4440\u0200clqs\u3134\u3137\u313D\u3144a;\u6937dhar;\u6969uo\u0100;r\u020E\u020Dh;\u61B3\u0180acg\u314E\u315F\u0F44l\u0200;ips\u0F78\u3158\u315B\u109Cn\xE5\u10BBar\xF4\u0FA9t;\u65AD\u0180ilr\u3169\u1023\u316Esht;\u697D;\uC000\u{1D52F}\u0100ao\u3177\u3186r\u0100du\u317D\u317F\xBB\u047B\u0100;l\u1091\u3184;\u696C\u0100;v\u318B\u318C\u43C1;\u43F1\u0180gns\u3195\u31F9\u31FCht\u0300ahlrst\u31A4\u31B0\u31C2\u31D8\u31E4\u31EErrow\u0100;t\u0FDC\u31ADa\xE9\u30C8arpoon\u0100du\u31BB\u31BFow\xEE\u317Ep\xBB\u1092eft\u0100ah\u31CA\u31D0rrow\xF3\u0FEAarpoon\xF3\u0551ightarrows;\u61C9quigarro\xF7\u30CBhreetimes;\u62CCg;\u42DAingdotse\xF1\u1F32\u0180ahm\u320D\u3210\u3213r\xF2\u0FEAa\xF2\u0551;\u600Foust\u0100;a\u321E\u321F\u63B1che\xBB\u321Fmid;\u6AEE\u0200abpt\u3232\u323D\u3240\u3252\u0100nr\u3237\u323Ag;\u67EDr;\u61FEr\xEB\u1003\u0180afl\u3247\u324A\u324Er;\u6986;\uC000\u{1D563}us;\u6A2Eimes;\u6A35\u0100ap\u325D\u3267r\u0100;g\u3263\u3264\u4029t;\u6994olint;\u6A12ar\xF2\u31E3\u0200achq\u327B\u3280\u10BC\u3285quo;\u603Ar;\uC000\u{1D4C7}\u0100bu\u30FB\u328Ao\u0100;r\u0214\u0213\u0180hir\u3297\u329B\u32A0re\xE5\u31F8mes;\u62CAi\u0200;efl\u32AA\u1059\u1821\u32AB\u65B9tri;\u69CEluhar;\u6968;\u611E\u0D61\u32D5\u32DB\u32DF\u332C\u3338\u3371\0\u337A\u33A4\0\0\u33EC\u33F0\0\u3428\u3448\u345A\u34AD\u34B1\u34CA\u34F1\0\u3616\0\0\u3633cute;\u415Bqu\xEF\u27BA\u0500;Eaceinpsy\u11ED\u32F3\u32F5\u32FF\u3302\u330B\u330F\u331F\u3326\u3329;\u6AB4\u01F0\u32FA\0\u32FC;\u6AB8on;\u4161u\xE5\u11FE\u0100;d\u11F3\u3307il;\u415Frc;\u415D\u0180Eas\u3316\u3318\u331B;\u6AB6p;\u6ABAim;\u62E9olint;\u6A13i\xED\u1204;\u4441ot\u0180;be\u3334\u1D47\u3335\u62C5;\u6A66\u0380Aacmstx\u3346\u334A\u3357\u335B\u335E\u3363\u336Drr;\u61D8r\u0100hr\u3350\u3352\xEB\u2228\u0100;o\u0A36\u0A34t\u803B\xA7\u40A7i;\u403Bwar;\u6929m\u0100in\u3369\xF0nu\xF3\xF1t;\u6736r\u0100;o\u3376\u2055\uC000\u{1D530}\u0200acoy\u3382\u3386\u3391\u33A0rp;\u666F\u0100hy\u338B\u338Fcy;\u4449;\u4448rt\u026D\u3399\0\0\u339Ci\xE4\u1464ara\xEC\u2E6F\u803B\xAD\u40AD\u0100gm\u33A8\u33B4ma\u0180;fv\u33B1\u33B2\u33B2\u43C3;\u43C2\u0400;deglnpr\u12AB\u33C5\u33C9\u33CE\u33D6\u33DE\u33E1\u33E6ot;\u6A6A\u0100;q\u12B1\u12B0\u0100;E\u33D3\u33D4\u6A9E;\u6AA0\u0100;E\u33DB\u33DC\u6A9D;\u6A9Fe;\u6246lus;\u6A24arr;\u6972ar\xF2\u113D\u0200aeit\u33F8\u3408\u340F\u3417\u0100ls\u33FD\u3404lsetm\xE9\u336Ahp;\u6A33parsl;\u69E4\u0100dl\u1463\u3414e;\u6323\u0100;e\u341C\u341D\u6AAA\u0100;s\u3422\u3423\u6AAC;\uC000\u2AAC\uFE00\u0180flp\u342E\u3433\u3442tcy;\u444C\u0100;b\u3438\u3439\u402F\u0100;a\u343E\u343F\u69C4r;\u633Ff;\uC000\u{1D564}a\u0100dr\u344D\u0402es\u0100;u\u3454\u3455\u6660it\xBB\u3455\u0180csu\u3460\u3479\u349F\u0100au\u3465\u346Fp\u0100;s\u1188\u346B;\uC000\u2293\uFE00p\u0100;s\u11B4\u3475;\uC000\u2294\uFE00u\u0100bp\u347F\u348F\u0180;es\u1197\u119C\u3486et\u0100;e\u1197\u348D\xF1\u119D\u0180;es\u11A8\u11AD\u3496et\u0100;e\u11A8\u349D\xF1\u11AE\u0180;af\u117B\u34A6\u05B0r\u0165\u34AB\u05B1\xBB\u117Car\xF2\u1148\u0200cemt\u34B9\u34BE\u34C2\u34C5r;\uC000\u{1D4C8}tm\xEE\xF1i\xEC\u3415ar\xE6\u11BE\u0100ar\u34CE\u34D5r\u0100;f\u34D4\u17BF\u6606\u0100an\u34DA\u34EDight\u0100ep\u34E3\u34EApsilo\xEE\u1EE0h\xE9\u2EAFs\xBB\u2852\u0280bcmnp\u34FB\u355E\u1209\u358B\u358E\u0480;Edemnprs\u350E\u350F\u3511\u3515\u351E\u3523\u352C\u3531\u3536\u6282;\u6AC5ot;\u6ABD\u0100;d\u11DA\u351Aot;\u6AC3ult;\u6AC1\u0100Ee\u3528\u352A;\u6ACB;\u628Alus;\u6ABFarr;\u6979\u0180eiu\u353D\u3552\u3555t\u0180;en\u350E\u3545\u354Bq\u0100;q\u11DA\u350Feq\u0100;q\u352B\u3528m;\u6AC7\u0100bp\u355A\u355C;\u6AD5;\u6AD3c\u0300;acens\u11ED\u356C\u3572\u3579\u357B\u3326ppro\xF8\u32FAurlye\xF1\u11FE\xF1\u11F3\u0180aes\u3582\u3588\u331Bppro\xF8\u331Aq\xF1\u3317g;\u666A\u0680123;Edehlmnps\u35A9\u35AC\u35AF\u121C\u35B2\u35B4\u35C0\u35C9\u35D5\u35DA\u35DF\u35E8\u35ED\u803B\xB9\u40B9\u803B\xB2\u40B2\u803B\xB3\u40B3;\u6AC6\u0100os\u35B9\u35BCt;\u6ABEub;\u6AD8\u0100;d\u1222\u35C5ot;\u6AC4s\u0100ou\u35CF\u35D2l;\u67C9b;\u6AD7arr;\u697Bult;\u6AC2\u0100Ee\u35E4\u35E6;\u6ACC;\u628Blus;\u6AC0\u0180eiu\u35F4\u3609\u360Ct\u0180;en\u121C\u35FC\u3602q\u0100;q\u1222\u35B2eq\u0100;q\u35E7\u35E4m;\u6AC8\u0100bp\u3611\u3613;\u6AD4;\u6AD6\u0180Aan\u361C\u3620\u362Drr;\u61D9r\u0100hr\u3626\u3628\xEB\u222E\u0100;o\u0A2B\u0A29war;\u692Alig\u803B\xDF\u40DF\u0BE1\u3651\u365D\u3660\u12CE\u3673\u3679\0\u367E\u36C2\0\0\0\0\0\u36DB\u3703\0\u3709\u376C\0\0\0\u3787\u0272\u3656\0\0\u365Bget;\u6316;\u43C4r\xEB\u0E5F\u0180aey\u3666\u366B\u3670ron;\u4165dil;\u4163;\u4442lrec;\u6315r;\uC000\u{1D531}\u0200eiko\u3686\u369D\u36B5\u36BC\u01F2\u368B\0\u3691e\u01004f\u1284\u1281a\u0180;sv\u3698\u3699\u369B\u43B8ym;\u43D1\u0100cn\u36A2\u36B2k\u0100as\u36A8\u36AEppro\xF8\u12C1im\xBB\u12ACs\xF0\u129E\u0100as\u36BA\u36AE\xF0\u12C1rn\u803B\xFE\u40FE\u01EC\u031F\u36C6\u22E7es\u8180\xD7;bd\u36CF\u36D0\u36D8\u40D7\u0100;a\u190F\u36D5r;\u6A31;\u6A30\u0180eps\u36E1\u36E3\u3700\xE1\u2A4D\u0200;bcf\u0486\u36EC\u36F0\u36F4ot;\u6336ir;\u6AF1\u0100;o\u36F9\u36FC\uC000\u{1D565}rk;\u6ADA\xE1\u3362rime;\u6034\u0180aip\u370F\u3712\u3764d\xE5\u1248\u0380adempst\u3721\u374D\u3740\u3751\u3757\u375C\u375Fngle\u0280;dlqr\u3730\u3731\u3736\u3740\u3742\u65B5own\xBB\u1DBBeft\u0100;e\u2800\u373E\xF1\u092E;\u625Cight\u0100;e\u32AA\u374B\xF1\u105Aot;\u65ECinus;\u6A3Alus;\u6A39b;\u69CDime;\u6A3Bezium;\u63E2\u0180cht\u3772\u377D\u3781\u0100ry\u3777\u377B;\uC000\u{1D4C9};\u4446cy;\u445Brok;\u4167\u0100io\u378B\u378Ex\xF4\u1777head\u0100lr\u3797\u37A0eftarro\xF7\u084Fightarrow\xBB\u0F5D\u0900AHabcdfghlmoprstuw\u37D0\u37D3\u37D7\u37E4\u37F0\u37FC\u380E\u381C\u3823\u3834\u3851\u385D\u386B\u38A9\u38CC\u38D2\u38EA\u38F6r\xF2\u03EDar;\u6963\u0100cr\u37DC\u37E2ute\u803B\xFA\u40FA\xF2\u1150r\u01E3\u37EA\0\u37EDy;\u445Eve;\u416D\u0100iy\u37F5\u37FArc\u803B\xFB\u40FB;\u4443\u0180abh\u3803\u3806\u380Br\xF2\u13ADlac;\u4171a\xF2\u13C3\u0100ir\u3813\u3818sht;\u697E;\uC000\u{1D532}rave\u803B\xF9\u40F9\u0161\u3827\u3831r\u0100lr\u382C\u382E\xBB\u0957\xBB\u1083lk;\u6580\u0100ct\u3839\u384D\u026F\u383F\0\0\u384Arn\u0100;e\u3845\u3846\u631Cr\xBB\u3846op;\u630Fri;\u65F8\u0100al\u3856\u385Acr;\u416B\u80BB\xA8\u0349\u0100gp\u3862\u3866on;\u4173f;\uC000\u{1D566}\u0300adhlsu\u114B\u3878\u387D\u1372\u3891\u38A0own\xE1\u13B3arpoon\u0100lr\u3888\u388Cef\xF4\u382Digh\xF4\u382Fi\u0180;hl\u3899\u389A\u389C\u43C5\xBB\u13FAon\xBB\u389Aparrows;\u61C8\u0180cit\u38B0\u38C4\u38C8\u026F\u38B6\0\0\u38C1rn\u0100;e\u38BC\u38BD\u631Dr\xBB\u38BDop;\u630Eng;\u416Fri;\u65F9cr;\uC000\u{1D4CA}\u0180dir\u38D9\u38DD\u38E2ot;\u62F0lde;\u4169i\u0100;f\u3730\u38E8\xBB\u1813\u0100am\u38EF\u38F2r\xF2\u38A8l\u803B\xFC\u40FCangle;\u69A7\u0780ABDacdeflnoprsz\u391C\u391F\u3929\u392D\u39B5\u39B8\u39BD\u39DF\u39E4\u39E8\u39F3\u39F9\u39FD\u3A01\u3A20r\xF2\u03F7ar\u0100;v\u3926\u3927\u6AE8;\u6AE9as\xE8\u03E1\u0100nr\u3932\u3937grt;\u699C\u0380eknprst\u34E3\u3946\u394B\u3952\u395D\u3964\u3996app\xE1\u2415othin\xE7\u1E96\u0180hir\u34EB\u2EC8\u3959op\xF4\u2FB5\u0100;h\u13B7\u3962\xEF\u318D\u0100iu\u3969\u396Dgm\xE1\u33B3\u0100bp\u3972\u3984setneq\u0100;q\u397D\u3980\uC000\u228A\uFE00;\uC000\u2ACB\uFE00setneq\u0100;q\u398F\u3992\uC000\u228B\uFE00;\uC000\u2ACC\uFE00\u0100hr\u399B\u399Fet\xE1\u369Ciangle\u0100lr\u39AA\u39AFeft\xBB\u0925ight\xBB\u1051y;\u4432ash\xBB\u1036\u0180elr\u39C4\u39D2\u39D7\u0180;be\u2DEA\u39CB\u39CFar;\u62BBq;\u625Alip;\u62EE\u0100bt\u39DC\u1468a\xF2\u1469r;\uC000\u{1D533}tr\xE9\u39AEsu\u0100bp\u39EF\u39F1\xBB\u0D1C\xBB\u0D59pf;\uC000\u{1D567}ro\xF0\u0EFBtr\xE9\u39B4\u0100cu\u3A06\u3A0Br;\uC000\u{1D4CB}\u0100bp\u3A10\u3A18n\u0100Ee\u3980\u3A16\xBB\u397En\u0100Ee\u3992\u3A1E\xBB\u3990igzag;\u699A\u0380cefoprs\u3A36\u3A3B\u3A56\u3A5B\u3A54\u3A61\u3A6Airc;\u4175\u0100di\u3A40\u3A51\u0100bg\u3A45\u3A49ar;\u6A5Fe\u0100;q\u15FA\u3A4F;\u6259erp;\u6118r;\uC000\u{1D534}pf;\uC000\u{1D568}\u0100;e\u1479\u3A66at\xE8\u1479cr;\uC000\u{1D4CC}\u0AE3\u178E\u3A87\0\u3A8B\0\u3A90\u3A9B\0\0\u3A9D\u3AA8\u3AAB\u3AAF\0\0\u3AC3\u3ACE\0\u3AD8\u17DC\u17DFtr\xE9\u17D1r;\uC000\u{1D535}\u0100Aa\u3A94\u3A97r\xF2\u03C3r\xF2\u09F6;\u43BE\u0100Aa\u3AA1\u3AA4r\xF2\u03B8r\xF2\u09EBa\xF0\u2713is;\u62FB\u0180dpt\u17A4\u3AB5\u3ABE\u0100fl\u3ABA\u17A9;\uC000\u{1D569}im\xE5\u17B2\u0100Aa\u3AC7\u3ACAr\xF2\u03CEr\xF2\u0A01\u0100cq\u3AD2\u17B8r;\uC000\u{1D4CD}\u0100pt\u17D6\u3ADCr\xE9\u17D4\u0400acefiosu\u3AF0\u3AFD\u3B08\u3B0C\u3B11\u3B15\u3B1B\u3B21c\u0100uy\u3AF6\u3AFBte\u803B\xFD\u40FD;\u444F\u0100iy\u3B02\u3B06rc;\u4177;\u444Bn\u803B\xA5\u40A5r;\uC000\u{1D536}cy;\u4457pf;\uC000\u{1D56A}cr;\uC000\u{1D4CE}\u0100cm\u3B26\u3B29y;\u444El\u803B\xFF\u40FF\u0500acdefhiosw\u3B42\u3B48\u3B54\u3B58\u3B64\u3B69\u3B6D\u3B74\u3B7A\u3B80cute;\u417A\u0100ay\u3B4D\u3B52ron;\u417E;\u4437ot;\u417C\u0100et\u3B5D\u3B61tr\xE6\u155Fa;\u43B6r;\uC000\u{1D537}cy;\u4436grarr;\u61DDpf;\uC000\u{1D56B}cr;\uC000\u{1D4CF}\u0100jn\u3B85\u3B87;\u600Dj;\u600C'
    .split("")
    .map((t) => t.charCodeAt(0)),
);
var go = new Uint16Array(
  "\u0200aglq	\x1B\u026D\0\0p;\u4026os;\u4027t;\u403Et;\u403Cuot;\u4022"
    .split("")
    .map((t) => t.charCodeAt(0)),
);
var Yi,
  Nc = new Map([
    [0, 65533],
    [128, 8364],
    [130, 8218],
    [131, 402],
    [132, 8222],
    [133, 8230],
    [134, 8224],
    [135, 8225],
    [136, 710],
    [137, 8240],
    [138, 352],
    [139, 8249],
    [140, 338],
    [142, 381],
    [145, 8216],
    [146, 8217],
    [147, 8220],
    [148, 8221],
    [149, 8226],
    [150, 8211],
    [151, 8212],
    [152, 732],
    [153, 8482],
    [154, 353],
    [155, 8250],
    [156, 339],
    [158, 382],
    [159, 376],
  ]),
  Ji =
    (Yi = String.fromCodePoint) !== null && Yi !== void 0
      ? Yi
      : function (t) {
          let e = "";
          return (
            t > 65535 &&
              ((t -= 65536),
              (e += String.fromCharCode(((t >>> 10) & 1023) | 55296)),
              (t = 56320 | (t & 1023))),
            (e += String.fromCharCode(t)),
            e
          );
        };
function Vi(t) {
  var e;
  return (t >= 55296 && t <= 57343) || t > 1114111
    ? 65533
    : (e = Nc.get(t)) !== null && e !== void 0
      ? e
      : t;
}
var Z;
(function (t) {
  ((t[(t.NUM = 35)] = "NUM"),
    (t[(t.SEMI = 59)] = "SEMI"),
    (t[(t.EQUALS = 61)] = "EQUALS"),
    (t[(t.ZERO = 48)] = "ZERO"),
    (t[(t.NINE = 57)] = "NINE"),
    (t[(t.LOWER_A = 97)] = "LOWER_A"),
    (t[(t.LOWER_F = 102)] = "LOWER_F"),
    (t[(t.LOWER_X = 120)] = "LOWER_X"),
    (t[(t.LOWER_Z = 122)] = "LOWER_Z"),
    (t[(t.UPPER_A = 65)] = "UPPER_A"),
    (t[(t.UPPER_F = 70)] = "UPPER_F"),
    (t[(t.UPPER_Z = 90)] = "UPPER_Z"));
})(Z || (Z = {}));
var Tc = 32,
  Et;
(function (t) {
  ((t[(t.VALUE_LENGTH = 49152)] = "VALUE_LENGTH"),
    (t[(t.BRANCH_LENGTH = 16256)] = "BRANCH_LENGTH"),
    (t[(t.JUMP_TABLE = 127)] = "JUMP_TABLE"));
})(Et || (Et = {}));
function qi(t) {
  return t >= Z.ZERO && t <= Z.NINE;
}
function Dc(t) {
  return (t >= Z.UPPER_A && t <= Z.UPPER_F) || (t >= Z.LOWER_A && t <= Z.LOWER_F);
}
function vc(t) {
  return (t >= Z.UPPER_A && t <= Z.UPPER_Z) || (t >= Z.LOWER_A && t <= Z.LOWER_Z) || qi(t);
}
function Bc(t) {
  return t === Z.EQUALS || vc(t);
}
var q;
(function (t) {
  ((t[(t.EntityStart = 0)] = "EntityStart"),
    (t[(t.NumericStart = 1)] = "NumericStart"),
    (t[(t.NumericDecimal = 2)] = "NumericDecimal"),
    (t[(t.NumericHex = 3)] = "NumericHex"),
    (t[(t.NamedEntity = 4)] = "NamedEntity"));
})(q || (q = {}));
var it;
(function (t) {
  ((t[(t.Legacy = 0)] = "Legacy"),
    (t[(t.Strict = 1)] = "Strict"),
    (t[(t.Attribute = 2)] = "Attribute"));
})(it || (it = {}));
var Br = class {
  constructor(e, u, r) {
    ((this.decodeTree = e),
      (this.emitCodePoint = u),
      (this.errors = r),
      (this.state = q.EntityStart),
      (this.consumed = 1),
      (this.result = 0),
      (this.treeIndex = 0),
      (this.excess = 1),
      (this.decodeMode = it.Strict));
  }
  startEntity(e) {
    ((this.decodeMode = e),
      (this.state = q.EntityStart),
      (this.result = 0),
      (this.treeIndex = 0),
      (this.excess = 1),
      (this.consumed = 1));
  }
  write(e, u) {
    switch (this.state) {
      case q.EntityStart:
        return e.charCodeAt(u) === Z.NUM
          ? ((this.state = q.NumericStart), (this.consumed += 1), this.stateNumericStart(e, u + 1))
          : ((this.state = q.NamedEntity), this.stateNamedEntity(e, u));
      case q.NumericStart:
        return this.stateNumericStart(e, u);
      case q.NumericDecimal:
        return this.stateNumericDecimal(e, u);
      case q.NumericHex:
        return this.stateNumericHex(e, u);
      case q.NamedEntity:
        return this.stateNamedEntity(e, u);
    }
  }
  stateNumericStart(e, u) {
    return u >= e.length
      ? -1
      : (e.charCodeAt(u) | Tc) === Z.LOWER_X
        ? ((this.state = q.NumericHex), (this.consumed += 1), this.stateNumericHex(e, u + 1))
        : ((this.state = q.NumericDecimal), this.stateNumericDecimal(e, u));
  }
  addToNumericResult(e, u, r, s) {
    if (u !== r) {
      let i = r - u;
      ((this.result = this.result * Math.pow(s, i) + parseInt(e.substr(u, i), s)),
        (this.consumed += i));
    }
  }
  stateNumericHex(e, u) {
    let r = u;
    for (; u < e.length; ) {
      let s = e.charCodeAt(u);
      if (qi(s) || Dc(s)) u += 1;
      else return (this.addToNumericResult(e, r, u, 16), this.emitNumericEntity(s, 3));
    }
    return (this.addToNumericResult(e, r, u, 16), -1);
  }
  stateNumericDecimal(e, u) {
    let r = u;
    for (; u < e.length; ) {
      let s = e.charCodeAt(u);
      if (qi(s)) u += 1;
      else return (this.addToNumericResult(e, r, u, 10), this.emitNumericEntity(s, 2));
    }
    return (this.addToNumericResult(e, r, u, 10), -1);
  }
  emitNumericEntity(e, u) {
    var r;
    if (this.consumed <= u)
      return (
        (r = this.errors) === null ||
          r === void 0 ||
          r.absenceOfDigitsInNumericCharacterReference(this.consumed),
        0
      );
    if (e === Z.SEMI) this.consumed += 1;
    else if (this.decodeMode === it.Strict) return 0;
    return (
      this.emitCodePoint(Vi(this.result), this.consumed),
      this.errors &&
        (e !== Z.SEMI && this.errors.missingSemicolonAfterCharacterReference(),
        this.errors.validateNumericCharacterReference(this.result)),
      this.consumed
    );
  }
  stateNamedEntity(e, u) {
    let { decodeTree: r } = this,
      s = r[this.treeIndex],
      i = (s & Et.VALUE_LENGTH) >> 14;
    for (; u < e.length; u++, this.excess++) {
      let n = e.charCodeAt(u);
      if (((this.treeIndex = Rc(r, s, this.treeIndex + Math.max(1, i), n)), this.treeIndex < 0))
        return this.result === 0 || (this.decodeMode === it.Attribute && (i === 0 || Bc(n)))
          ? 0
          : this.emitNotTerminatedNamedEntity();
      if (((s = r[this.treeIndex]), (i = (s & Et.VALUE_LENGTH) >> 14), i !== 0)) {
        if (n === Z.SEMI)
          return this.emitNamedEntityData(this.treeIndex, i, this.consumed + this.excess);
        this.decodeMode !== it.Strict &&
          ((this.result = this.treeIndex), (this.consumed += this.excess), (this.excess = 0));
      }
    }
    return -1;
  }
  emitNotTerminatedNamedEntity() {
    var e;
    let { result: u, decodeTree: r } = this,
      s = (r[u] & Et.VALUE_LENGTH) >> 14;
    return (
      this.emitNamedEntityData(u, s, this.consumed),
      (e = this.errors) === null || e === void 0 || e.missingSemicolonAfterCharacterReference(),
      this.consumed
    );
  }
  emitNamedEntityData(e, u, r) {
    let { decodeTree: s } = this;
    return (
      this.emitCodePoint(u === 1 ? s[e] & ~Et.VALUE_LENGTH : s[e + 1], r),
      u === 3 && this.emitCodePoint(s[e + 2], r),
      r
    );
  }
  end() {
    var e;
    switch (this.state) {
      case q.NamedEntity:
        return this.result !== 0 &&
          (this.decodeMode !== it.Attribute || this.result === this.treeIndex)
          ? this.emitNotTerminatedNamedEntity()
          : 0;
      case q.NumericDecimal:
        return this.emitNumericEntity(0, 2);
      case q.NumericHex:
        return this.emitNumericEntity(0, 3);
      case q.NumericStart:
        return (
          (e = this.errors) === null ||
            e === void 0 ||
            e.absenceOfDigitsInNumericCharacterReference(this.consumed),
          0
        );
      case q.EntityStart:
        return 0;
    }
  }
};
function mo(t) {
  let e = "",
    u = new Br(t, (r) => (e += Ji(r)));
  return function (s, i) {
    let n = 0,
      o = 0;
    for (; (o = s.indexOf("&", o)) >= 0; ) {
      ((e += s.slice(n, o)), u.startEntity(i));
      let c = u.write(s, o + 1);
      if (c < 0) {
        n = o + u.end();
        break;
      }
      ((n = o + c), (o = c === 0 ? n + 1 : n));
    }
    let a = e + s.slice(n);
    return ((e = ""), a);
  };
}
function Rc(t, e, u, r) {
  let s = (e & Et.BRANCH_LENGTH) >> 7,
    i = e & Et.JUMP_TABLE;
  if (s === 0) return i !== 0 && r === i ? u : -1;
  if (i) {
    let a = r - i;
    return a < 0 || a >= s ? -1 : t[u + a] - 1;
  }
  let n = u,
    o = n + s - 1;
  for (; n <= o; ) {
    let a = (n + o) >>> 1,
      c = t[a];
    if (c < r) n = a + 1;
    else if (c > r) o = a - 1;
    else return t[a + s];
  }
  return -1;
}
var Vd = mo(po),
  qd = mo(go);
function Rr(t) {
  for (let e = 1; e < t.length; e++) t[e][0] += t[e - 1][0] + 1;
  return t;
}
var Mc = new Map(
  Rr([
    [9, "&Tab;"],
    [0, "&NewLine;"],
    [22, "&excl;"],
    [0, "&quot;"],
    [0, "&num;"],
    [0, "&dollar;"],
    [0, "&percnt;"],
    [0, "&amp;"],
    [0, "&apos;"],
    [0, "&lpar;"],
    [0, "&rpar;"],
    [0, "&ast;"],
    [0, "&plus;"],
    [0, "&comma;"],
    [1, "&period;"],
    [0, "&sol;"],
    [10, "&colon;"],
    [0, "&semi;"],
    [0, { v: "&lt;", n: 8402, o: "&nvlt;" }],
    [0, { v: "&equals;", n: 8421, o: "&bne;" }],
    [0, { v: "&gt;", n: 8402, o: "&nvgt;" }],
    [0, "&quest;"],
    [0, "&commat;"],
    [26, "&lbrack;"],
    [0, "&bsol;"],
    [0, "&rbrack;"],
    [0, "&Hat;"],
    [0, "&lowbar;"],
    [0, "&DiacriticalGrave;"],
    [5, { n: 106, o: "&fjlig;" }],
    [20, "&lbrace;"],
    [0, "&verbar;"],
    [0, "&rbrace;"],
    [34, "&nbsp;"],
    [0, "&iexcl;"],
    [0, "&cent;"],
    [0, "&pound;"],
    [0, "&curren;"],
    [0, "&yen;"],
    [0, "&brvbar;"],
    [0, "&sect;"],
    [0, "&die;"],
    [0, "&copy;"],
    [0, "&ordf;"],
    [0, "&laquo;"],
    [0, "&not;"],
    [0, "&shy;"],
    [0, "&circledR;"],
    [0, "&macr;"],
    [0, "&deg;"],
    [0, "&PlusMinus;"],
    [0, "&sup2;"],
    [0, "&sup3;"],
    [0, "&acute;"],
    [0, "&micro;"],
    [0, "&para;"],
    [0, "&centerdot;"],
    [0, "&cedil;"],
    [0, "&sup1;"],
    [0, "&ordm;"],
    [0, "&raquo;"],
    [0, "&frac14;"],
    [0, "&frac12;"],
    [0, "&frac34;"],
    [0, "&iquest;"],
    [0, "&Agrave;"],
    [0, "&Aacute;"],
    [0, "&Acirc;"],
    [0, "&Atilde;"],
    [0, "&Auml;"],
    [0, "&angst;"],
    [0, "&AElig;"],
    [0, "&Ccedil;"],
    [0, "&Egrave;"],
    [0, "&Eacute;"],
    [0, "&Ecirc;"],
    [0, "&Euml;"],
    [0, "&Igrave;"],
    [0, "&Iacute;"],
    [0, "&Icirc;"],
    [0, "&Iuml;"],
    [0, "&ETH;"],
    [0, "&Ntilde;"],
    [0, "&Ograve;"],
    [0, "&Oacute;"],
    [0, "&Ocirc;"],
    [0, "&Otilde;"],
    [0, "&Ouml;"],
    [0, "&times;"],
    [0, "&Oslash;"],
    [0, "&Ugrave;"],
    [0, "&Uacute;"],
    [0, "&Ucirc;"],
    [0, "&Uuml;"],
    [0, "&Yacute;"],
    [0, "&THORN;"],
    [0, "&szlig;"],
    [0, "&agrave;"],
    [0, "&aacute;"],
    [0, "&acirc;"],
    [0, "&atilde;"],
    [0, "&auml;"],
    [0, "&aring;"],
    [0, "&aelig;"],
    [0, "&ccedil;"],
    [0, "&egrave;"],
    [0, "&eacute;"],
    [0, "&ecirc;"],
    [0, "&euml;"],
    [0, "&igrave;"],
    [0, "&iacute;"],
    [0, "&icirc;"],
    [0, "&iuml;"],
    [0, "&eth;"],
    [0, "&ntilde;"],
    [0, "&ograve;"],
    [0, "&oacute;"],
    [0, "&ocirc;"],
    [0, "&otilde;"],
    [0, "&ouml;"],
    [0, "&div;"],
    [0, "&oslash;"],
    [0, "&ugrave;"],
    [0, "&uacute;"],
    [0, "&ucirc;"],
    [0, "&uuml;"],
    [0, "&yacute;"],
    [0, "&thorn;"],
    [0, "&yuml;"],
    [0, "&Amacr;"],
    [0, "&amacr;"],
    [0, "&Abreve;"],
    [0, "&abreve;"],
    [0, "&Aogon;"],
    [0, "&aogon;"],
    [0, "&Cacute;"],
    [0, "&cacute;"],
    [0, "&Ccirc;"],
    [0, "&ccirc;"],
    [0, "&Cdot;"],
    [0, "&cdot;"],
    [0, "&Ccaron;"],
    [0, "&ccaron;"],
    [0, "&Dcaron;"],
    [0, "&dcaron;"],
    [0, "&Dstrok;"],
    [0, "&dstrok;"],
    [0, "&Emacr;"],
    [0, "&emacr;"],
    [2, "&Edot;"],
    [0, "&edot;"],
    [0, "&Eogon;"],
    [0, "&eogon;"],
    [0, "&Ecaron;"],
    [0, "&ecaron;"],
    [0, "&Gcirc;"],
    [0, "&gcirc;"],
    [0, "&Gbreve;"],
    [0, "&gbreve;"],
    [0, "&Gdot;"],
    [0, "&gdot;"],
    [0, "&Gcedil;"],
    [1, "&Hcirc;"],
    [0, "&hcirc;"],
    [0, "&Hstrok;"],
    [0, "&hstrok;"],
    [0, "&Itilde;"],
    [0, "&itilde;"],
    [0, "&Imacr;"],
    [0, "&imacr;"],
    [2, "&Iogon;"],
    [0, "&iogon;"],
    [0, "&Idot;"],
    [0, "&imath;"],
    [0, "&IJlig;"],
    [0, "&ijlig;"],
    [0, "&Jcirc;"],
    [0, "&jcirc;"],
    [0, "&Kcedil;"],
    [0, "&kcedil;"],
    [0, "&kgreen;"],
    [0, "&Lacute;"],
    [0, "&lacute;"],
    [0, "&Lcedil;"],
    [0, "&lcedil;"],
    [0, "&Lcaron;"],
    [0, "&lcaron;"],
    [0, "&Lmidot;"],
    [0, "&lmidot;"],
    [0, "&Lstrok;"],
    [0, "&lstrok;"],
    [0, "&Nacute;"],
    [0, "&nacute;"],
    [0, "&Ncedil;"],
    [0, "&ncedil;"],
    [0, "&Ncaron;"],
    [0, "&ncaron;"],
    [0, "&napos;"],
    [0, "&ENG;"],
    [0, "&eng;"],
    [0, "&Omacr;"],
    [0, "&omacr;"],
    [2, "&Odblac;"],
    [0, "&odblac;"],
    [0, "&OElig;"],
    [0, "&oelig;"],
    [0, "&Racute;"],
    [0, "&racute;"],
    [0, "&Rcedil;"],
    [0, "&rcedil;"],
    [0, "&Rcaron;"],
    [0, "&rcaron;"],
    [0, "&Sacute;"],
    [0, "&sacute;"],
    [0, "&Scirc;"],
    [0, "&scirc;"],
    [0, "&Scedil;"],
    [0, "&scedil;"],
    [0, "&Scaron;"],
    [0, "&scaron;"],
    [0, "&Tcedil;"],
    [0, "&tcedil;"],
    [0, "&Tcaron;"],
    [0, "&tcaron;"],
    [0, "&Tstrok;"],
    [0, "&tstrok;"],
    [0, "&Utilde;"],
    [0, "&utilde;"],
    [0, "&Umacr;"],
    [0, "&umacr;"],
    [0, "&Ubreve;"],
    [0, "&ubreve;"],
    [0, "&Uring;"],
    [0, "&uring;"],
    [0, "&Udblac;"],
    [0, "&udblac;"],
    [0, "&Uogon;"],
    [0, "&uogon;"],
    [0, "&Wcirc;"],
    [0, "&wcirc;"],
    [0, "&Ycirc;"],
    [0, "&ycirc;"],
    [0, "&Yuml;"],
    [0, "&Zacute;"],
    [0, "&zacute;"],
    [0, "&Zdot;"],
    [0, "&zdot;"],
    [0, "&Zcaron;"],
    [0, "&zcaron;"],
    [19, "&fnof;"],
    [34, "&imped;"],
    [63, "&gacute;"],
    [65, "&jmath;"],
    [142, "&circ;"],
    [0, "&caron;"],
    [16, "&breve;"],
    [0, "&DiacriticalDot;"],
    [0, "&ring;"],
    [0, "&ogon;"],
    [0, "&DiacriticalTilde;"],
    [0, "&dblac;"],
    [51, "&DownBreve;"],
    [127, "&Alpha;"],
    [0, "&Beta;"],
    [0, "&Gamma;"],
    [0, "&Delta;"],
    [0, "&Epsilon;"],
    [0, "&Zeta;"],
    [0, "&Eta;"],
    [0, "&Theta;"],
    [0, "&Iota;"],
    [0, "&Kappa;"],
    [0, "&Lambda;"],
    [0, "&Mu;"],
    [0, "&Nu;"],
    [0, "&Xi;"],
    [0, "&Omicron;"],
    [0, "&Pi;"],
    [0, "&Rho;"],
    [1, "&Sigma;"],
    [0, "&Tau;"],
    [0, "&Upsilon;"],
    [0, "&Phi;"],
    [0, "&Chi;"],
    [0, "&Psi;"],
    [0, "&ohm;"],
    [7, "&alpha;"],
    [0, "&beta;"],
    [0, "&gamma;"],
    [0, "&delta;"],
    [0, "&epsi;"],
    [0, "&zeta;"],
    [0, "&eta;"],
    [0, "&theta;"],
    [0, "&iota;"],
    [0, "&kappa;"],
    [0, "&lambda;"],
    [0, "&mu;"],
    [0, "&nu;"],
    [0, "&xi;"],
    [0, "&omicron;"],
    [0, "&pi;"],
    [0, "&rho;"],
    [0, "&sigmaf;"],
    [0, "&sigma;"],
    [0, "&tau;"],
    [0, "&upsi;"],
    [0, "&phi;"],
    [0, "&chi;"],
    [0, "&psi;"],
    [0, "&omega;"],
    [7, "&thetasym;"],
    [0, "&Upsi;"],
    [2, "&phiv;"],
    [0, "&piv;"],
    [5, "&Gammad;"],
    [0, "&digamma;"],
    [18, "&kappav;"],
    [0, "&rhov;"],
    [3, "&epsiv;"],
    [0, "&backepsilon;"],
    [10, "&IOcy;"],
    [0, "&DJcy;"],
    [0, "&GJcy;"],
    [0, "&Jukcy;"],
    [0, "&DScy;"],
    [0, "&Iukcy;"],
    [0, "&YIcy;"],
    [0, "&Jsercy;"],
    [0, "&LJcy;"],
    [0, "&NJcy;"],
    [0, "&TSHcy;"],
    [0, "&KJcy;"],
    [1, "&Ubrcy;"],
    [0, "&DZcy;"],
    [0, "&Acy;"],
    [0, "&Bcy;"],
    [0, "&Vcy;"],
    [0, "&Gcy;"],
    [0, "&Dcy;"],
    [0, "&IEcy;"],
    [0, "&ZHcy;"],
    [0, "&Zcy;"],
    [0, "&Icy;"],
    [0, "&Jcy;"],
    [0, "&Kcy;"],
    [0, "&Lcy;"],
    [0, "&Mcy;"],
    [0, "&Ncy;"],
    [0, "&Ocy;"],
    [0, "&Pcy;"],
    [0, "&Rcy;"],
    [0, "&Scy;"],
    [0, "&Tcy;"],
    [0, "&Ucy;"],
    [0, "&Fcy;"],
    [0, "&KHcy;"],
    [0, "&TScy;"],
    [0, "&CHcy;"],
    [0, "&SHcy;"],
    [0, "&SHCHcy;"],
    [0, "&HARDcy;"],
    [0, "&Ycy;"],
    [0, "&SOFTcy;"],
    [0, "&Ecy;"],
    [0, "&YUcy;"],
    [0, "&YAcy;"],
    [0, "&acy;"],
    [0, "&bcy;"],
    [0, "&vcy;"],
    [0, "&gcy;"],
    [0, "&dcy;"],
    [0, "&iecy;"],
    [0, "&zhcy;"],
    [0, "&zcy;"],
    [0, "&icy;"],
    [0, "&jcy;"],
    [0, "&kcy;"],
    [0, "&lcy;"],
    [0, "&mcy;"],
    [0, "&ncy;"],
    [0, "&ocy;"],
    [0, "&pcy;"],
    [0, "&rcy;"],
    [0, "&scy;"],
    [0, "&tcy;"],
    [0, "&ucy;"],
    [0, "&fcy;"],
    [0, "&khcy;"],
    [0, "&tscy;"],
    [0, "&chcy;"],
    [0, "&shcy;"],
    [0, "&shchcy;"],
    [0, "&hardcy;"],
    [0, "&ycy;"],
    [0, "&softcy;"],
    [0, "&ecy;"],
    [0, "&yucy;"],
    [0, "&yacy;"],
    [1, "&iocy;"],
    [0, "&djcy;"],
    [0, "&gjcy;"],
    [0, "&jukcy;"],
    [0, "&dscy;"],
    [0, "&iukcy;"],
    [0, "&yicy;"],
    [0, "&jsercy;"],
    [0, "&ljcy;"],
    [0, "&njcy;"],
    [0, "&tshcy;"],
    [0, "&kjcy;"],
    [1, "&ubrcy;"],
    [0, "&dzcy;"],
    [7074, "&ensp;"],
    [0, "&emsp;"],
    [0, "&emsp13;"],
    [0, "&emsp14;"],
    [1, "&numsp;"],
    [0, "&puncsp;"],
    [0, "&ThinSpace;"],
    [0, "&hairsp;"],
    [0, "&NegativeMediumSpace;"],
    [0, "&zwnj;"],
    [0, "&zwj;"],
    [0, "&lrm;"],
    [0, "&rlm;"],
    [0, "&dash;"],
    [2, "&ndash;"],
    [0, "&mdash;"],
    [0, "&horbar;"],
    [0, "&Verbar;"],
    [1, "&lsquo;"],
    [0, "&CloseCurlyQuote;"],
    [0, "&lsquor;"],
    [1, "&ldquo;"],
    [0, "&CloseCurlyDoubleQuote;"],
    [0, "&bdquo;"],
    [1, "&dagger;"],
    [0, "&Dagger;"],
    [0, "&bull;"],
    [2, "&nldr;"],
    [0, "&hellip;"],
    [9, "&permil;"],
    [0, "&pertenk;"],
    [0, "&prime;"],
    [0, "&Prime;"],
    [0, "&tprime;"],
    [0, "&backprime;"],
    [3, "&lsaquo;"],
    [0, "&rsaquo;"],
    [3, "&oline;"],
    [2, "&caret;"],
    [1, "&hybull;"],
    [0, "&frasl;"],
    [10, "&bsemi;"],
    [7, "&qprime;"],
    [7, { v: "&MediumSpace;", n: 8202, o: "&ThickSpace;" }],
    [0, "&NoBreak;"],
    [0, "&af;"],
    [0, "&InvisibleTimes;"],
    [0, "&ic;"],
    [72, "&euro;"],
    [46, "&tdot;"],
    [0, "&DotDot;"],
    [37, "&complexes;"],
    [2, "&incare;"],
    [4, "&gscr;"],
    [0, "&hamilt;"],
    [0, "&Hfr;"],
    [0, "&Hopf;"],
    [0, "&planckh;"],
    [0, "&hbar;"],
    [0, "&imagline;"],
    [0, "&Ifr;"],
    [0, "&lagran;"],
    [0, "&ell;"],
    [1, "&naturals;"],
    [0, "&numero;"],
    [0, "&copysr;"],
    [0, "&weierp;"],
    [0, "&Popf;"],
    [0, "&Qopf;"],
    [0, "&realine;"],
    [0, "&real;"],
    [0, "&reals;"],
    [0, "&rx;"],
    [3, "&trade;"],
    [1, "&integers;"],
    [2, "&mho;"],
    [0, "&zeetrf;"],
    [0, "&iiota;"],
    [2, "&bernou;"],
    [0, "&Cayleys;"],
    [1, "&escr;"],
    [0, "&Escr;"],
    [0, "&Fouriertrf;"],
    [1, "&Mellintrf;"],
    [0, "&order;"],
    [0, "&alefsym;"],
    [0, "&beth;"],
    [0, "&gimel;"],
    [0, "&daleth;"],
    [12, "&CapitalDifferentialD;"],
    [0, "&dd;"],
    [0, "&ee;"],
    [0, "&ii;"],
    [10, "&frac13;"],
    [0, "&frac23;"],
    [0, "&frac15;"],
    [0, "&frac25;"],
    [0, "&frac35;"],
    [0, "&frac45;"],
    [0, "&frac16;"],
    [0, "&frac56;"],
    [0, "&frac18;"],
    [0, "&frac38;"],
    [0, "&frac58;"],
    [0, "&frac78;"],
    [49, "&larr;"],
    [0, "&ShortUpArrow;"],
    [0, "&rarr;"],
    [0, "&darr;"],
    [0, "&harr;"],
    [0, "&updownarrow;"],
    [0, "&nwarr;"],
    [0, "&nearr;"],
    [0, "&LowerRightArrow;"],
    [0, "&LowerLeftArrow;"],
    [0, "&nlarr;"],
    [0, "&nrarr;"],
    [1, { v: "&rarrw;", n: 824, o: "&nrarrw;" }],
    [0, "&Larr;"],
    [0, "&Uarr;"],
    [0, "&Rarr;"],
    [0, "&Darr;"],
    [0, "&larrtl;"],
    [0, "&rarrtl;"],
    [0, "&LeftTeeArrow;"],
    [0, "&mapstoup;"],
    [0, "&map;"],
    [0, "&DownTeeArrow;"],
    [1, "&hookleftarrow;"],
    [0, "&hookrightarrow;"],
    [0, "&larrlp;"],
    [0, "&looparrowright;"],
    [0, "&harrw;"],
    [0, "&nharr;"],
    [1, "&lsh;"],
    [0, "&rsh;"],
    [0, "&ldsh;"],
    [0, "&rdsh;"],
    [1, "&crarr;"],
    [0, "&cularr;"],
    [0, "&curarr;"],
    [2, "&circlearrowleft;"],
    [0, "&circlearrowright;"],
    [0, "&leftharpoonup;"],
    [0, "&DownLeftVector;"],
    [0, "&RightUpVector;"],
    [0, "&LeftUpVector;"],
    [0, "&rharu;"],
    [0, "&DownRightVector;"],
    [0, "&dharr;"],
    [0, "&dharl;"],
    [0, "&RightArrowLeftArrow;"],
    [0, "&udarr;"],
    [0, "&LeftArrowRightArrow;"],
    [0, "&leftleftarrows;"],
    [0, "&upuparrows;"],
    [0, "&rightrightarrows;"],
    [0, "&ddarr;"],
    [0, "&leftrightharpoons;"],
    [0, "&Equilibrium;"],
    [0, "&nlArr;"],
    [0, "&nhArr;"],
    [0, "&nrArr;"],
    [0, "&DoubleLeftArrow;"],
    [0, "&DoubleUpArrow;"],
    [0, "&DoubleRightArrow;"],
    [0, "&dArr;"],
    [0, "&DoubleLeftRightArrow;"],
    [0, "&DoubleUpDownArrow;"],
    [0, "&nwArr;"],
    [0, "&neArr;"],
    [0, "&seArr;"],
    [0, "&swArr;"],
    [0, "&lAarr;"],
    [0, "&rAarr;"],
    [1, "&zigrarr;"],
    [6, "&larrb;"],
    [0, "&rarrb;"],
    [15, "&DownArrowUpArrow;"],
    [7, "&loarr;"],
    [0, "&roarr;"],
    [0, "&hoarr;"],
    [0, "&forall;"],
    [0, "&comp;"],
    [0, { v: "&part;", n: 824, o: "&npart;" }],
    [0, "&exist;"],
    [0, "&nexist;"],
    [0, "&empty;"],
    [1, "&Del;"],
    [0, "&Element;"],
    [0, "&NotElement;"],
    [1, "&ni;"],
    [0, "&notni;"],
    [2, "&prod;"],
    [0, "&coprod;"],
    [0, "&sum;"],
    [0, "&minus;"],
    [0, "&MinusPlus;"],
    [0, "&dotplus;"],
    [1, "&Backslash;"],
    [0, "&lowast;"],
    [0, "&compfn;"],
    [1, "&radic;"],
    [2, "&prop;"],
    [0, "&infin;"],
    [0, "&angrt;"],
    [0, { v: "&ang;", n: 8402, o: "&nang;" }],
    [0, "&angmsd;"],
    [0, "&angsph;"],
    [0, "&mid;"],
    [0, "&nmid;"],
    [0, "&DoubleVerticalBar;"],
    [0, "&NotDoubleVerticalBar;"],
    [0, "&and;"],
    [0, "&or;"],
    [0, { v: "&cap;", n: 65024, o: "&caps;" }],
    [0, { v: "&cup;", n: 65024, o: "&cups;" }],
    [0, "&int;"],
    [0, "&Int;"],
    [0, "&iiint;"],
    [0, "&conint;"],
    [0, "&Conint;"],
    [0, "&Cconint;"],
    [0, "&cwint;"],
    [0, "&ClockwiseContourIntegral;"],
    [0, "&awconint;"],
    [0, "&there4;"],
    [0, "&becaus;"],
    [0, "&ratio;"],
    [0, "&Colon;"],
    [0, "&dotminus;"],
    [1, "&mDDot;"],
    [0, "&homtht;"],
    [0, { v: "&sim;", n: 8402, o: "&nvsim;" }],
    [0, { v: "&backsim;", n: 817, o: "&race;" }],
    [0, { v: "&ac;", n: 819, o: "&acE;" }],
    [0, "&acd;"],
    [0, "&VerticalTilde;"],
    [0, "&NotTilde;"],
    [0, { v: "&eqsim;", n: 824, o: "&nesim;" }],
    [0, "&sime;"],
    [0, "&NotTildeEqual;"],
    [0, "&cong;"],
    [0, "&simne;"],
    [0, "&ncong;"],
    [0, "&ap;"],
    [0, "&nap;"],
    [0, "&ape;"],
    [0, { v: "&apid;", n: 824, o: "&napid;" }],
    [0, "&backcong;"],
    [0, { v: "&asympeq;", n: 8402, o: "&nvap;" }],
    [0, { v: "&bump;", n: 824, o: "&nbump;" }],
    [0, { v: "&bumpe;", n: 824, o: "&nbumpe;" }],
    [0, { v: "&doteq;", n: 824, o: "&nedot;" }],
    [0, "&doteqdot;"],
    [0, "&efDot;"],
    [0, "&erDot;"],
    [0, "&Assign;"],
    [0, "&ecolon;"],
    [0, "&ecir;"],
    [0, "&circeq;"],
    [1, "&wedgeq;"],
    [0, "&veeeq;"],
    [1, "&triangleq;"],
    [2, "&equest;"],
    [0, "&ne;"],
    [0, { v: "&Congruent;", n: 8421, o: "&bnequiv;" }],
    [0, "&nequiv;"],
    [1, { v: "&le;", n: 8402, o: "&nvle;" }],
    [0, { v: "&ge;", n: 8402, o: "&nvge;" }],
    [0, { v: "&lE;", n: 824, o: "&nlE;" }],
    [0, { v: "&gE;", n: 824, o: "&ngE;" }],
    [0, { v: "&lnE;", n: 65024, o: "&lvertneqq;" }],
    [0, { v: "&gnE;", n: 65024, o: "&gvertneqq;" }],
    [
      0,
      {
        v: "&ll;",
        n: new Map(
          Rr([
            [824, "&nLtv;"],
            [7577, "&nLt;"],
          ]),
        ),
      },
    ],
    [
      0,
      {
        v: "&gg;",
        n: new Map(
          Rr([
            [824, "&nGtv;"],
            [7577, "&nGt;"],
          ]),
        ),
      },
    ],
    [0, "&between;"],
    [0, "&NotCupCap;"],
    [0, "&nless;"],
    [0, "&ngt;"],
    [0, "&nle;"],
    [0, "&nge;"],
    [0, "&lesssim;"],
    [0, "&GreaterTilde;"],
    [0, "&nlsim;"],
    [0, "&ngsim;"],
    [0, "&LessGreater;"],
    [0, "&gl;"],
    [0, "&NotLessGreater;"],
    [0, "&NotGreaterLess;"],
    [0, "&pr;"],
    [0, "&sc;"],
    [0, "&prcue;"],
    [0, "&sccue;"],
    [0, "&PrecedesTilde;"],
    [0, { v: "&scsim;", n: 824, o: "&NotSucceedsTilde;" }],
    [0, "&NotPrecedes;"],
    [0, "&NotSucceeds;"],
    [0, { v: "&sub;", n: 8402, o: "&NotSubset;" }],
    [0, { v: "&sup;", n: 8402, o: "&NotSuperset;" }],
    [0, "&nsub;"],
    [0, "&nsup;"],
    [0, "&sube;"],
    [0, "&supe;"],
    [0, "&NotSubsetEqual;"],
    [0, "&NotSupersetEqual;"],
    [0, { v: "&subne;", n: 65024, o: "&varsubsetneq;" }],
    [0, { v: "&supne;", n: 65024, o: "&varsupsetneq;" }],
    [1, "&cupdot;"],
    [0, "&UnionPlus;"],
    [0, { v: "&sqsub;", n: 824, o: "&NotSquareSubset;" }],
    [0, { v: "&sqsup;", n: 824, o: "&NotSquareSuperset;" }],
    [0, "&sqsube;"],
    [0, "&sqsupe;"],
    [0, { v: "&sqcap;", n: 65024, o: "&sqcaps;" }],
    [0, { v: "&sqcup;", n: 65024, o: "&sqcups;" }],
    [0, "&CirclePlus;"],
    [0, "&CircleMinus;"],
    [0, "&CircleTimes;"],
    [0, "&osol;"],
    [0, "&CircleDot;"],
    [0, "&circledcirc;"],
    [0, "&circledast;"],
    [1, "&circleddash;"],
    [0, "&boxplus;"],
    [0, "&boxminus;"],
    [0, "&boxtimes;"],
    [0, "&dotsquare;"],
    [0, "&RightTee;"],
    [0, "&dashv;"],
    [0, "&DownTee;"],
    [0, "&bot;"],
    [1, "&models;"],
    [0, "&DoubleRightTee;"],
    [0, "&Vdash;"],
    [0, "&Vvdash;"],
    [0, "&VDash;"],
    [0, "&nvdash;"],
    [0, "&nvDash;"],
    [0, "&nVdash;"],
    [0, "&nVDash;"],
    [0, "&prurel;"],
    [1, "&LeftTriangle;"],
    [0, "&RightTriangle;"],
    [0, { v: "&LeftTriangleEqual;", n: 8402, o: "&nvltrie;" }],
    [0, { v: "&RightTriangleEqual;", n: 8402, o: "&nvrtrie;" }],
    [0, "&origof;"],
    [0, "&imof;"],
    [0, "&multimap;"],
    [0, "&hercon;"],
    [0, "&intcal;"],
    [0, "&veebar;"],
    [1, "&barvee;"],
    [0, "&angrtvb;"],
    [0, "&lrtri;"],
    [0, "&bigwedge;"],
    [0, "&bigvee;"],
    [0, "&bigcap;"],
    [0, "&bigcup;"],
    [0, "&diam;"],
    [0, "&sdot;"],
    [0, "&sstarf;"],
    [0, "&divideontimes;"],
    [0, "&bowtie;"],
    [0, "&ltimes;"],
    [0, "&rtimes;"],
    [0, "&leftthreetimes;"],
    [0, "&rightthreetimes;"],
    [0, "&backsimeq;"],
    [0, "&curlyvee;"],
    [0, "&curlywedge;"],
    [0, "&Sub;"],
    [0, "&Sup;"],
    [0, "&Cap;"],
    [0, "&Cup;"],
    [0, "&fork;"],
    [0, "&epar;"],
    [0, "&lessdot;"],
    [0, "&gtdot;"],
    [0, { v: "&Ll;", n: 824, o: "&nLl;" }],
    [0, { v: "&Gg;", n: 824, o: "&nGg;" }],
    [0, { v: "&leg;", n: 65024, o: "&lesg;" }],
    [0, { v: "&gel;", n: 65024, o: "&gesl;" }],
    [2, "&cuepr;"],
    [0, "&cuesc;"],
    [0, "&NotPrecedesSlantEqual;"],
    [0, "&NotSucceedsSlantEqual;"],
    [0, "&NotSquareSubsetEqual;"],
    [0, "&NotSquareSupersetEqual;"],
    [2, "&lnsim;"],
    [0, "&gnsim;"],
    [0, "&precnsim;"],
    [0, "&scnsim;"],
    [0, "&nltri;"],
    [0, "&NotRightTriangle;"],
    [0, "&nltrie;"],
    [0, "&NotRightTriangleEqual;"],
    [0, "&vellip;"],
    [0, "&ctdot;"],
    [0, "&utdot;"],
    [0, "&dtdot;"],
    [0, "&disin;"],
    [0, "&isinsv;"],
    [0, "&isins;"],
    [0, { v: "&isindot;", n: 824, o: "&notindot;" }],
    [0, "&notinvc;"],
    [0, "&notinvb;"],
    [1, { v: "&isinE;", n: 824, o: "&notinE;" }],
    [0, "&nisd;"],
    [0, "&xnis;"],
    [0, "&nis;"],
    [0, "&notnivc;"],
    [0, "&notnivb;"],
    [6, "&barwed;"],
    [0, "&Barwed;"],
    [1, "&lceil;"],
    [0, "&rceil;"],
    [0, "&LeftFloor;"],
    [0, "&rfloor;"],
    [0, "&drcrop;"],
    [0, "&dlcrop;"],
    [0, "&urcrop;"],
    [0, "&ulcrop;"],
    [0, "&bnot;"],
    [1, "&profline;"],
    [0, "&profsurf;"],
    [1, "&telrec;"],
    [0, "&target;"],
    [5, "&ulcorn;"],
    [0, "&urcorn;"],
    [0, "&dlcorn;"],
    [0, "&drcorn;"],
    [2, "&frown;"],
    [0, "&smile;"],
    [9, "&cylcty;"],
    [0, "&profalar;"],
    [7, "&topbot;"],
    [6, "&ovbar;"],
    [1, "&solbar;"],
    [60, "&angzarr;"],
    [51, "&lmoustache;"],
    [0, "&rmoustache;"],
    [2, "&OverBracket;"],
    [0, "&bbrk;"],
    [0, "&bbrktbrk;"],
    [37, "&OverParenthesis;"],
    [0, "&UnderParenthesis;"],
    [0, "&OverBrace;"],
    [0, "&UnderBrace;"],
    [2, "&trpezium;"],
    [4, "&elinters;"],
    [59, "&blank;"],
    [164, "&circledS;"],
    [55, "&boxh;"],
    [1, "&boxv;"],
    [9, "&boxdr;"],
    [3, "&boxdl;"],
    [3, "&boxur;"],
    [3, "&boxul;"],
    [3, "&boxvr;"],
    [7, "&boxvl;"],
    [7, "&boxhd;"],
    [7, "&boxhu;"],
    [7, "&boxvh;"],
    [19, "&boxH;"],
    [0, "&boxV;"],
    [0, "&boxdR;"],
    [0, "&boxDr;"],
    [0, "&boxDR;"],
    [0, "&boxdL;"],
    [0, "&boxDl;"],
    [0, "&boxDL;"],
    [0, "&boxuR;"],
    [0, "&boxUr;"],
    [0, "&boxUR;"],
    [0, "&boxuL;"],
    [0, "&boxUl;"],
    [0, "&boxUL;"],
    [0, "&boxvR;"],
    [0, "&boxVr;"],
    [0, "&boxVR;"],
    [0, "&boxvL;"],
    [0, "&boxVl;"],
    [0, "&boxVL;"],
    [0, "&boxHd;"],
    [0, "&boxhD;"],
    [0, "&boxHD;"],
    [0, "&boxHu;"],
    [0, "&boxhU;"],
    [0, "&boxHU;"],
    [0, "&boxvH;"],
    [0, "&boxVh;"],
    [0, "&boxVH;"],
    [19, "&uhblk;"],
    [3, "&lhblk;"],
    [3, "&block;"],
    [8, "&blk14;"],
    [0, "&blk12;"],
    [0, "&blk34;"],
    [13, "&square;"],
    [8, "&blacksquare;"],
    [0, "&EmptyVerySmallSquare;"],
    [1, "&rect;"],
    [0, "&marker;"],
    [2, "&fltns;"],
    [1, "&bigtriangleup;"],
    [0, "&blacktriangle;"],
    [0, "&triangle;"],
    [2, "&blacktriangleright;"],
    [0, "&rtri;"],
    [3, "&bigtriangledown;"],
    [0, "&blacktriangledown;"],
    [0, "&dtri;"],
    [2, "&blacktriangleleft;"],
    [0, "&ltri;"],
    [6, "&loz;"],
    [0, "&cir;"],
    [32, "&tridot;"],
    [2, "&bigcirc;"],
    [8, "&ultri;"],
    [0, "&urtri;"],
    [0, "&lltri;"],
    [0, "&EmptySmallSquare;"],
    [0, "&FilledSmallSquare;"],
    [8, "&bigstar;"],
    [0, "&star;"],
    [7, "&phone;"],
    [49, "&female;"],
    [1, "&male;"],
    [29, "&spades;"],
    [2, "&clubs;"],
    [1, "&hearts;"],
    [0, "&diamondsuit;"],
    [3, "&sung;"],
    [2, "&flat;"],
    [0, "&natural;"],
    [0, "&sharp;"],
    [163, "&check;"],
    [3, "&cross;"],
    [8, "&malt;"],
    [21, "&sext;"],
    [33, "&VerticalSeparator;"],
    [25, "&lbbrk;"],
    [0, "&rbbrk;"],
    [84, "&bsolhsub;"],
    [0, "&suphsol;"],
    [28, "&LeftDoubleBracket;"],
    [0, "&RightDoubleBracket;"],
    [0, "&lang;"],
    [0, "&rang;"],
    [0, "&Lang;"],
    [0, "&Rang;"],
    [0, "&loang;"],
    [0, "&roang;"],
    [7, "&longleftarrow;"],
    [0, "&longrightarrow;"],
    [0, "&longleftrightarrow;"],
    [0, "&DoubleLongLeftArrow;"],
    [0, "&DoubleLongRightArrow;"],
    [0, "&DoubleLongLeftRightArrow;"],
    [1, "&longmapsto;"],
    [2, "&dzigrarr;"],
    [258, "&nvlArr;"],
    [0, "&nvrArr;"],
    [0, "&nvHarr;"],
    [0, "&Map;"],
    [6, "&lbarr;"],
    [0, "&bkarow;"],
    [0, "&lBarr;"],
    [0, "&dbkarow;"],
    [0, "&drbkarow;"],
    [0, "&DDotrahd;"],
    [0, "&UpArrowBar;"],
    [0, "&DownArrowBar;"],
    [2, "&Rarrtl;"],
    [2, "&latail;"],
    [0, "&ratail;"],
    [0, "&lAtail;"],
    [0, "&rAtail;"],
    [0, "&larrfs;"],
    [0, "&rarrfs;"],
    [0, "&larrbfs;"],
    [0, "&rarrbfs;"],
    [2, "&nwarhk;"],
    [0, "&nearhk;"],
    [0, "&hksearow;"],
    [0, "&hkswarow;"],
    [0, "&nwnear;"],
    [0, "&nesear;"],
    [0, "&seswar;"],
    [0, "&swnwar;"],
    [8, { v: "&rarrc;", n: 824, o: "&nrarrc;" }],
    [1, "&cudarrr;"],
    [0, "&ldca;"],
    [0, "&rdca;"],
    [0, "&cudarrl;"],
    [0, "&larrpl;"],
    [2, "&curarrm;"],
    [0, "&cularrp;"],
    [7, "&rarrpl;"],
    [2, "&harrcir;"],
    [0, "&Uarrocir;"],
    [0, "&lurdshar;"],
    [0, "&ldrushar;"],
    [2, "&LeftRightVector;"],
    [0, "&RightUpDownVector;"],
    [0, "&DownLeftRightVector;"],
    [0, "&LeftUpDownVector;"],
    [0, "&LeftVectorBar;"],
    [0, "&RightVectorBar;"],
    [0, "&RightUpVectorBar;"],
    [0, "&RightDownVectorBar;"],
    [0, "&DownLeftVectorBar;"],
    [0, "&DownRightVectorBar;"],
    [0, "&LeftUpVectorBar;"],
    [0, "&LeftDownVectorBar;"],
    [0, "&LeftTeeVector;"],
    [0, "&RightTeeVector;"],
    [0, "&RightUpTeeVector;"],
    [0, "&RightDownTeeVector;"],
    [0, "&DownLeftTeeVector;"],
    [0, "&DownRightTeeVector;"],
    [0, "&LeftUpTeeVector;"],
    [0, "&LeftDownTeeVector;"],
    [0, "&lHar;"],
    [0, "&uHar;"],
    [0, "&rHar;"],
    [0, "&dHar;"],
    [0, "&luruhar;"],
    [0, "&ldrdhar;"],
    [0, "&ruluhar;"],
    [0, "&rdldhar;"],
    [0, "&lharul;"],
    [0, "&llhard;"],
    [0, "&rharul;"],
    [0, "&lrhard;"],
    [0, "&udhar;"],
    [0, "&duhar;"],
    [0, "&RoundImplies;"],
    [0, "&erarr;"],
    [0, "&simrarr;"],
    [0, "&larrsim;"],
    [0, "&rarrsim;"],
    [0, "&rarrap;"],
    [0, "&ltlarr;"],
    [1, "&gtrarr;"],
    [0, "&subrarr;"],
    [1, "&suplarr;"],
    [0, "&lfisht;"],
    [0, "&rfisht;"],
    [0, "&ufisht;"],
    [0, "&dfisht;"],
    [5, "&lopar;"],
    [0, "&ropar;"],
    [4, "&lbrke;"],
    [0, "&rbrke;"],
    [0, "&lbrkslu;"],
    [0, "&rbrksld;"],
    [0, "&lbrksld;"],
    [0, "&rbrkslu;"],
    [0, "&langd;"],
    [0, "&rangd;"],
    [0, "&lparlt;"],
    [0, "&rpargt;"],
    [0, "&gtlPar;"],
    [0, "&ltrPar;"],
    [3, "&vzigzag;"],
    [1, "&vangrt;"],
    [0, "&angrtvbd;"],
    [6, "&ange;"],
    [0, "&range;"],
    [0, "&dwangle;"],
    [0, "&uwangle;"],
    [0, "&angmsdaa;"],
    [0, "&angmsdab;"],
    [0, "&angmsdac;"],
    [0, "&angmsdad;"],
    [0, "&angmsdae;"],
    [0, "&angmsdaf;"],
    [0, "&angmsdag;"],
    [0, "&angmsdah;"],
    [0, "&bemptyv;"],
    [0, "&demptyv;"],
    [0, "&cemptyv;"],
    [0, "&raemptyv;"],
    [0, "&laemptyv;"],
    [0, "&ohbar;"],
    [0, "&omid;"],
    [0, "&opar;"],
    [1, "&operp;"],
    [1, "&olcross;"],
    [0, "&odsold;"],
    [1, "&olcir;"],
    [0, "&ofcir;"],
    [0, "&olt;"],
    [0, "&ogt;"],
    [0, "&cirscir;"],
    [0, "&cirE;"],
    [0, "&solb;"],
    [0, "&bsolb;"],
    [3, "&boxbox;"],
    [3, "&trisb;"],
    [0, "&rtriltri;"],
    [0, { v: "&LeftTriangleBar;", n: 824, o: "&NotLeftTriangleBar;" }],
    [0, { v: "&RightTriangleBar;", n: 824, o: "&NotRightTriangleBar;" }],
    [11, "&iinfin;"],
    [0, "&infintie;"],
    [0, "&nvinfin;"],
    [4, "&eparsl;"],
    [0, "&smeparsl;"],
    [0, "&eqvparsl;"],
    [5, "&blacklozenge;"],
    [8, "&RuleDelayed;"],
    [1, "&dsol;"],
    [9, "&bigodot;"],
    [0, "&bigoplus;"],
    [0, "&bigotimes;"],
    [1, "&biguplus;"],
    [1, "&bigsqcup;"],
    [5, "&iiiint;"],
    [0, "&fpartint;"],
    [2, "&cirfnint;"],
    [0, "&awint;"],
    [0, "&rppolint;"],
    [0, "&scpolint;"],
    [0, "&npolint;"],
    [0, "&pointint;"],
    [0, "&quatint;"],
    [0, "&intlarhk;"],
    [10, "&pluscir;"],
    [0, "&plusacir;"],
    [0, "&simplus;"],
    [0, "&plusdu;"],
    [0, "&plussim;"],
    [0, "&plustwo;"],
    [1, "&mcomma;"],
    [0, "&minusdu;"],
    [2, "&loplus;"],
    [0, "&roplus;"],
    [0, "&Cross;"],
    [0, "&timesd;"],
    [0, "&timesbar;"],
    [1, "&smashp;"],
    [0, "&lotimes;"],
    [0, "&rotimes;"],
    [0, "&otimesas;"],
    [0, "&Otimes;"],
    [0, "&odiv;"],
    [0, "&triplus;"],
    [0, "&triminus;"],
    [0, "&tritime;"],
    [0, "&intprod;"],
    [2, "&amalg;"],
    [0, "&capdot;"],
    [1, "&ncup;"],
    [0, "&ncap;"],
    [0, "&capand;"],
    [0, "&cupor;"],
    [0, "&cupcap;"],
    [0, "&capcup;"],
    [0, "&cupbrcap;"],
    [0, "&capbrcup;"],
    [0, "&cupcup;"],
    [0, "&capcap;"],
    [0, "&ccups;"],
    [0, "&ccaps;"],
    [2, "&ccupssm;"],
    [2, "&And;"],
    [0, "&Or;"],
    [0, "&andand;"],
    [0, "&oror;"],
    [0, "&orslope;"],
    [0, "&andslope;"],
    [1, "&andv;"],
    [0, "&orv;"],
    [0, "&andd;"],
    [0, "&ord;"],
    [1, "&wedbar;"],
    [6, "&sdote;"],
    [3, "&simdot;"],
    [2, { v: "&congdot;", n: 824, o: "&ncongdot;" }],
    [0, "&easter;"],
    [0, "&apacir;"],
    [0, { v: "&apE;", n: 824, o: "&napE;" }],
    [0, "&eplus;"],
    [0, "&pluse;"],
    [0, "&Esim;"],
    [0, "&Colone;"],
    [0, "&Equal;"],
    [1, "&ddotseq;"],
    [0, "&equivDD;"],
    [0, "&ltcir;"],
    [0, "&gtcir;"],
    [0, "&ltquest;"],
    [0, "&gtquest;"],
    [0, { v: "&leqslant;", n: 824, o: "&nleqslant;" }],
    [0, { v: "&geqslant;", n: 824, o: "&ngeqslant;" }],
    [0, "&lesdot;"],
    [0, "&gesdot;"],
    [0, "&lesdoto;"],
    [0, "&gesdoto;"],
    [0, "&lesdotor;"],
    [0, "&gesdotol;"],
    [0, "&lap;"],
    [0, "&gap;"],
    [0, "&lne;"],
    [0, "&gne;"],
    [0, "&lnap;"],
    [0, "&gnap;"],
    [0, "&lEg;"],
    [0, "&gEl;"],
    [0, "&lsime;"],
    [0, "&gsime;"],
    [0, "&lsimg;"],
    [0, "&gsiml;"],
    [0, "&lgE;"],
    [0, "&glE;"],
    [0, "&lesges;"],
    [0, "&gesles;"],
    [0, "&els;"],
    [0, "&egs;"],
    [0, "&elsdot;"],
    [0, "&egsdot;"],
    [0, "&el;"],
    [0, "&eg;"],
    [2, "&siml;"],
    [0, "&simg;"],
    [0, "&simlE;"],
    [0, "&simgE;"],
    [0, { v: "&LessLess;", n: 824, o: "&NotNestedLessLess;" }],
    [0, { v: "&GreaterGreater;", n: 824, o: "&NotNestedGreaterGreater;" }],
    [1, "&glj;"],
    [0, "&gla;"],
    [0, "&ltcc;"],
    [0, "&gtcc;"],
    [0, "&lescc;"],
    [0, "&gescc;"],
    [0, "&smt;"],
    [0, "&lat;"],
    [0, { v: "&smte;", n: 65024, o: "&smtes;" }],
    [0, { v: "&late;", n: 65024, o: "&lates;" }],
    [0, "&bumpE;"],
    [0, { v: "&PrecedesEqual;", n: 824, o: "&NotPrecedesEqual;" }],
    [0, { v: "&sce;", n: 824, o: "&NotSucceedsEqual;" }],
    [2, "&prE;"],
    [0, "&scE;"],
    [0, "&precneqq;"],
    [0, "&scnE;"],
    [0, "&prap;"],
    [0, "&scap;"],
    [0, "&precnapprox;"],
    [0, "&scnap;"],
    [0, "&Pr;"],
    [0, "&Sc;"],
    [0, "&subdot;"],
    [0, "&supdot;"],
    [0, "&subplus;"],
    [0, "&supplus;"],
    [0, "&submult;"],
    [0, "&supmult;"],
    [0, "&subedot;"],
    [0, "&supedot;"],
    [0, { v: "&subE;", n: 824, o: "&nsubE;" }],
    [0, { v: "&supE;", n: 824, o: "&nsupE;" }],
    [0, "&subsim;"],
    [0, "&supsim;"],
    [2, { v: "&subnE;", n: 65024, o: "&varsubsetneqq;" }],
    [0, { v: "&supnE;", n: 65024, o: "&varsupsetneqq;" }],
    [2, "&csub;"],
    [0, "&csup;"],
    [0, "&csube;"],
    [0, "&csupe;"],
    [0, "&subsup;"],
    [0, "&supsub;"],
    [0, "&subsub;"],
    [0, "&supsup;"],
    [0, "&suphsub;"],
    [0, "&supdsub;"],
    [0, "&forkv;"],
    [0, "&topfork;"],
    [0, "&mlcp;"],
    [8, "&Dashv;"],
    [1, "&Vdashl;"],
    [0, "&Barv;"],
    [0, "&vBar;"],
    [0, "&vBarv;"],
    [1, "&Vbar;"],
    [0, "&Not;"],
    [0, "&bNot;"],
    [0, "&rnmid;"],
    [0, "&cirmid;"],
    [0, "&midcir;"],
    [0, "&topcir;"],
    [0, "&nhpar;"],
    [0, "&parsim;"],
    [9, { v: "&parsl;", n: 8421, o: "&nparsl;" }],
    [
      44343,
      {
        n: new Map(
          Rr([
            [56476, "&Ascr;"],
            [1, "&Cscr;"],
            [0, "&Dscr;"],
            [2, "&Gscr;"],
            [2, "&Jscr;"],
            [0, "&Kscr;"],
            [2, "&Nscr;"],
            [0, "&Oscr;"],
            [0, "&Pscr;"],
            [0, "&Qscr;"],
            [1, "&Sscr;"],
            [0, "&Tscr;"],
            [0, "&Uscr;"],
            [0, "&Vscr;"],
            [0, "&Wscr;"],
            [0, "&Xscr;"],
            [0, "&Yscr;"],
            [0, "&Zscr;"],
            [0, "&ascr;"],
            [0, "&bscr;"],
            [0, "&cscr;"],
            [0, "&dscr;"],
            [1, "&fscr;"],
            [1, "&hscr;"],
            [0, "&iscr;"],
            [0, "&jscr;"],
            [0, "&kscr;"],
            [0, "&lscr;"],
            [0, "&mscr;"],
            [0, "&nscr;"],
            [1, "&pscr;"],
            [0, "&qscr;"],
            [0, "&rscr;"],
            [0, "&sscr;"],
            [0, "&tscr;"],
            [0, "&uscr;"],
            [0, "&vscr;"],
            [0, "&wscr;"],
            [0, "&xscr;"],
            [0, "&yscr;"],
            [0, "&zscr;"],
            [52, "&Afr;"],
            [0, "&Bfr;"],
            [1, "&Dfr;"],
            [0, "&Efr;"],
            [0, "&Ffr;"],
            [0, "&Gfr;"],
            [2, "&Jfr;"],
            [0, "&Kfr;"],
            [0, "&Lfr;"],
            [0, "&Mfr;"],
            [0, "&Nfr;"],
            [0, "&Ofr;"],
            [0, "&Pfr;"],
            [0, "&Qfr;"],
            [1, "&Sfr;"],
            [0, "&Tfr;"],
            [0, "&Ufr;"],
            [0, "&Vfr;"],
            [0, "&Wfr;"],
            [0, "&Xfr;"],
            [0, "&Yfr;"],
            [1, "&afr;"],
            [0, "&bfr;"],
            [0, "&cfr;"],
            [0, "&dfr;"],
            [0, "&efr;"],
            [0, "&ffr;"],
            [0, "&gfr;"],
            [0, "&hfr;"],
            [0, "&ifr;"],
            [0, "&jfr;"],
            [0, "&kfr;"],
            [0, "&lfr;"],
            [0, "&mfr;"],
            [0, "&nfr;"],
            [0, "&ofr;"],
            [0, "&pfr;"],
            [0, "&qfr;"],
            [0, "&rfr;"],
            [0, "&sfr;"],
            [0, "&tfr;"],
            [0, "&ufr;"],
            [0, "&vfr;"],
            [0, "&wfr;"],
            [0, "&xfr;"],
            [0, "&yfr;"],
            [0, "&zfr;"],
            [0, "&Aopf;"],
            [0, "&Bopf;"],
            [1, "&Dopf;"],
            [0, "&Eopf;"],
            [0, "&Fopf;"],
            [0, "&Gopf;"],
            [1, "&Iopf;"],
            [0, "&Jopf;"],
            [0, "&Kopf;"],
            [0, "&Lopf;"],
            [0, "&Mopf;"],
            [1, "&Oopf;"],
            [3, "&Sopf;"],
            [0, "&Topf;"],
            [0, "&Uopf;"],
            [0, "&Vopf;"],
            [0, "&Wopf;"],
            [0, "&Xopf;"],
            [0, "&Yopf;"],
            [1, "&aopf;"],
            [0, "&bopf;"],
            [0, "&copf;"],
            [0, "&dopf;"],
            [0, "&eopf;"],
            [0, "&fopf;"],
            [0, "&gopf;"],
            [0, "&hopf;"],
            [0, "&iopf;"],
            [0, "&jopf;"],
            [0, "&kopf;"],
            [0, "&lopf;"],
            [0, "&mopf;"],
            [0, "&nopf;"],
            [0, "&oopf;"],
            [0, "&popf;"],
            [0, "&qopf;"],
            [0, "&ropf;"],
            [0, "&sopf;"],
            [0, "&topf;"],
            [0, "&uopf;"],
            [0, "&vopf;"],
            [0, "&wopf;"],
            [0, "&xopf;"],
            [0, "&yopf;"],
            [0, "&zopf;"],
          ]),
        ),
      },
    ],
    [8906, "&fflig;"],
    [0, "&filig;"],
    [0, "&fllig;"],
    [0, "&ffilig;"],
    [0, "&ffllig;"],
  ]),
);
var Zi = /["&'<>$\x80-\uFFFF]/g,
  bo = new Map([
    [34, "&quot;"],
    [38, "&amp;"],
    [39, "&apos;"],
    [60, "&lt;"],
    [62, "&gt;"],
  ]),
  So =
    String.prototype.codePointAt != null
      ? (t, e) => t.codePointAt(e)
      : (t, e) =>
          (t.charCodeAt(e) & 64512) === 55296
            ? (t.charCodeAt(e) - 55296) * 1024 + t.charCodeAt(e + 1) - 56320 + 65536
            : t.charCodeAt(e);
function ku(t) {
  let e = "",
    u = 0,
    r;
  for (; (r = Zi.exec(t)) !== null; ) {
    let s = r.index,
      i = t.charCodeAt(s),
      n = bo.get(i);
    n !== void 0
      ? ((e += t.substring(u, s) + n), (u = s + 1))
      : ((e += `${t.substring(u, s)}&#x${So(t, s).toString(16)};`),
        (u = Zi.lastIndex += +((i & 64512) === 55296)));
  }
  return e + t.substr(u);
}
function Pi(t, e) {
  return function (r) {
    let s,
      i = 0,
      n = "";
    for (; (s = t.exec(r)); )
      (i !== s.index && (n += r.substring(i, s.index)),
        (n += e.get(s[0].charCodeAt(0))),
        (i = s.index + 1));
    return n + r.substring(i);
  };
}
var xo = Pi(/[&<>'"]/g, bo),
  Mr = Pi(
    /["&\u00A0]/g,
    new Map([
      [34, "&quot;"],
      [38, "&amp;"],
      [160, "&nbsp;"],
    ]),
  ),
  Fr = Pi(
    /[&<>\u00A0]/g,
    new Map([
      [38, "&amp;"],
      [60, "&lt;"],
      [62, "&gt;"],
      [160, "&nbsp;"],
    ]),
  );
var Co;
(function (t) {
  ((t[(t.XML = 0)] = "XML"), (t[(t.HTML = 1)] = "HTML"));
})(Co || (Co = {}));
var Eo;
(function (t) {
  ((t[(t.UTF8 = 0)] = "UTF8"),
    (t[(t.ASCII = 1)] = "ASCII"),
    (t[(t.Extensive = 2)] = "Extensive"),
    (t[(t.Attribute = 3)] = "Attribute"),
    (t[(t.Text = 4)] = "Text"));
})(Eo || (Eo = {}));
var Io = new Map(
    [
      "altGlyph",
      "altGlyphDef",
      "altGlyphItem",
      "animateColor",
      "animateMotion",
      "animateTransform",
      "clipPath",
      "feBlend",
      "feColorMatrix",
      "feComponentTransfer",
      "feComposite",
      "feConvolveMatrix",
      "feDiffuseLighting",
      "feDisplacementMap",
      "feDistantLight",
      "feDropShadow",
      "feFlood",
      "feFuncA",
      "feFuncB",
      "feFuncG",
      "feFuncR",
      "feGaussianBlur",
      "feImage",
      "feMerge",
      "feMergeNode",
      "feMorphology",
      "feOffset",
      "fePointLight",
      "feSpecularLighting",
      "feSpotLight",
      "feTile",
      "feTurbulence",
      "foreignObject",
      "glyphRef",
      "linearGradient",
      "radialGradient",
      "textPath",
    ].map((t) => [t.toLowerCase(), t]),
  ),
  No = new Map(
    [
      "definitionURL",
      "attributeName",
      "attributeType",
      "baseFrequency",
      "baseProfile",
      "calcMode",
      "clipPathUnits",
      "diffuseConstant",
      "edgeMode",
      "filterUnits",
      "glyphRef",
      "gradientTransform",
      "gradientUnits",
      "kernelMatrix",
      "kernelUnitLength",
      "keyPoints",
      "keySplines",
      "keyTimes",
      "lengthAdjust",
      "limitingConeAngle",
      "markerHeight",
      "markerUnits",
      "markerWidth",
      "maskContentUnits",
      "maskUnits",
      "numOctaves",
      "pathLength",
      "patternContentUnits",
      "patternTransform",
      "patternUnits",
      "pointsAtX",
      "pointsAtY",
      "pointsAtZ",
      "preserveAlpha",
      "preserveAspectRatio",
      "primitiveUnits",
      "refX",
      "refY",
      "repeatCount",
      "repeatDur",
      "requiredExtensions",
      "requiredFeatures",
      "specularConstant",
      "specularExponent",
      "spreadMethod",
      "startOffset",
      "stdDeviation",
      "stitchTiles",
      "surfaceScale",
      "systemLanguage",
      "tableValues",
      "targetX",
      "targetY",
      "textLength",
      "viewBox",
      "viewTarget",
      "xChannelSelector",
      "yChannelSelector",
      "zoomAndPan",
    ].map((t) => [t.toLowerCase(), t]),
  );
var kc = new Set([
  "style",
  "script",
  "xmp",
  "iframe",
  "noembed",
  "noframes",
  "plaintext",
  "noscript",
]);
function Oc(t) {
  return t.replace(/"/g, "&quot;");
}
function Lc(t, e) {
  var u;
  if (!t) return;
  let r =
    ((u = e.encodeEntities) !== null && u !== void 0 ? u : e.decodeEntities) === !1
      ? Oc
      : e.xmlMode || e.encodeEntities !== "utf8"
        ? ku
        : Mr;
  return Object.keys(t)
    .map((s) => {
      var i, n;
      let o = (i = t[s]) !== null && i !== void 0 ? i : "";
      return (
        e.xmlMode === "foreign" && (s = (n = No.get(s)) !== null && n !== void 0 ? n : s),
        !e.emptyAttrs && !e.xmlMode && o === "" ? s : `${s}="${r(o)}"`
      );
    })
    .join(" ");
}
var To = new Set([
  "area",
  "base",
  "basefont",
  "br",
  "col",
  "command",
  "embed",
  "frame",
  "hr",
  "img",
  "input",
  "isindex",
  "keygen",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);
function ji(t, e = {}) {
  let u = "length" in t ? t : [t],
    r = "";
  for (let s = 0; s < u.length; s++) r += Gc(u[s], e);
  return r;
}
var Do = ji;
function Gc(t, e) {
  switch (t.type) {
    case Mi:
      return ji(t.children, e);
    case Ki:
    case ki:
      return Uc(t);
    case Oi:
      return Jc(t);
    case Hi:
      return Yc(t);
    case Li:
    case Gi:
    case Qi:
      return Kc(t, e);
    case Fi:
      return Wc(t, e);
  }
}
var Qc = new Set([
    "mi",
    "mo",
    "mn",
    "ms",
    "mtext",
    "annotation-xml",
    "foreignObject",
    "desc",
    "title",
  ]),
  Hc = new Set(["svg", "math"]);
function Kc(t, e) {
  var u;
  (e.xmlMode === "foreign" &&
    ((t.name = (u = Io.get(t.name)) !== null && u !== void 0 ? u : t.name),
    t.parent && Qc.has(t.parent.name) && (e = { ...e, xmlMode: !1 })),
    !e.xmlMode && Hc.has(t.name) && (e = { ...e, xmlMode: "foreign" }));
  let r = `<${t.name}`,
    s = Lc(t.attribs, e);
  return (
    s && (r += ` ${s}`),
    t.children.length === 0 &&
    (e.xmlMode ? e.selfClosingTags !== !1 : e.selfClosingTags && To.has(t.name))
      ? (e.xmlMode || (r += " "), (r += "/>"))
      : ((r += ">"),
        t.children.length > 0 && (r += ji(t.children, e)),
        (e.xmlMode || !To.has(t.name)) && (r += `</${t.name}>`)),
    r
  );
}
function Uc(t) {
  return `<${t.data}>`;
}
function Wc(t, e) {
  var u;
  let r = t.data || "";
  return (
    ((u = e.encodeEntities) !== null && u !== void 0 ? u : e.decodeEntities) !== !1 &&
      !(!e.xmlMode && t.parent && kc.has(t.parent.name)) &&
      (r = e.xmlMode || e.encodeEntities !== "utf8" ? ku(r) : Fr(r)),
    r
  );
}
function Yc(t) {
  return `<![CDATA[${t.children[0].data}]]>`;
}
function Jc(t) {
  return `<!--${t.data}-->`;
}
function vo(t, e) {
  return Do(t, e);
}
function Vc(t, e) {
  return $(t) ? t.children.map((u) => vo(u, e)).join("") : "";
}
function kr(t) {
  return Array.isArray(t)
    ? t.map(kr).join("")
    : V(t)
      ? t.name === "br"
        ? `
`
        : kr(t.children)
      : ru(t)
        ? kr(t.children)
        : Ye(t)
          ? t.data
          : "";
}
function Ou(t) {
  return Array.isArray(t)
    ? t.map(Ou).join("")
    : $(t) && !Fu(t)
      ? Ou(t.children)
      : Ye(t)
        ? t.data
        : "";
}
function zi(t) {
  return Array.isArray(t)
    ? t.map(zi).join("")
    : $(t) && (t.type === w.Tag || ru(t))
      ? zi(t.children)
      : Ye(t)
        ? t.data
        : "";
}
function Bo(t) {
  return $(t) ? t.children : [];
}
function Ro(t) {
  return t.parent || null;
}
function qc(t) {
  let e = Ro(t);
  if (e != null) return Bo(e);
  let u = [t],
    { prev: r, next: s } = t;
  for (; r != null; ) (u.unshift(r), ({ prev: r } = r));
  for (; s != null; ) (u.push(s), ({ next: s } = s));
  return u;
}
function Zc(t, e) {
  var u;
  return (u = t.attribs) === null || u === void 0 ? void 0 : u[e];
}
function Pc(t, e) {
  return (
    t.attribs != null && Object.prototype.hasOwnProperty.call(t.attribs, e) && t.attribs[e] != null
  );
}
function _c(t) {
  return t.name;
}
function Xc(t) {
  let { next: e } = t;
  for (; e !== null && !V(e); ) ({ next: e } = e);
  return e;
}
function jc(t) {
  let { prev: e } = t;
  for (; e !== null && !V(e); ) ({ prev: e } = e);
  return e;
}
function Lu(t) {
  if ((t.prev && (t.prev.next = t.next), t.next && (t.next.prev = t.prev), t.parent)) {
    let e = t.parent.children,
      u = e.lastIndexOf(t);
    u >= 0 && e.splice(u, 1);
  }
  ((t.next = null), (t.prev = null), (t.parent = null));
}
function zc(t, e) {
  let u = (e.prev = t.prev);
  u && (u.next = e);
  let r = (e.next = t.next);
  r && (r.prev = e);
  let s = (e.parent = t.parent);
  if (s) {
    let i = s.children;
    ((i[i.lastIndexOf(t)] = e), (t.parent = null));
  }
}
function $c(t, e) {
  if ((Lu(e), (e.next = null), (e.parent = t), t.children.push(e) > 1)) {
    let u = t.children[t.children.length - 2];
    ((u.next = e), (e.prev = u));
  } else e.prev = null;
}
function eA(t, e) {
  Lu(e);
  let { parent: u } = t,
    r = t.next;
  if (((e.next = r), (e.prev = t), (t.next = e), (e.parent = u), r)) {
    if (((r.prev = e), u)) {
      let s = u.children;
      s.splice(s.lastIndexOf(r), 0, e);
    }
  } else u && u.children.push(e);
}
function tA(t, e) {
  if ((Lu(e), (e.parent = t), (e.prev = null), t.children.unshift(e) !== 1)) {
    let u = t.children[1];
    ((u.prev = e), (e.next = u));
  } else e.next = null;
}
function uA(t, e) {
  Lu(e);
  let { parent: u } = t;
  if (u) {
    let r = u.children;
    r.splice(r.indexOf(t), 0, e);
  }
  (t.prev && (t.prev.next = e), (e.parent = u), (e.prev = t.prev), (e.next = t), (t.prev = e));
}
function su(t, e, u = !0, r = 1 / 0) {
  return Mo(t, Array.isArray(e) ? e : [e], u, r);
}
function Mo(t, e, u, r) {
  let s = [],
    i = [Array.isArray(e) ? e : [e]],
    n = [0];
  for (;;) {
    if (n[0] >= i[0].length) {
      if (n.length === 1) return s;
      (i.shift(), n.shift());
      continue;
    }
    let o = i[0][n[0]++];
    if (t(o) && (s.push(o), --r <= 0)) return s;
    u && $(o) && o.children.length > 0 && (n.unshift(0), i.unshift(o.children));
  }
}
function rA(t, e) {
  return e.find(t);
}
function Or(t, e, u = !0) {
  let r = Array.isArray(e) ? e : [e];
  for (let s = 0; s < r.length; s++) {
    let i = r[s];
    if (V(i) && t(i)) return i;
    if (u && $(i) && i.children.length > 0) {
      let n = Or(t, i.children, !0);
      if (n) return n;
    }
  }
  return null;
}
function Fo(t, e) {
  return (Array.isArray(e) ? e : [e]).some((u) => (V(u) && t(u)) || ($(u) && Fo(t, u.children)));
}
function sA(t, e) {
  let u = [],
    r = [Array.isArray(e) ? e : [e]],
    s = [0];
  for (;;) {
    if (s[0] >= r[0].length) {
      if (r.length === 1) return u;
      (r.shift(), s.shift());
      continue;
    }
    let i = r[0][s[0]++];
    (V(i) && t(i) && u.push(i),
      $(i) && i.children.length > 0 && (s.unshift(0), r.unshift(i.children)));
  }
}
var Lr = {
  tag_name(t) {
    return typeof t == "function"
      ? (e) => V(e) && t(e.name)
      : t === "*"
        ? V
        : (e) => V(e) && e.name === t;
  },
  tag_type(t) {
    return typeof t == "function" ? (e) => t(e.type) : (e) => e.type === t;
  },
  tag_contains(t) {
    return typeof t == "function" ? (e) => Ye(e) && t(e.data) : (e) => Ye(e) && e.data === t;
  },
};
function $i(t, e) {
  return typeof e == "function"
    ? (u) => V(u) && e(u.attribs[t])
    : (u) => V(u) && u.attribs[t] === e;
}
function iA(t, e) {
  return (u) => t(u) || e(u);
}
function ko(t) {
  let e = Object.keys(t).map((u) => {
    let r = t[u];
    return Object.prototype.hasOwnProperty.call(Lr, u) ? Lr[u](r) : $i(u, r);
  });
  return e.length === 0 ? null : e.reduce(iA);
}
function nA(t, e) {
  let u = ko(t);
  return u ? u(e) : !0;
}
function oA(t, e, u, r = 1 / 0) {
  let s = ko(t);
  return s ? su(s, e, u, r) : [];
}
function aA(t, e, u = !0) {
  return (Array.isArray(e) || (e = [e]), Or($i("id", t), e, u));
}
function Ft(t, e, u = !0, r = 1 / 0) {
  return su(Lr.tag_name(t), e, u, r);
}
function cA(t, e, u = !0, r = 1 / 0) {
  return su($i("class", t), e, u, r);
}
function AA(t, e, u = !0, r = 1 / 0) {
  return su(Lr.tag_type(t), e, u, r);
}
function lA(t) {
  let e = t.length;
  for (; --e >= 0; ) {
    let u = t[e];
    if (e > 0 && t.lastIndexOf(u, e - 1) >= 0) {
      t.splice(e, 1);
      continue;
    }
    for (let r = u.parent; r; r = r.parent)
      if (t.includes(r)) {
        t.splice(e, 1);
        break;
      }
  }
  return t;
}
var Ee;
(function (t) {
  ((t[(t.DISCONNECTED = 1)] = "DISCONNECTED"),
    (t[(t.PRECEDING = 2)] = "PRECEDING"),
    (t[(t.FOLLOWING = 4)] = "FOLLOWING"),
    (t[(t.CONTAINS = 8)] = "CONTAINS"),
    (t[(t.CONTAINED_BY = 16)] = "CONTAINED_BY"));
})(Ee || (Ee = {}));
function Oo(t, e) {
  let u = [],
    r = [];
  if (t === e) return 0;
  let s = $(t) ? t : t.parent;
  for (; s; ) (u.unshift(s), (s = s.parent));
  for (s = $(e) ? e : e.parent; s; ) (r.unshift(s), (s = s.parent));
  let i = Math.min(u.length, r.length),
    n = 0;
  for (; n < i && u[n] === r[n]; ) n++;
  if (n === 0) return Ee.DISCONNECTED;
  let o = u[n - 1],
    a = o.children,
    c = u[n],
    d = r[n];
  return a.indexOf(c) > a.indexOf(d)
    ? o === e
      ? Ee.FOLLOWING | Ee.CONTAINED_BY
      : Ee.FOLLOWING
    : o === t
      ? Ee.PRECEDING | Ee.CONTAINS
      : Ee.PRECEDING;
}
function dA(t) {
  return (
    (t = t.filter((e, u, r) => !r.includes(e, u + 1))),
    t.sort((e, u) => {
      let r = Oo(e, u);
      return r & Ee.PRECEDING ? -1 : r & Ee.FOLLOWING ? 1 : 0;
    }),
    t
  );
}
function Gu(t) {
  let e = Gr(mA, t);
  return e ? (e.name === "feed" ? hA(e) : fA(e)) : null;
}
function hA(t) {
  var e;
  let u = t.children,
    r = {
      type: "atom",
      items: Ft("entry", u).map((n) => {
        var o;
        let { children: a } = n,
          c = { media: Lo(a) };
        (ae(c, "id", "id", a), ae(c, "title", "title", a));
        let d = (o = Gr("link", a)) === null || o === void 0 ? void 0 : o.attribs.href;
        d && (c.link = d);
        let m = yt("summary", a) || yt("content", a);
        m && (c.description = m);
        let x = yt("updated", a);
        return (x && (c.pubDate = new Date(x)), c);
      }),
    };
  (ae(r, "id", "id", u), ae(r, "title", "title", u));
  let s = (e = Gr("link", u)) === null || e === void 0 ? void 0 : e.attribs.href;
  (s && (r.link = s), ae(r, "description", "subtitle", u));
  let i = yt("updated", u);
  return (i && (r.updated = new Date(i)), ae(r, "author", "email", u, !0), r);
}
function fA(t) {
  var e, u;
  let r =
      (u = (e = Gr("channel", t.children)) === null || e === void 0 ? void 0 : e.children) !==
        null && u !== void 0
        ? u
        : [],
    s = {
      type: t.name.substr(0, 3),
      id: "",
      items: Ft("item", t.children).map((n) => {
        let { children: o } = n,
          a = { media: Lo(o) };
        (ae(a, "id", "guid", o),
          ae(a, "title", "title", o),
          ae(a, "link", "link", o),
          ae(a, "description", "description", o));
        let c = yt("pubDate", o) || yt("dc:date", o);
        return (c && (a.pubDate = new Date(c)), a);
      }),
    };
  (ae(s, "title", "title", r), ae(s, "link", "link", r), ae(s, "description", "description", r));
  let i = yt("lastBuildDate", r);
  return (i && (s.updated = new Date(i)), ae(s, "author", "managingEditor", r, !0), s);
}
var pA = ["url", "type", "lang"],
  gA = [
    "fileSize",
    "bitrate",
    "framerate",
    "samplingrate",
    "channels",
    "duration",
    "height",
    "width",
  ];
function Lo(t) {
  return Ft("media:content", t).map((e) => {
    let { attribs: u } = e,
      r = { medium: u.medium, isDefault: !!u.isDefault };
    for (let s of pA) u[s] && (r[s] = u[s]);
    for (let s of gA) u[s] && (r[s] = parseInt(u[s], 10));
    return (u.expression && (r.expression = u.expression), r);
  });
}
function Gr(t, e) {
  return Ft(t, e, !0, 1)[0];
}
function yt(t, e, u = !1) {
  return Ou(Ft(t, e, u, 1)).trim();
}
function ae(t, e, u, r, s = !1) {
  let i = yt(u, r, s);
  i && (t[e] = i);
}
function mA(t) {
  return t === "rss" || t === "feed" || t === "rdf:RDF";
}
function Go(t, e) {
  let u = new st(void 0, e);
  return (new Ct(u, e).end(t), u.root);
}
function Qo(t, e) {
  return Go(t, e).children;
}
function bA(t, e, u) {
  let r = new st((s) => t(s, r.root), e, u);
  return new Ct(r, e);
}
function SA(t, e, u) {
  let r = new st(t, e, u);
  return new Ct(r, e);
}
var xA = { xmlMode: !0 };
function CA(t, e = xA) {
  return Gu(Qo(t, e));
}
var Ho = new Set([
    "ARTICLE",
    "ASIDE",
    "BLOCKQUOTE",
    "BODY",
    "BR",
    "BUTTON",
    "CANVAS",
    "CAPTION",
    "COL",
    "COLGROUP",
    "DD",
    "DIV",
    "DL",
    "DT",
    "EMBED",
    "FIELDSET",
    "FIGCAPTION",
    "FIGURE",
    "FOOTER",
    "FORM",
    "H1",
    "H2",
    "H3",
    "H4",
    "H5",
    "H6",
    "LI",
    "UL",
    "OL",
    "P",
  ]),
  tn = -1,
  un = 1,
  rn = 4,
  sn = 8,
  nn = 128,
  Ko = 1,
  on = 2,
  an = 4,
  Uo = 8,
  Wo = 16,
  Yo = 32,
  kt = "http://www.w3.org/2000/svg";
var {
  assign: Jo,
  create: Vo,
  defineProperties: qo,
  entries: Zo,
  getOwnPropertyDescriptors: qh,
  keys: Po,
  setPrototypeOf: H,
} = Object;
var Re = String;
var K = (t) => (t.nodeType === 1 ? t[g] : t),
  ye = ({ ownerDocument: t }) => t[Be].ignoreCase,
  ce = (t, e) => {
    ((t[p] = e), (e[T] = t));
  },
  Qu = (t, e, u) => {
    (ce(t, e), ce(K(e), u));
  },
  cn = (t, e, u, r) => {
    (ce(t, e), ce(K(u), r));
  },
  nt = (t, e, u) => {
    (ce(t, e), ce(e, u));
  },
  Hu = ({ localName: t, ownerDocument: e }) => (e[Be].ignoreCase ? t.toUpperCase() : t),
  Qr = (t, e) => {
    (t && (t[p] = e), e && (e[T] = t));
  },
  Hr = (t, e) => {
    let u = t.createDocumentFragment(),
      r = t.createElement("");
    r.innerHTML = e;
    let { firstChild: s, lastChild: i } = r;
    if (s) {
      cn(u, s, i, u[g]);
      let n = s;
      do n.parentNode = u;
      while (n !== i && (n = K(n)[p]));
    }
    return u;
  };
var Je = new WeakMap();
var Ur = !1,
  Ot = new WeakMap(),
  ot = new WeakMap(),
  Lt = (t, e, u, r) => {
    Ur &&
      ot.has(t) &&
      t.attributeChangedCallback &&
      t.constructor.observedAttributes.includes(e) &&
      t.attributeChangedCallback(e, u, r);
  },
  jo = (t, e) => (u) => {
    if (ot.has(u)) {
      let r = ot.get(u);
      r.connected !== e && u.isConnected === e && ((r.connected = e), t in u && u[t]());
    }
  },
  _o = jo("connectedCallback", !0),
  Ku = (t) => {
    if (Ur) {
      (_o(t), Je.has(t) && (t = Je.get(t).shadowRoot));
      let { [p]: e, [g]: u } = t;
      for (; e !== u; ) (e.nodeType === 1 && _o(e), (e = e[p]));
    }
  },
  Xo = jo("disconnectedCallback", !1),
  zo = (t) => {
    if (Ur) {
      (Xo(t), Je.has(t) && (t = Je.get(t).shadowRoot));
      let { [p]: e, [g]: u } = t;
      for (; e !== u; ) (e.nodeType === 1 && Xo(e), (e = e[p]));
    }
  },
  Kr = class {
    constructor(e) {
      ((this.ownerDocument = e),
        (this.registry = new Map()),
        (this.waiting = new Map()),
        (this.active = !1));
    }
    define(e, u, r = {}) {
      let { ownerDocument: s, registry: i, waiting: n } = this;
      if (i.has(e)) throw new Error("unable to redefine " + e);
      if (Ot.has(u)) throw new Error("unable to redefine the same class: " + u);
      this.active = Ur = !0;
      let { extends: o } = r;
      Ot.set(u, { ownerDocument: s, options: { is: o ? e : "" }, localName: o || e });
      let a = o ? (c) => c.localName === o && c.getAttribute("is") === e : (c) => c.localName === e;
      if ((i.set(e, { Class: u, check: a }), n.has(e))) {
        for (let c of n.get(e)) c(u);
        n.delete(e);
      }
      s.querySelectorAll(o ? `${o}[is="${e}"]` : e).forEach(this.upgrade, this);
    }
    upgrade(e) {
      if (ot.has(e)) return;
      let { ownerDocument: u, registry: r } = this,
        s = e.getAttribute("is") || e.localName;
      if (r.has(s)) {
        let { Class: i, check: n } = r.get(s);
        if (n(e)) {
          let { attributes: o, isConnected: a } = e;
          for (let d of o) e.removeAttributeNode(d);
          let c = Zo(e);
          for (let [d] of c) delete e[d];
          (H(e, i.prototype),
            (u[xt] = { element: e, values: c }),
            new i(u, s),
            ot.set(e, { connected: a }));
          for (let d of o) e.setAttributeNode(d);
          a && e.connectedCallback && e.connectedCallback();
        }
      }
    }
    whenDefined(e) {
      let { registry: u, waiting: r } = this;
      return new Promise((s) => {
        u.has(e) ? s(u.get(e).Class) : (r.has(e) || r.set(e, []), r.get(e).push(s));
      });
    }
    get(e) {
      let u = this.registry.get(e);
      return u && u.Class;
    }
    getName(e) {
      if (Ot.has(e)) {
        let { localName: u } = Ot.get(e);
        return u;
      }
      return null;
    }
  };
var { Parser: EA } = en,
  $o = !0,
  Gt = (t, e, u) => {
    let r = t[g];
    return ((e.parentNode = t), Qu(r[T], e, r), u && e.nodeType === 1 && Ku(e), e);
  },
  yA = (t, e, u, r, s) => {
    ((u[y] = r),
      (u.ownerElement = t),
      nt(e[T], u, e),
      u.name === "class" && (t.className = r),
      s && Lt(t, u.name, null, r));
  };
var Wr = (t, e, u) => {
  let { active: r, registry: s } = t[se],
    i = t,
    n = null,
    o = !1;
  $o = !1;
  let a = new EA(
    {
      onprocessinginstruction(c, d) {
        c.toLowerCase() === "!doctype" && (t.doctype = d.slice(c.length).trim());
      },
      onopentag(c, d) {
        let m = !0;
        if (e) {
          if (n) ((i = Gt(i, t.createElementNS(kt, c), r)), (i.ownerSVGElement = n), (m = !1));
          else if (c === "svg" || c === "SVG")
            ((n = t.createElementNS(kt, c)), (i = Gt(i, n, r)), (m = !1));
          else if (r) {
            let B = c.includes("-") ? c : d.is || "";
            if (B && s.has(B)) {
              let { Class: W } = s.get(B);
              ((i = Gt(i, new W(), r)), delete d.is, (m = !1));
            }
          }
        }
        m && (i = Gt(i, t.createElement(c), !1));
        let x = i[g];
        for (let B of Po(d)) yA(i, x, t.createAttribute(B), d[B], r);
      },
      oncomment(c) {
        Gt(i, t.createComment(c), r);
      },
      ontext(c) {
        o ? Gt(i, t.createCDATASection(c), r) : Gt(i, t.createTextNode(c), r);
      },
      oncdatastart() {
        o = !0;
      },
      oncdataend() {
        o = !1;
      },
      onclosetag() {
        (e && i === n && (n = null), (i = i.parentNode));
      },
    },
    { lowerCaseAttributeNames: !1, decodeEntities: !0, xmlMode: !e },
  );
  return (a.write(u), a.end(), ($o = !0), t);
};
var nu = new Map(),
  E = (t, e) => {
    for (let u of [].concat(t)) (nu.set(u, e), nu.set(u.toUpperCase(), e));
  };
var ea = ({ [p]: t, [g]: e }, u) => {
    for (; t !== e; ) {
      switch (t.nodeType) {
        case 2:
          An(t, u);
          break;
        case 3:
        case 8:
        case 4:
          ln(t, u);
          break;
        case 1:
          (hn(t, u), (t = K(t)));
          break;
        case 10:
          dn(t, u);
          break;
      }
      t = t[p];
    }
    let r = u.length - 1,
      s = u[r];
    typeof s == "number" && s < 0 ? (u[r] += -1) : u.push(-1);
  },
  An = (t, e) => {
    e.push(2, t.name);
    let u = t[y].trim();
    u && e.push(u);
  },
  ln = (t, e) => {
    let u = t[y];
    u.trim() && e.push(t.nodeType, u);
  },
  ta = (t, e) => {
    (e.push(t.nodeType), ea(t, e));
  },
  dn = ({ name: t, publicId: e, systemId: u }, r) => {
    (r.push(10, t), e && r.push(e), u && r.push(u));
  },
  hn = (t, e) => {
    (e.push(1, t.localName), ea(t, e));
  };
var ra = (t, e, u, r, s, i, n) => ({
    type: t,
    target: e,
    addedNodes: r,
    removedNodes: s,
    attributeName: i,
    oldValue: n,
    previousSibling: u?.previousSibling || null,
    nextSibling: u?.nextSibling || null,
  }),
  ua = (t, e, u, r, s, i) => {
    if (!r || r.includes(u)) {
      let { callback: n, records: o, scheduled: a } = t;
      (o.push(ra("attributes", e, null, [], [], u, s ? i : void 0)),
        a ||
          ((t.scheduled = !0),
          Promise.resolve().then(() => {
            ((t.scheduled = !1), n(o.splice(0), t));
          })));
    }
  },
  Uu = (t, e, u) => {
    let { ownerDocument: r } = t,
      { active: s, observers: i } = r[We];
    if (s) {
      for (let n of i)
        for (let [
          o,
          { childList: a, subtree: c, attributes: d, attributeFilter: m, attributeOldValue: x },
        ] of n.nodes)
          if (a) {
            if ((c && (o === r || o.contains(t))) || (!c && o.children.includes(t))) {
              ua(n, t, e, m, x, u);
              break;
            }
          } else if (d && o === t) {
            ua(n, t, e, m, x, u);
            break;
          }
    }
  },
  wt = (t, e) => {
    let { ownerDocument: u } = t,
      { active: r, observers: s } = u[We];
    if (r) {
      for (let i of s)
        for (let [n, { subtree: o, childList: a, characterData: c }] of i.nodes)
          if (
            a &&
            ((e && (n === e || (o && n.contains(e)))) ||
              (!e &&
                ((o && (n === u || n.contains(t))) ||
                  (!o && n[c ? "childNodes" : "children"].includes(t)))))
          ) {
            let { callback: d, records: m, scheduled: x } = i;
            (m.push(ra("childList", n, t, e ? [] : [t], e ? [t] : [])),
              x ||
                ((i.scheduled = !0),
                Promise.resolve().then(() => {
                  ((i.scheduled = !1), d(m.splice(0), i));
                })));
            break;
          }
    }
  },
  Yr = class {
    constructor(e) {
      let u = new Set();
      ((this.observers = u),
        (this.active = !1),
        (this.class = class {
          constructor(s) {
            ((this.callback = s),
              (this.nodes = new Map()),
              (this.records = []),
              (this.scheduled = !1));
          }
          disconnect() {
            (this.records.splice(0), this.nodes.clear(), u.delete(this), (e[We].active = !!u.size));
          }
          observe(
            s,
            i = {
              subtree: !1,
              childList: !1,
              attributes: !1,
              attributeFilter: null,
              attributeOldValue: !1,
              characterData: !1,
            },
          ) {
            (("attributeOldValue" in i || "attributeFilter" in i) && (i.attributes = !0),
              (i.childList = !!i.childList),
              (i.subtree = !!i.subtree),
              this.nodes.set(s, i),
              u.add(this),
              (e[We].active = !0));
          }
          takeRecords() {
            return this.records.splice(0);
          }
        }));
    }
  };
var sa = new Set([
    "allowfullscreen",
    "allowpaymentrequest",
    "async",
    "autofocus",
    "autoplay",
    "checked",
    "class",
    "contenteditable",
    "controls",
    "default",
    "defer",
    "disabled",
    "draggable",
    "formnovalidate",
    "hidden",
    "id",
    "ismap",
    "itemscope",
    "loop",
    "multiple",
    "muted",
    "nomodule",
    "novalidate",
    "open",
    "playsinline",
    "readonly",
    "required",
    "reversed",
    "selected",
    "style",
    "truespeed",
  ]),
  Wu = (t, e) => {
    let { [y]: u, name: r } = e;
    ((e.ownerElement = t),
      nt(t, e, t[p]),
      r === "class" && (t.className = u),
      Uu(t, r, null),
      Lt(t, r, null, u));
  },
  fn = (t, e) => {
    let { [y]: u, name: r } = e;
    (ce(e[T], e[p]),
      (e.ownerElement = e[T] = e[p] = null),
      r === "class" && (t[bt] = null),
      Uu(t, r, u),
      Lt(t, r, u, null));
  },
  C = {
    get(t, e) {
      return t.hasAttribute(e);
    },
    set(t, e, u) {
      u ? t.setAttribute(e, "") : t.removeAttribute(e);
    },
  },
  Me = {
    get(t, e) {
      return parseFloat(t.getAttribute(e) || 0);
    },
    set(t, e, u) {
      t.setAttribute(e, u);
    },
  },
  h = {
    get(t, e) {
      return t.getAttribute(e) || "";
    },
    set(t, e, u) {
      t.setAttribute(e, u);
    },
  };
var Jr = new WeakMap();
function wA(t, e) {
  return (
    typeof e == "function" ? e.call(t.target, t) : e.handleEvent(t), t._stopImmediatePropagationFlag
  );
}
function IA({ currentTarget: t, target: e }) {
  let u = Jr.get(t);
  if (u && u.has(this.type)) {
    let r = u.get(this.type);
    (t === e ? (this.eventPhase = this.AT_TARGET) : (this.eventPhase = this.BUBBLING_PHASE),
      (this.currentTarget = t),
      (this.target = e));
    for (let [s, i] of r) if ((i && i.once && r.delete(s), wA(this, s))) break;
    return (delete this.currentTarget, delete this.target, this.cancelBubble);
  }
}
var It = class {
  constructor() {
    Jr.set(this, new Map());
  }
  _getParent() {
    return null;
  }
  addEventListener(e, u, r) {
    let s = Jr.get(this);
    (s.has(e) || s.set(e, new Map()), s.get(e).set(u, r));
  }
  removeEventListener(e, u) {
    let r = Jr.get(this);
    if (r.has(e)) {
      let s = r.get(e);
      s.delete(u) && !s.size && r.delete(e);
    }
  }
  dispatchEvent(e) {
    let u = this;
    for (e.eventPhase = e.CAPTURING_PHASE; u; )
      (u.dispatchEvent && e._path.push({ currentTarget: u, target: this }),
        (u = e.bubbles && u._getParent && u._getParent()));
    return (e._path.some(IA, e), (e._path = []), (e.eventPhase = e.NONE), !e.defaultPrevented);
  }
};
var U = class extends Array {
  item(e) {
    return e < this.length ? this[e] : null;
  }
};
var ia = ({ parentNode: t }) => {
    let e = 0;
    for (; t; ) (e++, (t = t.parentNode));
    return e;
  },
  Ae = class extends It {
    static get ELEMENT_NODE() {
      return 1;
    }
    static get ATTRIBUTE_NODE() {
      return 2;
    }
    static get TEXT_NODE() {
      return 3;
    }
    static get CDATA_SECTION_NODE() {
      return 4;
    }
    static get COMMENT_NODE() {
      return 8;
    }
    static get DOCUMENT_NODE() {
      return 9;
    }
    static get DOCUMENT_FRAGMENT_NODE() {
      return 11;
    }
    static get DOCUMENT_TYPE_NODE() {
      return 10;
    }
    constructor(e, u, r) {
      (super(),
        (this.ownerDocument = e),
        (this.localName = u),
        (this.nodeType = r),
        (this.parentNode = null),
        (this[p] = null),
        (this[T] = null));
    }
    get ELEMENT_NODE() {
      return 1;
    }
    get ATTRIBUTE_NODE() {
      return 2;
    }
    get TEXT_NODE() {
      return 3;
    }
    get CDATA_SECTION_NODE() {
      return 4;
    }
    get COMMENT_NODE() {
      return 8;
    }
    get DOCUMENT_NODE() {
      return 9;
    }
    get DOCUMENT_FRAGMENT_NODE() {
      return 11;
    }
    get DOCUMENT_TYPE_NODE() {
      return 10;
    }
    get baseURI() {
      let e = this.nodeType === 9 ? this : this.ownerDocument;
      if (e) {
        let u = e.querySelector("base");
        if (u) return u.getAttribute("href");
        let { location: r } = e.defaultView;
        if (r) return r.href;
      }
      return null;
    }
    get isConnected() {
      return !1;
    }
    get nodeName() {
      return this.localName;
    }
    get parentElement() {
      return null;
    }
    get previousSibling() {
      return null;
    }
    get previousElementSibling() {
      return null;
    }
    get nextSibling() {
      return null;
    }
    get nextElementSibling() {
      return null;
    }
    get childNodes() {
      return new U();
    }
    get firstChild() {
      return null;
    }
    get lastChild() {
      return null;
    }
    get nodeValue() {
      return null;
    }
    set nodeValue(e) {}
    get textContent() {
      return null;
    }
    set textContent(e) {}
    normalize() {}
    cloneNode() {
      return null;
    }
    contains() {
      return !1;
    }
    insertBefore(e, u) {
      return e;
    }
    appendChild(e) {
      return e;
    }
    replaceChild(e, u) {
      return u;
    }
    removeChild(e) {
      return e;
    }
    toString() {
      return "";
    }
    hasChildNodes() {
      return !!this.lastChild;
    }
    isSameNode(e) {
      return this === e;
    }
    compareDocumentPosition(e) {
      let u = 0;
      if (this !== e) {
        let r = ia(this),
          s = ia(e);
        if (r < s) ((u += an), this.contains(e) && (u += Wo));
        else if (s < r) ((u += on), e.contains(this) && (u += Uo));
        else if (r && s) {
          let { childNodes: i } = this.parentNode;
          i.indexOf(this) < i.indexOf(e) ? (u += an) : (u += on);
        }
        (!r || !s) && ((u += Yo), (u += Ko));
      }
      return u;
    }
    isEqualNode(e) {
      if (this === e) return !0;
      if (this.nodeType === e.nodeType) {
        switch (this.nodeType) {
          case 9:
          case 11: {
            let u = this.childNodes,
              r = e.childNodes;
            return u.length === r.length && u.every((s, i) => s.isEqualNode(r[i]));
          }
        }
        return this.toString() === e.toString();
      }
      return !1;
    }
    _getParent() {
      return this.parentNode;
    }
    getRootNode() {
      let e = this;
      for (; e.parentNode; ) e = e.parentNode;
      return e;
    }
  };
var { replace: NA } = "",
  TA = /[<>&\xA0]/g,
  DA = { "\xA0": "&#160;", "&": "&amp;", "<": "&lt;", ">": "&gt;" },
  vA = (t) => DA[t],
  ou = (t) => NA.call(t, TA, vA);
var BA = /"/g,
  Ie = class t extends Ae {
    constructor(e, u, r = "") {
      (super(e, u, 2),
        (this.ownerElement = null),
        (this.name = Re(u)),
        (this[y] = Re(r)),
        (this[jt] = !1));
    }
    get value() {
      return this[y];
    }
    set value(e) {
      let { [y]: u, name: r, ownerElement: s } = this;
      ((this[y] = Re(e)), (this[jt] = !0), s && (Uu(s, r, u), Lt(s, r, u, this[y])));
    }
    cloneNode() {
      let { ownerDocument: e, name: u, [y]: r } = this;
      return new t(e, u, r);
    }
    toString() {
      let { name: e, [y]: u } = this;
      if (sa.has(e) && !u) return ye(this) ? e : `${e}=""`;
      let r = (ye(this) ? u : ou(u)).replace(BA, "&quot;");
      return `${e}="${r}"`;
    }
    toJSON() {
      let e = [];
      return (An(this, e), e);
    }
  };
var Vr = ({ ownerDocument: t, parentNode: e }) => {
    for (; e; ) {
      if (e === t) return !0;
      e = e.parentNode || e.host;
    }
    return !1;
  },
  qr = ({ parentNode: t }) => {
    if (t)
      switch (t.nodeType) {
        case 9:
        case 11:
          return null;
      }
    return t;
  },
  at = ({ [T]: t }) => {
    switch (t ? t.nodeType : 0) {
      case -1:
        return t[J];
      case 3:
      case 8:
      case 4:
        return t;
    }
    return null;
  },
  ke = (t) => {
    let e = K(t)[p];
    return e && (e.nodeType === -1 ? null : e);
  };
var au = (t) => {
    let e = ke(t);
    for (; e && e.nodeType !== 1; ) e = ke(e);
    return e;
  },
  Zr = (t) => {
    let e = at(t);
    for (; e && e.nodeType !== 1; ) e = at(e);
    return e;
  };
var pn = (t, e) => {
    let u = t.createDocumentFragment();
    return (u.append(...e), u);
  },
  Pr = (t, e) => {
    let { ownerDocument: u, parentNode: r } = t;
    r && r.insertBefore(pn(u, e), t);
  },
  _r = (t, e) => {
    let { ownerDocument: u, parentNode: r } = t;
    r && r.insertBefore(pn(u, e), K(t)[p]);
  },
  Yu = (t, e) => {
    let { ownerDocument: u, parentNode: r } = t;
    r && (e.includes(t) && Yu(t, [(t = t.cloneNode())]), r.insertBefore(pn(u, e), t), t.remove());
  },
  Xr = (t, e, u) => {
    let { parentNode: r, nodeType: s } = e;
    ((t || u) && (Qr(t, u), (e[T] = null), (K(e)[p] = null)),
      r && ((e.parentNode = null), wt(e, r), s === 1 && zo(e)));
  };
var Oe = class extends Ae {
  constructor(e, u, r, s) {
    (super(e, u, r), (this[y] = Re(s)));
  }
  get isConnected() {
    return Vr(this);
  }
  get parentElement() {
    return qr(this);
  }
  get previousSibling() {
    return at(this);
  }
  get nextSibling() {
    return ke(this);
  }
  get previousElementSibling() {
    return Zr(this);
  }
  get nextElementSibling() {
    return au(this);
  }
  before(...e) {
    Pr(this, e);
  }
  after(...e) {
    _r(this, e);
  }
  replaceWith(...e) {
    Yu(this, e);
  }
  remove() {
    Xr(this[T], this, this[p]);
  }
  get data() {
    return this[y];
  }
  set data(e) {
    ((this[y] = Re(e)), wt(this, this.parentNode));
  }
  get nodeValue() {
    return this.data;
  }
  set nodeValue(e) {
    this.data = e;
  }
  get textContent() {
    return this.data;
  }
  set textContent(e) {
    this.data = e;
  }
  get length() {
    return this.data.length;
  }
  substringData(e, u) {
    return this.data.substr(e, u);
  }
  appendData(e) {
    this.data += e;
  }
  insertData(e, u) {
    let { data: r } = this;
    this.data = r.slice(0, e) + u + r.slice(e);
  }
  deleteData(e, u) {
    let { data: r } = this;
    this.data = r.slice(0, e) + r.slice(e + u);
  }
  replaceData(e, u, r) {
    let { data: s } = this;
    this.data = s.slice(0, e) + r + s.slice(e + u);
  }
  toJSON() {
    let e = [];
    return (ln(this, e), e);
  }
};
var Nt = class t extends Oe {
  constructor(e, u = "") {
    super(e, "#cdatasection", 4, u);
  }
  cloneNode() {
    let { ownerDocument: e, [y]: u } = this;
    return new t(e, u);
  }
  toString() {
    return `<![CDATA[${this[y]}]]>`;
  }
};
var Tt = class t extends Oe {
  constructor(e, u = "") {
    super(e, "#comment", 8, u);
  }
  cloneNode() {
    let { ownerDocument: e, [y]: u } = this;
    return new t(e, u);
  }
  toString() {
    return `<!--${this[y]}-->`;
  }
};
var vn = Ce(Qt(), 1);
var Le = Ce(Vu(), 1),
  At = Ce(Qt(), 1);
var ie = Ce(Vu(), 1),
  xa = new Map([
    [ie.SelectorType.Universal, 50],
    [ie.SelectorType.Tag, 30],
    [ie.SelectorType.Attribute, 1],
    [ie.SelectorType.Pseudo, 0],
  ]);
function qu(t) {
  return !xa.has(t.type);
}
var VA = new Map([
  [ie.AttributeAction.Exists, 10],
  [ie.AttributeAction.Equals, 8],
  [ie.AttributeAction.Not, 7],
  [ie.AttributeAction.Start, 6],
  [ie.AttributeAction.End, 6],
  [ie.AttributeAction.Any, 5],
]);
function mn(t) {
  let e = t.map(Ca);
  for (let u = 1; u < t.length; u++) {
    let r = e[u];
    if (!(r < 0))
      for (let s = u - 1; s >= 0 && r < e[s]; s--) {
        let i = t[s + 1];
        ((t[s + 1] = t[s]), (t[s] = i), (e[s + 1] = e[s]), (e[s] = r));
      }
  }
}
function Ca(t) {
  var e, u;
  let r = (e = xa.get(t.type)) !== null && e !== void 0 ? e : -1;
  return (
    t.type === ie.SelectorType.Attribute
      ? ((r = (u = VA.get(t.action)) !== null && u !== void 0 ? u : 4),
        t.action === ie.AttributeAction.Equals && t.name === "id" && (r = 9),
        t.ignoreCase && (r >>= 1))
      : t.type === ie.SelectorType.Pseudo &&
        (t.data
          ? t.name === "has" || t.name === "contains"
            ? (r = 0)
            : Array.isArray(t.data)
              ? ((r = Math.min(...t.data.map((s) => Math.min(...s.map(Ca))))), r < 0 && (r = 0))
              : (r = 2)
          : (r = 3)),
    r
  );
}
var Zu = Ce(Qt(), 1),
  qA = /[-[\]{}()*+?.,\\^$|#\s]/g;
function Ea(t) {
  return t.replace(qA, "\\$&");
}
var ZA = new Set([
  "accept",
  "accept-charset",
  "align",
  "alink",
  "axis",
  "bgcolor",
  "charset",
  "checked",
  "clear",
  "codetype",
  "color",
  "compact",
  "declare",
  "defer",
  "dir",
  "direction",
  "disabled",
  "enctype",
  "face",
  "frame",
  "hreflang",
  "http-equiv",
  "lang",
  "language",
  "link",
  "media",
  "method",
  "multiple",
  "nohref",
  "noresize",
  "noshade",
  "nowrap",
  "readonly",
  "rel",
  "rev",
  "rules",
  "scope",
  "scrolling",
  "selected",
  "shape",
  "target",
  "text",
  "type",
  "valign",
  "valuetype",
  "vlink",
]);
function Ht(t, e) {
  return typeof t.ignoreCase == "boolean"
    ? t.ignoreCase
    : t.ignoreCase === "quirks"
      ? !!e.quirksMode
      : !e.xmlMode && ZA.has(t.name);
}
var ya = {
  equals(t, e, u) {
    let { adapter: r } = u,
      { name: s } = e,
      { value: i } = e;
    return Ht(e, u)
      ? ((i = i.toLowerCase()),
        (n) => {
          let o = r.getAttributeValue(n, s);
          return o != null && o.length === i.length && o.toLowerCase() === i && t(n);
        })
      : (n) => r.getAttributeValue(n, s) === i && t(n);
  },
  hyphen(t, e, u) {
    let { adapter: r } = u,
      { name: s } = e,
      { value: i } = e,
      n = i.length;
    return Ht(e, u)
      ? ((i = i.toLowerCase()),
        function (a) {
          let c = r.getAttributeValue(a, s);
          return (
            c != null &&
            (c.length === n || c.charAt(n) === "-") &&
            c.substr(0, n).toLowerCase() === i &&
            t(a)
          );
        })
      : function (a) {
          let c = r.getAttributeValue(a, s);
          return (
            c != null && (c.length === n || c.charAt(n) === "-") && c.substr(0, n) === i && t(a)
          );
        };
  },
  element(t, e, u) {
    let { adapter: r } = u,
      { name: s, value: i } = e;
    if (/\s/.test(i)) return Zu.default.falseFunc;
    let n = new RegExp(`(?:^|\\s)${Ea(i)}(?:$|\\s)`, Ht(e, u) ? "i" : "");
    return function (a) {
      let c = r.getAttributeValue(a, s);
      return c != null && c.length >= i.length && n.test(c) && t(a);
    };
  },
  exists(t, { name: e }, { adapter: u }) {
    return (r) => u.hasAttrib(r, e) && t(r);
  },
  start(t, e, u) {
    let { adapter: r } = u,
      { name: s } = e,
      { value: i } = e,
      n = i.length;
    return n === 0
      ? Zu.default.falseFunc
      : Ht(e, u)
        ? ((i = i.toLowerCase()),
          (o) => {
            let a = r.getAttributeValue(o, s);
            return a != null && a.length >= n && a.substr(0, n).toLowerCase() === i && t(o);
          })
        : (o) => {
            var a;
            return (
              !!(!((a = r.getAttributeValue(o, s)) === null || a === void 0) && a.startsWith(i)) &&
              t(o)
            );
          };
  },
  end(t, e, u) {
    let { adapter: r } = u,
      { name: s } = e,
      { value: i } = e,
      n = -i.length;
    return n === 0
      ? Zu.default.falseFunc
      : Ht(e, u)
        ? ((i = i.toLowerCase()),
          (o) => {
            var a;
            return (
              ((a = r.getAttributeValue(o, s)) === null || a === void 0
                ? void 0
                : a.substr(n).toLowerCase()) === i && t(o)
            );
          })
        : (o) => {
            var a;
            return (
              !!(!((a = r.getAttributeValue(o, s)) === null || a === void 0) && a.endsWith(i)) &&
              t(o)
            );
          };
  },
  any(t, e, u) {
    let { adapter: r } = u,
      { name: s, value: i } = e;
    if (i === "") return Zu.default.falseFunc;
    if (Ht(e, u)) {
      let n = new RegExp(Ea(i), "i");
      return function (a) {
        let c = r.getAttributeValue(a, s);
        return c != null && c.length >= i.length && n.test(c) && t(a);
      };
    }
    return (n) => {
      var o;
      return (
        !!(!((o = r.getAttributeValue(n, s)) === null || o === void 0) && o.includes(i)) && t(n)
      );
    };
  },
  not(t, e, u) {
    let { adapter: r } = u,
      { name: s } = e,
      { value: i } = e;
    return i === ""
      ? (n) => !!r.getAttributeValue(n, s) && t(n)
      : Ht(e, u)
        ? ((i = i.toLowerCase()),
          (n) => {
            let o = r.getAttributeValue(n, s);
            return (o == null || o.length !== i.length || o.toLowerCase() !== i) && t(n);
          })
        : (n) => r.getAttributeValue(n, s) !== i && t(n);
  },
};
var Ta = Ce(Vu(), 1);
var PA = new Set([9, 10, 12, 13, 32]),
  wa = 48,
  _A = 57;
function Ia(t) {
  if (((t = t.trim().toLowerCase()), t === "even")) return [2, 0];
  if (t === "odd") return [2, 1];
  let e = 0,
    u = 0,
    r = i(),
    s = n();
  if (
    (e < t.length &&
      t.charAt(e) === "n" &&
      (e++, (u = r * (s ?? 1)), o(), e < t.length ? ((r = i()), o(), (s = n())) : (r = s = 0)),
    s === null || e < t.length)
  )
    throw new Error(`n-th rule couldn't be parsed ('${t}')`);
  return [u, r * s];
  function i() {
    return t.charAt(e) === "-" ? (e++, -1) : (t.charAt(e) === "+" && e++, 1);
  }
  function n() {
    let a = e,
      c = 0;
    for (; e < t.length && t.charCodeAt(e) >= wa && t.charCodeAt(e) <= _A; )
      ((c = c * 10 + (t.charCodeAt(e) - wa)), e++);
    return e === a ? null : c;
  }
  function o() {
    for (; e < t.length && PA.has(t.charCodeAt(e)); ) e++;
  }
}
var bn = Ce(Qt(), 1);
function Na(t) {
  let e = t[0],
    u = t[1] - 1;
  if (u < 0 && e <= 0) return bn.default.falseFunc;
  if (e === -1) return (i) => i <= u;
  if (e === 0) return (i) => i === u;
  if (e === 1) return u < 0 ? bn.default.trueFunc : (i) => i >= u;
  let r = Math.abs(e),
    s = ((u % r) + r) % r;
  return e > 1 ? (i) => i >= u && i % r === s : (i) => i <= u && i % r === s;
}
function du(t) {
  return Na(Ia(t));
}
var le = Ce(Qt(), 1);
function $r(t, e) {
  return (u) => {
    let r = e.getParent(u);
    return r != null && e.isTag(r) && t(u);
  };
}
var Pu = {
  contains(t, e, { adapter: u }) {
    return function (s) {
      return t(s) && u.getText(s).includes(e);
    };
  },
  icontains(t, e, { adapter: u }) {
    let r = e.toLowerCase();
    return function (i) {
      return t(i) && u.getText(i).toLowerCase().includes(r);
    };
  },
  "nth-child"(t, e, { adapter: u, equals: r }) {
    let s = du(e);
    return s === le.default.falseFunc
      ? le.default.falseFunc
      : s === le.default.trueFunc
        ? $r(t, u)
        : function (n) {
            let o = u.getSiblings(n),
              a = 0;
            for (let c = 0; c < o.length && !r(n, o[c]); c++) u.isTag(o[c]) && a++;
            return s(a) && t(n);
          };
  },
  "nth-last-child"(t, e, { adapter: u, equals: r }) {
    let s = du(e);
    return s === le.default.falseFunc
      ? le.default.falseFunc
      : s === le.default.trueFunc
        ? $r(t, u)
        : function (n) {
            let o = u.getSiblings(n),
              a = 0;
            for (let c = o.length - 1; c >= 0 && !r(n, o[c]); c--) u.isTag(o[c]) && a++;
            return s(a) && t(n);
          };
  },
  "nth-of-type"(t, e, { adapter: u, equals: r }) {
    let s = du(e);
    return s === le.default.falseFunc
      ? le.default.falseFunc
      : s === le.default.trueFunc
        ? $r(t, u)
        : function (n) {
            let o = u.getSiblings(n),
              a = 0;
            for (let c = 0; c < o.length; c++) {
              let d = o[c];
              if (r(n, d)) break;
              u.isTag(d) && u.getName(d) === u.getName(n) && a++;
            }
            return s(a) && t(n);
          };
  },
  "nth-last-of-type"(t, e, { adapter: u, equals: r }) {
    let s = du(e);
    return s === le.default.falseFunc
      ? le.default.falseFunc
      : s === le.default.trueFunc
        ? $r(t, u)
        : function (n) {
            let o = u.getSiblings(n),
              a = 0;
            for (let c = o.length - 1; c >= 0; c--) {
              let d = o[c];
              if (r(n, d)) break;
              u.isTag(d) && u.getName(d) === u.getName(n) && a++;
            }
            return s(a) && t(n);
          };
  },
  root(t, e, { adapter: u }) {
    return (r) => {
      let s = u.getParent(r);
      return (s == null || !u.isTag(s)) && t(r);
    };
  },
  scope(t, e, u, r) {
    let { equals: s } = u;
    return !r || r.length === 0
      ? Pu.root(t, e, u)
      : r.length === 1
        ? (i) => s(r[0], i) && t(i)
        : (i) => r.includes(i) && t(i);
  },
  hover: Sn("isHovered"),
  visited: Sn("isVisited"),
  active: Sn("isActive"),
};
function Sn(t) {
  return function (u, r, { adapter: s }) {
    let i = s[t];
    return typeof i != "function"
      ? le.default.falseFunc
      : function (o) {
          return i(o) && u(o);
        };
  };
}
var es = {
  empty(t, { adapter: e }) {
    return !e.getChildren(t).some((u) => e.isTag(u) || e.getText(u) !== "");
  },
  "first-child"(t, { adapter: e, equals: u }) {
    if (e.prevElementSibling) return e.prevElementSibling(t) == null;
    let r = e.getSiblings(t).find((s) => e.isTag(s));
    return r != null && u(t, r);
  },
  "last-child"(t, { adapter: e, equals: u }) {
    let r = e.getSiblings(t);
    for (let s = r.length - 1; s >= 0; s--) {
      if (u(t, r[s])) return !0;
      if (e.isTag(r[s])) break;
    }
    return !1;
  },
  "first-of-type"(t, { adapter: e, equals: u }) {
    let r = e.getSiblings(t),
      s = e.getName(t);
    for (let i = 0; i < r.length; i++) {
      let n = r[i];
      if (u(t, n)) return !0;
      if (e.isTag(n) && e.getName(n) === s) break;
    }
    return !1;
  },
  "last-of-type"(t, { adapter: e, equals: u }) {
    let r = e.getSiblings(t),
      s = e.getName(t);
    for (let i = r.length - 1; i >= 0; i--) {
      let n = r[i];
      if (u(t, n)) return !0;
      if (e.isTag(n) && e.getName(n) === s) break;
    }
    return !1;
  },
  "only-of-type"(t, { adapter: e, equals: u }) {
    let r = e.getName(t);
    return e.getSiblings(t).every((s) => u(t, s) || !e.isTag(s) || e.getName(s) !== r);
  },
  "only-child"(t, { adapter: e, equals: u }) {
    return e.getSiblings(t).every((r) => u(t, r) || !e.isTag(r));
  },
};
function xn(t, e, u, r) {
  if (u === null) {
    if (t.length > r) throw new Error(`Pseudo-class :${e} requires an argument`);
  } else if (t.length === r) throw new Error(`Pseudo-class :${e} doesn't have any arguments`);
}
var Cn = {
  "any-link": ":is(a, area, link)[href]",
  link: ":any-link:not(:visited)",
  disabled: `:is(
        :is(button, input, select, textarea, optgroup, option)[disabled],
        optgroup[disabled] > option,
        fieldset[disabled]:not(fieldset[disabled] legend:first-of-type *)
    )`,
  enabled: ":not(:disabled)",
  checked: ":is(:is(input[type=radio], input[type=checkbox])[checked], option:selected)",
  required: ":is(input, select, textarea)[required]",
  optional: ":is(input, select, textarea):not([required])",
  selected:
    "option:is([selected], select:not([multiple]):not(:has(> option[selected])) > :first-of-type)",
  checkbox: "[type=checkbox]",
  file: "[type=file]",
  password: "[type=password]",
  radio: "[type=radio]",
  reset: "[type=reset]",
  image: "[type=image]",
  submit: "[type=submit]",
  parent: ":not(:empty)",
  header: ":is(h1, h2, h3, h4, h5, h6)",
  button: ":is(button, input[type=button])",
  input: ":is(input, textarea, select, button)",
  text: "input:is(:not([type!='']), [type=text])",
};
var Ne = Ce(Qt(), 1);
var wn = {};
function In(t, e) {
  return t === Ne.default.falseFunc ? Ne.default.falseFunc : (u) => e.isTag(u) && t(u);
}
function Nn(t, e) {
  let u = e.getSiblings(t);
  if (u.length <= 1) return [];
  let r = u.indexOf(t);
  return r < 0 || r === u.length - 1 ? [] : u.slice(r + 1).filter(e.isTag);
}
function yn(t) {
  return {
    xmlMode: !!t.xmlMode,
    lowerCaseAttributeNames: !!t.lowerCaseAttributeNames,
    lowerCaseTags: !!t.lowerCaseTags,
    quirksMode: !!t.quirksMode,
    cacheResults: !!t.cacheResults,
    pseudos: t.pseudos,
    adapter: t.adapter,
    equals: t.equals,
  };
}
var En = (t, e, u, r, s) => {
    let i = s(e, yn(u), r);
    return i === Ne.default.trueFunc
      ? t
      : i === Ne.default.falseFunc
        ? Ne.default.falseFunc
        : (n) => i(n) && t(n);
  },
  ts = {
    is: En,
    matches: En,
    where: En,
    not(t, e, u, r, s) {
      let i = s(e, yn(u), r);
      return i === Ne.default.falseFunc
        ? t
        : i === Ne.default.trueFunc
          ? Ne.default.falseFunc
          : (n) => !i(n) && t(n);
    },
    has(t, e, u, r, s) {
      let { adapter: i } = u,
        n = yn(u);
      n.relativeSelector = !0;
      let o = e.some((d) => d.some(qu)) ? [wn] : void 0,
        a = s(e, n, o);
      if (a === Ne.default.falseFunc) return Ne.default.falseFunc;
      let c = In(a, i);
      if (o && a !== Ne.default.trueFunc) {
        let { shouldTestNextSiblings: d = !1 } = a;
        return (m) => {
          if (!t(m)) return !1;
          o[0] = m;
          let x = i.getChildren(m),
            B = d ? [...x, ...Nn(m, i)] : x;
          return i.existsOne(c, B);
        };
      }
      return (d) => t(d) && i.existsOne(c, i.getChildren(d));
    },
  };
function Da(t, e, u, r, s) {
  var i;
  let { name: n, data: o } = e;
  if (Array.isArray(o)) {
    if (!(n in ts)) throw new Error(`Unknown pseudo-class :${n}(${o})`);
    return ts[n](t, o, u, r, s);
  }
  let a = (i = u.pseudos) === null || i === void 0 ? void 0 : i[n],
    c = typeof a == "string" ? a : Cn[n];
  if (typeof c == "string") {
    if (o != null) throw new Error(`Pseudo ${n} doesn't have any arguments`);
    let d = (0, Ta.parse)(c);
    return ts.is(t, d, u, r, s);
  }
  if (typeof a == "function") return (xn(a, n, o, 1), (d) => a(d, o) && t(d));
  if (n in Pu) return Pu[n](t, o, u, r);
  if (n in es) {
    let d = es[n];
    return (xn(d, n, o, 2), (m) => d(m, u, o) && t(m));
  }
  throw new Error(`Unknown pseudo-class :${n}`);
}
var Te = Ce(Vu(), 1);
function Tn(t, e) {
  let u = e.getParent(t);
  return u && e.isTag(u) ? u : null;
}
function va(t, e, u, r, s) {
  let { adapter: i, equals: n } = u;
  switch (e.type) {
    case Te.SelectorType.PseudoElement:
      throw new Error("Pseudo-elements are not supported by css-select");
    case Te.SelectorType.ColumnCombinator:
      throw new Error("Column combinators are not yet supported by css-select");
    case Te.SelectorType.Attribute: {
      if (e.namespace != null)
        throw new Error("Namespaced attributes are not yet supported by css-select");
      return (
        (!u.xmlMode || u.lowerCaseAttributeNames) && (e.name = e.name.toLowerCase()),
        ya[e.action](t, e, u)
      );
    }
    case Te.SelectorType.Pseudo:
      return Da(t, e, u, r, s);
    case Te.SelectorType.Tag: {
      if (e.namespace != null)
        throw new Error("Namespaced tag names are not yet supported by css-select");
      let { name: o } = e;
      return (
        (!u.xmlMode || u.lowerCaseTags) && (o = o.toLowerCase()),
        function (c) {
          return i.getName(c) === o && t(c);
        }
      );
    }
    case Te.SelectorType.Descendant: {
      if (u.cacheResults === !1 || typeof WeakSet > "u")
        return function (c) {
          let d = c;
          for (; (d = Tn(d, i)); ) if (t(d)) return !0;
          return !1;
        };
      let o = new WeakSet();
      return function (c) {
        let d = c;
        for (; (d = Tn(d, i)); )
          if (!o.has(d)) {
            if (i.isTag(d) && t(d)) return !0;
            o.add(d);
          }
        return !1;
      };
    }
    case "_flexibleDescendant":
      return function (a) {
        let c = a;
        do if (t(c)) return !0;
        while ((c = Tn(c, i)));
        return !1;
      };
    case Te.SelectorType.Parent:
      return function (a) {
        return i.getChildren(a).some((c) => i.isTag(c) && t(c));
      };
    case Te.SelectorType.Child:
      return function (a) {
        let c = i.getParent(a);
        return c != null && i.isTag(c) && t(c);
      };
    case Te.SelectorType.Sibling:
      return function (a) {
        let c = i.getSiblings(a);
        for (let d = 0; d < c.length; d++) {
          let m = c[d];
          if (n(a, m)) break;
          if (i.isTag(m) && t(m)) return !0;
        }
        return !1;
      };
    case Te.SelectorType.Adjacent:
      return i.prevElementSibling
        ? function (a) {
            let c = i.prevElementSibling(a);
            return c != null && t(c);
          }
        : function (a) {
            let c = i.getSiblings(a),
              d;
            for (let m = 0; m < c.length; m++) {
              let x = c[m];
              if (n(a, x)) break;
              i.isTag(x) && (d = x);
            }
            return !!d && t(d);
          };
    case Te.SelectorType.Universal: {
      if (e.namespace != null && e.namespace !== "*")
        throw new Error("Namespaced universal selectors are not yet supported by css-select");
      return t;
    }
  }
}
function Dn(t, e, u) {
  let r = us(t, e, u);
  return In(r, e.adapter);
}
function us(t, e, u) {
  let r = typeof t == "string" ? (0, Le.parse)(t) : t;
  return rs(r, e, u);
}
function Ba(t) {
  return (
    t.type === Le.SelectorType.Pseudo &&
    (t.name === "scope" || (Array.isArray(t.data) && t.data.some((e) => e.some(Ba))))
  );
}
var XA = { type: Le.SelectorType.Descendant },
  jA = { type: "_flexibleDescendant" },
  zA = { type: Le.SelectorType.Pseudo, name: "scope", data: null };
function $A(t, { adapter: e }, u) {
  let r = !!u?.every((s) => {
    let i = e.isTag(s) && e.getParent(s);
    return s === wn || (i && e.isTag(i));
  });
  for (let s of t) {
    if (!(s.length > 0 && qu(s[0]) && s[0].type !== Le.SelectorType.Descendant))
      if (r && !s.some(Ba)) s.unshift(XA);
      else continue;
    s.unshift(zA);
  }
}
function rs(t, e, u) {
  var r;
  (t.forEach(mn), (u = (r = e.context) !== null && r !== void 0 ? r : u));
  let s = Array.isArray(u),
    i = u && (Array.isArray(u) ? u : [u]);
  if (e.relativeSelector !== !1) $A(t, e, i);
  else if (t.some((a) => a.length > 0 && qu(a[0])))
    throw new Error(
      "Relative selectors are not allowed when the `relativeSelector` option is disabled",
    );
  let n = !1,
    o = t
      .map((a) => {
        if (a.length >= 2) {
          let [c, d] = a;
          c.type !== Le.SelectorType.Pseudo ||
            c.name !== "scope" ||
            (s && d.type === Le.SelectorType.Descendant
              ? (a[1] = jA)
              : (d.type === Le.SelectorType.Adjacent || d.type === Le.SelectorType.Sibling) &&
                (n = !0));
        }
        return el(a, e, i);
      })
      .reduce(tl, At.default.falseFunc);
  return ((o.shouldTestNextSiblings = n), o);
}
function el(t, e, u) {
  var r;
  return t.reduce(
    (s, i) => (s === At.default.falseFunc ? At.default.falseFunc : va(s, i, e, u, rs)),
    (r = e.rootFunc) !== null && r !== void 0 ? r : At.default.trueFunc,
  );
}
function tl(t, e) {
  return e === At.default.falseFunc || t === At.default.trueFunc
    ? t
    : t === At.default.falseFunc || e === At.default.trueFunc
      ? e
      : function (r) {
          return t(r) || e(r);
        };
}
var Ra = (t, e) => t === e,
  ul = { adapter: iu, equals: Ra };
function Bn(t) {
  var e, u, r, s;
  let i = t ?? ul;
  return (
    ((e = i.adapter) !== null && e !== void 0) || (i.adapter = iu),
    ((u = i.equals) !== null && u !== void 0) ||
      (i.equals =
        (s = (r = i.adapter) === null || r === void 0 ? void 0 : r.equals) !== null && s !== void 0
          ? s
          : Ra),
    i
  );
}
function Rn(t) {
  return function (u, r, s) {
    let i = Bn(r);
    return t(u, i, s);
  };
}
var Ma = Rn(Dn),
  Xp = Rn(us),
  jp = Rn(rs);
function Fa(t) {
  return function (u, r, s) {
    let i = Bn(s);
    typeof u != "function" && (u = us(u, i, r));
    let n = rl(r, i.adapter, u.shouldTestNextSiblings);
    return t(u, n, i);
  };
}
function rl(t, e, u = !1) {
  return (u && (t = sl(t, e)), Array.isArray(t) ? e.removeSubsets(t) : e.getChildren(t));
}
function sl(t, e) {
  let u = Array.isArray(t) ? t.slice(0) : [t],
    r = u.length;
  for (let s = 0; s < r; s++) {
    let i = Nn(u[s], e);
    u.push(...i);
  }
  return u;
}
var zp = Fa((t, e, u) =>
    t === vn.default.falseFunc || !e || e.length === 0 ? [] : u.adapter.findAll(t, e),
  ),
  $p = Fa((t, e, u) =>
    t === vn.default.falseFunc || !e || e.length === 0 ? null : u.adapter.findOne(t, e),
  );
function ka(t, e, u) {
  let r = Bn(u);
  return (typeof e == "function" ? e : Dn(e, r))(t);
}
var { isArray: nl } = Array,
  ss = ({ nodeType: t }) => t === 1,
  Oa = (t, e) => e.some((u) => ss(u) && (t(u) || Oa(t, hu(u)))),
  ol = (t, e) => (e === "class" ? t.classList.value : t.getAttribute(e)),
  hu = ({ childNodes: t }) => t,
  al = (t) => {
    let { localName: e } = t;
    return ye(t) ? e.toLowerCase() : e;
  },
  cl = ({ parentNode: t }) => t,
  Al = (t) => {
    let { parentNode: e } = t;
    return e ? hu(e) : t;
  },
  Mn = (t) => (nl(t) ? t.map(Mn).join("") : ss(t) ? Mn(hu(t)) : t.nodeType === 3 ? t.data : ""),
  ll = (t, e) => t.hasAttribute(e),
  dl = (t) => {
    let { length: e } = t;
    for (; e--; ) {
      let u = t[e];
      if (e && -1 < t.lastIndexOf(u, e - 1)) {
        t.splice(e, 1);
        continue;
      }
      for (let { parentNode: r } = u; r; r = r.parentNode)
        if (t.includes(r)) {
          t.splice(e, 1);
          break;
        }
    }
    return t;
  },
  La = (t, e) => {
    let u = [];
    for (let r of e) ss(r) && (t(r) && u.push(r), u.push(...La(t, hu(r))));
    return u;
  },
  Ga = (t, e) => {
    for (let u of e) if (t(u) || (u = Ga(t, hu(u)))) return u;
    return null;
  },
  Qa = {
    isTag: ss,
    existsOne: Oa,
    getAttributeValue: ol,
    getChildren: hu,
    getName: al,
    getParent: cl,
    getSiblings: Al,
    getText: Mn,
    hasAttrib: ll,
    removeSubsets: dl,
    findAll: La,
    findOne: Ga,
  },
  _u = (t, e) =>
    Ma(e, { context: e.includes(":scope") ? t : void 0, xmlMode: !ye(t), adapter: Qa }),
  Ha = (t, e) =>
    ka(t, e, {
      strict: !0,
      context: e.includes(":scope") ? t : void 0,
      xmlMode: !ye(t),
      adapter: Qa,
    });
var De = class t extends Oe {
  constructor(e, u = "") {
    super(e, "#text", 3, u);
  }
  get wholeText() {
    let e = [],
      { previousSibling: u, nextSibling: r } = this;
    for (; u && u.nodeType === 3; ) {
      e.unshift(u[y]);
      u = u.previousSibling;
    }
    for (e.push(this[y]); r && r.nodeType === 3; ) {
      e.push(r[y]);
      r = r.nextSibling;
    }
    return e.join("");
  }
  cloneNode() {
    let { ownerDocument: e, [y]: u } = this;
    return new t(e, u);
  }
  toString() {
    return ou(this[y]);
  }
};
var hl = (t) => t instanceof Ae,
  Fn = (t, e, u) => {
    let { ownerDocument: r } = t;
    for (let s of u) t.insertBefore(hl(s) ? s : new De(r, s), e);
  },
  fu = class extends Ae {
    constructor(e, u, r) {
      (super(e, u, r),
        (this[G] = null),
        (this[p] = this[g] =
          {
            [p]: null,
            [T]: this,
            [J]: this,
            nodeType: -1,
            ownerDocument: this.ownerDocument,
            parentNode: null,
          }));
    }
    get childNodes() {
      let e = new U(),
        { firstChild: u } = this;
      for (; u; ) (e.push(u), (u = ke(u)));
      return e;
    }
    get children() {
      let e = new U(),
        { firstElementChild: u } = this;
      for (; u; ) (e.push(u), (u = au(u)));
      return e;
    }
    get firstChild() {
      let { [p]: e, [g]: u } = this;
      for (; e.nodeType === 2; ) e = e[p];
      return e === u ? null : e;
    }
    get firstElementChild() {
      let { firstChild: e } = this;
      for (; e; ) {
        if (e.nodeType === 1) return e;
        e = ke(e);
      }
      return null;
    }
    get lastChild() {
      let e = this[g][T];
      switch (e.nodeType) {
        case -1:
          return e[J];
        case 2:
          return null;
      }
      return e === this ? null : e;
    }
    get lastElementChild() {
      let { lastChild: e } = this;
      for (; e; ) {
        if (e.nodeType === 1) return e;
        e = at(e);
      }
      return null;
    }
    get childElementCount() {
      return this.children.length;
    }
    prepend(...e) {
      Fn(this, this.firstChild, e);
    }
    append(...e) {
      Fn(this, this[g], e);
    }
    replaceChildren(...e) {
      let { [p]: u, [g]: r } = this;
      for (; u !== r && u.nodeType === 2; ) u = u[p];
      for (; u !== r; ) {
        let s = K(u)[p];
        (u.remove(), (u = s));
      }
      e.length && Fn(this, r, e);
    }
    getElementsByClassName(e) {
      let u = new U(),
        { [p]: r, [g]: s } = this;
      for (; r !== s; )
        (r.nodeType === 1 && r.hasAttribute("class") && r.classList.has(e) && u.push(r),
          (r = r[p]));
      return u;
    }
    getElementsByTagName(e) {
      let u = new U(),
        { [p]: r, [g]: s } = this;
      for (; r !== s; )
        (r.nodeType === 1 && (r.localName === e || Hu(r) === e) && u.push(r), (r = r[p]));
      return u;
    }
    querySelector(e) {
      let u = _u(this, e),
        { [p]: r, [g]: s } = this;
      for (; r !== s; ) {
        if (r.nodeType === 1 && u(r)) return r;
        r = r.nodeType === 1 && r.localName === "template" ? r[g] : r[p];
      }
      return null;
    }
    querySelectorAll(e) {
      let u = _u(this, e),
        r = new U(),
        { [p]: s, [g]: i } = this;
      for (; s !== i; )
        (s.nodeType === 1 && u(s) && r.push(s),
          (s = s.nodeType === 1 && s.localName === "template" ? s[g] : s[p]));
      return r;
    }
    appendChild(e) {
      return this.insertBefore(e, this[g]);
    }
    contains(e) {
      let u = e;
      for (; u && u !== this; ) u = u.parentNode;
      return u === this;
    }
    insertBefore(e, u = null) {
      if (e === u) return e;
      if (e === this) throw new Error("unable to append a node to itself");
      let r = u || this[g];
      switch (e.nodeType) {
        case 1:
          (e.remove(), (e.parentNode = this), Qu(r[T], e, r), wt(e, null), Ku(e));
          break;
        case 11: {
          let { [G]: s, firstChild: i, lastChild: n } = e;
          if (i) {
            (cn(r[T], i, n, r), ce(e, e[g]), s && s.replaceChildren());
            do ((i.parentNode = this), wt(i, null), i.nodeType === 1 && Ku(i));
            while (i !== n && (i = ke(i)));
          }
          break;
        }
        case 3:
        case 8:
        case 4:
          e.remove();
        default:
          ((e.parentNode = this), nt(r[T], e, r), wt(e, null));
          break;
      }
      return e;
    }
    normalize() {
      let { [p]: e, [g]: u } = this;
      for (; e !== u; ) {
        let { [p]: r, [T]: s, nodeType: i } = e;
        (i === 3 &&
          (e[y]
            ? s && s.nodeType === 3 && ((s.textContent += e.textContent), e.remove())
            : e.remove()),
          (e = r));
      }
    }
    removeChild(e) {
      if (e.parentNode !== this) throw new Error("node is not a child");
      return (e.remove(), e);
    }
    replaceChild(e, u) {
      let r = K(u)[p];
      return (u.remove(), this.insertBefore(e, r), u);
    }
  };
var Dt = class extends fu {
  getElementById(e) {
    let { [p]: u, [g]: r } = this;
    for (; u !== r; ) {
      if (u.nodeType === 1 && u.id === e) return u;
      u = u[p];
    }
    return null;
  }
  cloneNode(e) {
    let { ownerDocument: u, constructor: r } = this,
      s = new r(u);
    if (e) {
      let { [g]: i } = s;
      for (let n of this.childNodes) s.insertBefore(n.cloneNode(e), i);
    }
    return s;
  }
  toString() {
    let { childNodes: e, localName: u } = this;
    return `<${u}>${e.join("")}</${u}>`;
  }
  toJSON() {
    let e = [];
    return (ta(this, e), e);
  }
};
var Kt = class extends Dt {
  constructor(e) {
    super(e, "#document-fragment", 11);
  }
};
var lt = class t extends Ae {
  constructor(e, u, r = "", s = "") {
    (super(e, "#document-type", 10), (this.name = u), (this.publicId = r), (this.systemId = s));
  }
  cloneNode() {
    let { ownerDocument: e, name: u, publicId: r, systemId: s } = this;
    return new t(e, u, r, s);
  }
  toString() {
    let { name: e, publicId: u, systemId: r } = this,
      s = 0 < u.length,
      i = [e];
    return (
      s && i.push("PUBLIC", `"${u}"`),
      r.length && (s || i.push("SYSTEM"), i.push(`"${r}"`)),
      `<!DOCTYPE ${i.join(" ")}>`
    );
  }
  toJSON() {
    let e = [];
    return (dn(this, e), e);
  }
};
var is = (t) => t.childNodes.join(""),
  ns = (t, e) => {
    let { ownerDocument: u } = t,
      { constructor: r } = u,
      s = new r();
    s[se] = u[se];
    let { childNodes: i } = Wr(s, ye(t), e);
    t.replaceChildren(...i.map(Ka, u));
  };
function Ka(t) {
  switch (((t.ownerDocument = this), t.nodeType)) {
    case 1:
    case 11:
      t.childNodes.forEach(Ka, this);
      break;
  }
  return t;
}
var pu = (t) =>
  t.replace(/(([A-Z0-9])([A-Z0-9][a-z]))|(([a-z0-9]+)([A-Z]))/g, "$2$5-$3$6").toLowerCase();
var os = new WeakMap(),
  kn = (t) => `data-${pu(t)}`,
  fl = (t) => t.slice(5).replace(/-([a-z])/g, (e, u) => u.toUpperCase()),
  pl = {
    get(t, e) {
      if (e in t) return os.get(t).getAttribute(kn(e));
    },
    set(t, e, u) {
      return ((t[e] = u), os.get(t).setAttribute(kn(e), u), !0);
    },
    deleteProperty(t, e) {
      return (e in t && os.get(t).removeAttribute(kn(e)), delete t[e]);
    },
  },
  Xu = class {
    constructor(e) {
      for (let { name: u, value: r } of e.attributes) /^data-/.test(u) && (this[fl(u)] = r);
      return (os.set(this, e), new Proxy(this, pl));
    }
  };
H(Xu.prototype, null);
var { add: gl } = Set.prototype,
  Ua = (t, e) => {
    for (let u of e) u && gl.call(t, u);
  },
  ju = ({ [Bi]: t, value: e }) => {
    let u = t.getAttributeNode("class");
    u ? (u.value = e) : Wu(t, new Ie(t.ownerDocument, "class", e));
  },
  as = class extends Set {
    constructor(e) {
      (super(), (this[Bi] = e));
      let u = e.getAttributeNode("class");
      u && Ua(this, u.value.split(/\s+/));
    }
    get length() {
      return this.size;
    }
    get value() {
      return [...this].join(" ");
    }
    add(...e) {
      (Ua(this, e), ju(this));
    }
    contains(e) {
      return this.has(e);
    }
    remove(...e) {
      for (let u of e) this.delete(u);
      ju(this);
    }
    toggle(e, u) {
      if (this.has(e)) {
        if (u) return !0;
        (this.delete(e), ju(this));
      } else if (u || arguments.length === 1) return (super.add(e), ju(this), !0);
      return !1;
    }
    replace(e, u) {
      return this.has(e) ? (this.delete(e), super.add(u), ju(this), !0) : !1;
    }
    supports() {
      return !0;
    }
  };
var As = new WeakMap(),
  On = (t) => [...t.keys()].filter((e) => e !== G),
  ls = (t) => {
    let e = As.get(t).getAttributeNode("style");
    if ((!e || e[jt] || t.get(G) !== e) && (t.clear(), e)) {
      t.set(G, e);
      for (let u of e[y].split(/\s*;\s*/)) {
        let [r, ...s] = u.split(":");
        if (s.length > 0) {
          r = r.trim();
          let i = s.join(":").trim();
          r && i && t.set(r, i);
        }
      }
    }
    return e;
  },
  cs = {
    get(t, e) {
      return e in ml
        ? t[e]
        : (ls(t), e === "length" ? On(t).length : /^\d+$/.test(e) ? On(t)[e] : t.get(pu(e)));
    },
    set(t, e, u) {
      if (e === "cssText") t[e] = u;
      else {
        let r = ls(t);
        if ((u == null ? t.delete(pu(e)) : t.set(pu(e), u), !r)) {
          let s = As.get(t);
          ((r = s.ownerDocument.createAttribute("style")), s.setAttributeNode(r), t.set(G, r));
        }
        ((r[jt] = !1), (r[y] = t.toString()));
      }
      return !0;
    },
  },
  zu = class extends Map {
    constructor(e) {
      return (super(), As.set(this, e), new Proxy(this, cs));
    }
    get cssText() {
      return this.toString();
    }
    set cssText(e) {
      As.get(this).setAttribute("style", e);
    }
    getPropertyValue(e) {
      let u = this[G];
      return cs.get(u, e);
    }
    setProperty(e, u) {
      let r = this[G];
      cs.set(r, e, u);
    }
    removeProperty(e) {
      let u = this[G];
      cs.set(u, e, null);
    }
    [Symbol.iterator]() {
      let e = this[G];
      ls(e);
      let u = On(e),
        { length: r } = u,
        s = 0;
      return {
        next() {
          let i = s === r;
          return { done: i, value: i ? null : u[s++] };
        },
      };
    }
    get [G]() {
      return this;
    }
    toString() {
      let e = this[G];
      ls(e);
      let u = [];
      return (e.forEach(bl, u), u.join(";"));
    }
  },
  { prototype: ml } = zu;
function bl(t, e) {
  e !== G && this.push(`${e}:${t}`);
}
function Sl(t) {
  return t.currentTarget;
}
var ne = class {
  static get BUBBLING_PHASE() {
    return 3;
  }
  static get AT_TARGET() {
    return 2;
  }
  static get CAPTURING_PHASE() {
    return 1;
  }
  static get NONE() {
    return 0;
  }
  constructor(e, u = {}) {
    ((this.type = e),
      (this.bubbles = !!u.bubbles),
      (this.cancelBubble = !1),
      (this._stopImmediatePropagationFlag = !1),
      (this.cancelable = !!u.cancelable),
      (this.eventPhase = this.NONE),
      (this.timeStamp = Date.now()),
      (this.defaultPrevented = !1),
      (this.originalTarget = null),
      (this.returnValue = null),
      (this.srcElement = null),
      (this.target = null),
      (this._path = []));
  }
  get BUBBLING_PHASE() {
    return 3;
  }
  get AT_TARGET() {
    return 2;
  }
  get CAPTURING_PHASE() {
    return 1;
  }
  get NONE() {
    return 0;
  }
  preventDefault() {
    this.defaultPrevented = !0;
  }
  composedPath() {
    return this._path.map(Sl);
  }
  stopPropagation() {
    this.cancelBubble = !0;
  }
  stopImmediatePropagation() {
    (this.stopPropagation(), (this._stopImmediatePropagationFlag = !0));
  }
};
var gu = class extends Array {
  constructor(e) {
    (super(), (this.ownerElement = e));
  }
  getNamedItem(e) {
    return this.ownerElement.getAttributeNode(e);
  }
  setNamedItem(e) {
    (this.ownerElement.setAttributeNode(e), this.unshift(e));
  }
  removeNamedItem(e) {
    let u = this.getNamedItem(e);
    (this.ownerElement.removeAttribute(e), this.splice(this.indexOf(u), 1));
  }
  item(e) {
    return e < this.length ? this[e] : null;
  }
  getNamedItemNS(e, u) {
    return this.getNamedItem(u);
  }
  setNamedItemNS(e, u) {
    return this.setNamedItem(u);
  }
  removeNamedItemNS(e, u) {
    return this.removeNamedItem(u);
  }
};
var Ut = class extends Dt {
  constructor(e) {
    (super(e.ownerDocument, "#shadow-root", 11), (this.host = e));
  }
  get innerHTML() {
    return is(this);
  }
  set innerHTML(e) {
    ns(this, e);
  }
};
var xl = {
    get(t, e) {
      return e in t ? t[e] : t.find(({ name: u }) => u === e);
    },
  },
  Wa = (t, e, u) => {
    if ("ownerSVGElement" in e) {
      let r = t.createElementNS(kt, u);
      return ((r.ownerSVGElement = e.ownerSVGElement), r);
    }
    return t.createElement(u);
  },
  Cl = ({ localName: t, ownerDocument: e }) => e[Be].voidElements.test(t),
  Ge = class extends fu {
    constructor(e, u) {
      (super(e, u, 1), (this[bt] = null), (this[Ir] = null), (this[Nr] = null));
    }
    get isConnected() {
      return Vr(this);
    }
    get parentElement() {
      return qr(this);
    }
    get previousSibling() {
      return at(this);
    }
    get nextSibling() {
      return ke(this);
    }
    get namespaceURI() {
      return "http://www.w3.org/1999/xhtml";
    }
    get previousElementSibling() {
      return Zr(this);
    }
    get nextElementSibling() {
      return au(this);
    }
    before(...e) {
      Pr(this, e);
    }
    after(...e) {
      _r(this, e);
    }
    replaceWith(...e) {
      Yu(this, e);
    }
    remove() {
      Xr(this[T], this, this[g][p]);
    }
    get id() {
      return h.get(this, "id");
    }
    set id(e) {
      h.set(this, "id", e);
    }
    get className() {
      return this.classList.value;
    }
    set className(e) {
      let { classList: u } = this;
      (u.clear(), u.add(...Re(e).split(/\s+/)));
    }
    get nodeName() {
      return Hu(this);
    }
    get tagName() {
      return Hu(this);
    }
    get classList() {
      return this[bt] || (this[bt] = new as(this));
    }
    get dataset() {
      return this[Ir] || (this[Ir] = new Xu(this));
    }
    getBoundingClientRect() {
      return { x: 0, y: 0, bottom: 0, height: 0, left: 0, right: 0, top: 0, width: 0 };
    }
    get nonce() {
      return h.get(this, "nonce");
    }
    set nonce(e) {
      h.set(this, "nonce", e);
    }
    get style() {
      return this[Nr] || (this[Nr] = new zu(this));
    }
    get tabIndex() {
      return Me.get(this, "tabindex") || -1;
    }
    set tabIndex(e) {
      Me.set(this, "tabindex", e);
    }
    get slot() {
      return h.get(this, "slot");
    }
    set slot(e) {
      h.set(this, "slot", e);
    }
    get innerText() {
      let e = [],
        { [p]: u, [g]: r } = this;
      for (; u !== r; )
        (u.nodeType === 3
          ? e.push(u.textContent.replace(/\s+/g, " "))
          : e.length &&
            u[p] != r &&
            Ho.has(u.tagName) &&
            e.push(`
`),
          (u = u[p]));
      return e.join("");
    }
    get textContent() {
      let e = [],
        { [p]: u, [g]: r } = this;
      for (; u !== r; ) {
        let s = u.nodeType;
        ((s === 3 || s === 4) && e.push(u.textContent), (u = u[p]));
      }
      return e.join("");
    }
    set textContent(e) {
      (this.replaceChildren(),
        e != null && e !== "" && this.appendChild(new De(this.ownerDocument, e)));
    }
    get innerHTML() {
      return is(this);
    }
    set innerHTML(e) {
      ns(this, e);
    }
    get outerHTML() {
      return this.toString();
    }
    set outerHTML(e) {
      let u = this.ownerDocument.createElement("");
      ((u.innerHTML = e), this.replaceWith(...u.childNodes));
    }
    get attributes() {
      let e = new gu(this),
        u = this[p];
      for (; u.nodeType === 2; ) (e.push(u), (u = u[p]));
      return new Proxy(e, xl);
    }
    focus() {
      this.dispatchEvent(new ne("focus"));
    }
    getAttribute(e) {
      if (e === "class") return this.className;
      let u = this.getAttributeNode(e);
      return u && (ye(this) ? u.value : ou(u.value));
    }
    getAttributeNode(e) {
      let u = this[p];
      for (; u.nodeType === 2; ) {
        if (u.name === e) return u;
        u = u[p];
      }
      return null;
    }
    getAttributeNames() {
      let e = new U(),
        u = this[p];
      for (; u.nodeType === 2; ) (e.push(u.name), (u = u[p]));
      return e;
    }
    hasAttribute(e) {
      return !!this.getAttributeNode(e);
    }
    hasAttributes() {
      return this[p].nodeType === 2;
    }
    removeAttribute(e) {
      e === "class" && this[bt] && this[bt].clear();
      let u = this[p];
      for (; u.nodeType === 2; ) {
        if (u.name === e) {
          fn(this, u);
          return;
        }
        u = u[p];
      }
    }
    removeAttributeNode(e) {
      let u = this[p];
      for (; u.nodeType === 2; ) {
        if (u === e) {
          fn(this, u);
          return;
        }
        u = u[p];
      }
    }
    setAttribute(e, u) {
      if (e === "class") this.className = u;
      else {
        let r = this.getAttributeNode(e);
        r ? (r.value = u) : Wu(this, new Ie(this.ownerDocument, e, u));
      }
    }
    setAttributeNode(e) {
      let { name: u } = e,
        r = this.getAttributeNode(u);
      if (r !== e) {
        r && this.removeAttributeNode(r);
        let { ownerElement: s } = e;
        (s && s.removeAttributeNode(e), Wu(this, e));
      }
      return r;
    }
    toggleAttribute(e, u) {
      return this.hasAttribute(e)
        ? u
          ? !0
          : (this.removeAttribute(e), !1)
        : u || arguments.length === 1
          ? (this.setAttribute(e, ""), !0)
          : !1;
    }
    get shadowRoot() {
      if (Je.has(this)) {
        let { mode: e, shadowRoot: u } = Je.get(this);
        if (e === "open") return u;
      }
      return null;
    }
    attachShadow(e) {
      if (Je.has(this)) throw new Error("operation not supported");
      let u = new Ut(this);
      return (Je.set(this, { mode: e.mode, shadowRoot: u }), u);
    }
    matches(e) {
      return Ha(this, e);
    }
    closest(e) {
      let u = this,
        r = _u(u, e);
      for (; u && !r(u); ) u = u.parentElement;
      return u;
    }
    insertAdjacentElement(e, u) {
      let { parentElement: r } = this;
      switch (e) {
        case "beforebegin":
          if (r) {
            r.insertBefore(u, this);
            break;
          }
          return null;
        case "afterbegin":
          this.insertBefore(u, this.firstChild);
          break;
        case "beforeend":
          this.insertBefore(u, null);
          break;
        case "afterend":
          if (r) {
            r.insertBefore(u, this.nextSibling);
            break;
          }
          return null;
      }
      return u;
    }
    insertAdjacentHTML(e, u) {
      this.insertAdjacentElement(e, Hr(this.ownerDocument, u));
    }
    insertAdjacentText(e, u) {
      let r = this.ownerDocument.createTextNode(u);
      this.insertAdjacentElement(e, r);
    }
    cloneNode(e = !1) {
      let { ownerDocument: u, localName: r } = this,
        s = (d) => {
          ((d.parentNode = n), ce(o, d), (o = d));
        },
        i = Wa(u, this, r),
        n = i,
        o = i,
        { [p]: a, [g]: c } = this;
      for (; a !== c && (e || a.nodeType === 2); ) {
        switch (a.nodeType) {
          case -1:
            (ce(o, n[g]), (o = n[g]), (n = n.parentNode));
            break;
          case 1: {
            let d = Wa(u, a, a.localName);
            (s(d), (n = d));
            break;
          }
          case 2: {
            let d = a.cloneNode(e);
            ((d.ownerElement = n), s(d));
            break;
          }
          case 3:
          case 8:
          case 4:
            s(a.cloneNode(e));
            break;
        }
        a = a[p];
      }
      return (ce(o, i[g]), i);
    }
    toString() {
      let e = [],
        { [g]: u } = this,
        r = { [p]: this },
        s = !1;
      do
        switch (((r = r[p]), r.nodeType)) {
          case 2: {
            let i = " " + r;
            switch (i) {
              case " id":
              case " class":
              case " style":
                break;
              default:
                e.push(i);
            }
            break;
          }
          case -1: {
            let i = r[J];
            s
              ? ("ownerSVGElement" in i
                  ? e.push(" />")
                  : Cl(i)
                    ? e.push(ye(i) ? ">" : " />")
                    : e.push(`></${i.localName}>`),
                (s = !1))
              : e.push(`</${i.localName}>`);
            break;
          }
          case 1:
            (s && e.push(">"),
              r.toString !== this.toString
                ? (e.push(r.toString()), (r = r[g]), (s = !1))
                : (e.push(`<${r.localName}`), (s = !0)));
            break;
          case 3:
          case 8:
          case 4:
            (e.push((s ? ">" : "") + r), (s = !1));
            break;
        }
      while (r !== u);
      return e.join("");
    }
    toJSON() {
      let e = [];
      return (hn(this, e), e);
    }
    getAttributeNS(e, u) {
      return this.getAttribute(u);
    }
    getElementsByTagNameNS(e, u) {
      return this.getElementsByTagName(u);
    }
    hasAttributeNS(e, u) {
      return this.hasAttribute(u);
    }
    removeAttributeNS(e, u) {
      this.removeAttribute(u);
    }
    setAttributeNS(e, u, r) {
      this.setAttribute(u, r);
    }
    setAttributeNodeNS(e) {
      return this.setAttributeNode(e);
    }
  };
var Ln = new WeakMap(),
  El = {
    get(t, e) {
      return t[e];
    },
    set(t, e, u) {
      return ((t[e] = u), !0);
    },
  },
  Qe = class extends Ge {
    constructor(e, u, r = null) {
      (super(e, u), (this.ownerSVGElement = r));
    }
    get className() {
      return (
        Ln.has(this) || Ln.set(this, new Proxy({ baseVal: "", animVal: "" }, El)), Ln.get(this)
      );
    }
    set className(e) {
      let { classList: u } = this;
      (u.clear(), u.add(...Re(e).split(/\s+/)));
    }
    get namespaceURI() {
      return "http://www.w3.org/2000/svg";
    }
    getAttribute(e) {
      return e === "class" ? [...this.classList].join(" ") : super.getAttribute(e);
    }
    setAttribute(e, u) {
      if (e === "class") this.className = u;
      else if (e === "style") {
        let { className: r } = this;
        r.baseVal = r.animVal = u;
      }
      super.setAttribute(e, u);
    }
  };
var oe = () => {
  throw new TypeError("Illegal constructor");
};
function $u() {
  oe();
}
H($u, Ie);
$u.prototype = Ie.prototype;
function Gn() {
  oe();
}
H(Gn, Nt);
Gn.prototype = Nt.prototype;
function Qn() {
  oe();
}
H(Qn, Oe);
Qn.prototype = Oe.prototype;
function er() {
  oe();
}
H(er, Tt);
er.prototype = Tt.prototype;
function Hn() {
  oe();
}
H(Hn, Kt);
Hn.prototype = Kt.prototype;
function Kn() {
  oe();
}
H(Kn, lt);
Kn.prototype = lt.prototype;
function mu() {
  oe();
}
H(mu, Ge);
mu.prototype = Ge.prototype;
function Un() {
  oe();
}
H(Un, Ae);
Un.prototype = Ae.prototype;
function Wn() {
  oe();
}
H(Wn, Ut);
Wn.prototype = Ut.prototype;
function tr() {
  oe();
}
H(tr, De);
tr.prototype = De.prototype;
function bu() {
  oe();
}
H(bu, Qe);
bu.prototype = Qe.prototype;
var Ya = {
  Attr: $u,
  CDATASection: Gn,
  CharacterData: Qn,
  Comment: er,
  DocumentFragment: Hn,
  DocumentType: Kn,
  Element: mu,
  Node: Un,
  ShadowRoot: Wn,
  Text: tr,
  SVGElement: bu,
};
var ur = new WeakMap(),
  A = {
    get(t, e) {
      return (ur.has(t) && ur.get(t)[e]) || null;
    },
    set(t, e, u) {
      ur.has(t) || ur.set(t, {});
      let r = ur.get(t),
        s = e.slice(2);
      (r[e] && t.removeEventListener(s, r[e], !1), (r[e] = u) && t.addEventListener(s, u, !1));
    },
  },
  l = class extends Ge {
    static get observedAttributes() {
      return [];
    }
    constructor(e = null, u = "") {
      super(e, u);
      let r = !e,
        s;
      if (r) {
        let { constructor: i } = this;
        if (!Ot.has(i)) throw new Error("unable to initialize this Custom Element");
        ({ ownerDocument: e, localName: u, options: s } = Ot.get(i));
      }
      if (e[xt]) {
        let { element: i, values: n } = e[xt];
        e[xt] = null;
        for (let [o, a] of n) i[o] = a;
        return i;
      }
      r &&
        ((this.ownerDocument = this[g].ownerDocument = e),
        (this.localName = u),
        ot.set(this, { connected: !1 }),
        s.is && this.setAttribute("is", s.is));
    }
    blur() {
      this.dispatchEvent(new ne("blur"));
    }
    click() {
      let e = new ne("click", { bubbles: !0, cancelable: !0 });
      ((e.button = 0), this.dispatchEvent(e));
    }
    get accessKeyLabel() {
      let { accessKey: e } = this;
      return e && `Alt+Shift+${e}`;
    }
    get isContentEditable() {
      return this.hasAttribute("contenteditable");
    }
    get contentEditable() {
      return C.get(this, "contenteditable");
    }
    set contentEditable(e) {
      C.set(this, "contenteditable", e);
    }
    get draggable() {
      return C.get(this, "draggable");
    }
    set draggable(e) {
      C.set(this, "draggable", e);
    }
    get hidden() {
      return C.get(this, "hidden");
    }
    set hidden(e) {
      C.set(this, "hidden", e);
    }
    get spellcheck() {
      return C.get(this, "spellcheck");
    }
    set spellcheck(e) {
      C.set(this, "spellcheck", e);
    }
    get accessKey() {
      return h.get(this, "accesskey");
    }
    set accessKey(e) {
      h.set(this, "accesskey", e);
    }
    get dir() {
      return h.get(this, "dir");
    }
    set dir(e) {
      h.set(this, "dir", e);
    }
    get lang() {
      return h.get(this, "lang");
    }
    set lang(e) {
      h.set(this, "lang", e);
    }
    get title() {
      return h.get(this, "title");
    }
    set title(e) {
      h.set(this, "title", e);
    }
    get onabort() {
      return A.get(this, "onabort");
    }
    set onabort(e) {
      A.set(this, "onabort", e);
    }
    get onblur() {
      return A.get(this, "onblur");
    }
    set onblur(e) {
      A.set(this, "onblur", e);
    }
    get oncancel() {
      return A.get(this, "oncancel");
    }
    set oncancel(e) {
      A.set(this, "oncancel", e);
    }
    get oncanplay() {
      return A.get(this, "oncanplay");
    }
    set oncanplay(e) {
      A.set(this, "oncanplay", e);
    }
    get oncanplaythrough() {
      return A.get(this, "oncanplaythrough");
    }
    set oncanplaythrough(e) {
      A.set(this, "oncanplaythrough", e);
    }
    get onchange() {
      return A.get(this, "onchange");
    }
    set onchange(e) {
      A.set(this, "onchange", e);
    }
    get onclick() {
      return A.get(this, "onclick");
    }
    set onclick(e) {
      A.set(this, "onclick", e);
    }
    get onclose() {
      return A.get(this, "onclose");
    }
    set onclose(e) {
      A.set(this, "onclose", e);
    }
    get oncontextmenu() {
      return A.get(this, "oncontextmenu");
    }
    set oncontextmenu(e) {
      A.set(this, "oncontextmenu", e);
    }
    get oncuechange() {
      return A.get(this, "oncuechange");
    }
    set oncuechange(e) {
      A.set(this, "oncuechange", e);
    }
    get ondblclick() {
      return A.get(this, "ondblclick");
    }
    set ondblclick(e) {
      A.set(this, "ondblclick", e);
    }
    get ondrag() {
      return A.get(this, "ondrag");
    }
    set ondrag(e) {
      A.set(this, "ondrag", e);
    }
    get ondragend() {
      return A.get(this, "ondragend");
    }
    set ondragend(e) {
      A.set(this, "ondragend", e);
    }
    get ondragenter() {
      return A.get(this, "ondragenter");
    }
    set ondragenter(e) {
      A.set(this, "ondragenter", e);
    }
    get ondragleave() {
      return A.get(this, "ondragleave");
    }
    set ondragleave(e) {
      A.set(this, "ondragleave", e);
    }
    get ondragover() {
      return A.get(this, "ondragover");
    }
    set ondragover(e) {
      A.set(this, "ondragover", e);
    }
    get ondragstart() {
      return A.get(this, "ondragstart");
    }
    set ondragstart(e) {
      A.set(this, "ondragstart", e);
    }
    get ondrop() {
      return A.get(this, "ondrop");
    }
    set ondrop(e) {
      A.set(this, "ondrop", e);
    }
    get ondurationchange() {
      return A.get(this, "ondurationchange");
    }
    set ondurationchange(e) {
      A.set(this, "ondurationchange", e);
    }
    get onemptied() {
      return A.get(this, "onemptied");
    }
    set onemptied(e) {
      A.set(this, "onemptied", e);
    }
    get onended() {
      return A.get(this, "onended");
    }
    set onended(e) {
      A.set(this, "onended", e);
    }
    get onerror() {
      return A.get(this, "onerror");
    }
    set onerror(e) {
      A.set(this, "onerror", e);
    }
    get onfocus() {
      return A.get(this, "onfocus");
    }
    set onfocus(e) {
      A.set(this, "onfocus", e);
    }
    get oninput() {
      return A.get(this, "oninput");
    }
    set oninput(e) {
      A.set(this, "oninput", e);
    }
    get oninvalid() {
      return A.get(this, "oninvalid");
    }
    set oninvalid(e) {
      A.set(this, "oninvalid", e);
    }
    get onkeydown() {
      return A.get(this, "onkeydown");
    }
    set onkeydown(e) {
      A.set(this, "onkeydown", e);
    }
    get onkeypress() {
      return A.get(this, "onkeypress");
    }
    set onkeypress(e) {
      A.set(this, "onkeypress", e);
    }
    get onkeyup() {
      return A.get(this, "onkeyup");
    }
    set onkeyup(e) {
      A.set(this, "onkeyup", e);
    }
    get onload() {
      return A.get(this, "onload");
    }
    set onload(e) {
      A.set(this, "onload", e);
    }
    get onloadeddata() {
      return A.get(this, "onloadeddata");
    }
    set onloadeddata(e) {
      A.set(this, "onloadeddata", e);
    }
    get onloadedmetadata() {
      return A.get(this, "onloadedmetadata");
    }
    set onloadedmetadata(e) {
      A.set(this, "onloadedmetadata", e);
    }
    get onloadstart() {
      return A.get(this, "onloadstart");
    }
    set onloadstart(e) {
      A.set(this, "onloadstart", e);
    }
    get onmousedown() {
      return A.get(this, "onmousedown");
    }
    set onmousedown(e) {
      A.set(this, "onmousedown", e);
    }
    get onmouseenter() {
      return A.get(this, "onmouseenter");
    }
    set onmouseenter(e) {
      A.set(this, "onmouseenter", e);
    }
    get onmouseleave() {
      return A.get(this, "onmouseleave");
    }
    set onmouseleave(e) {
      A.set(this, "onmouseleave", e);
    }
    get onmousemove() {
      return A.get(this, "onmousemove");
    }
    set onmousemove(e) {
      A.set(this, "onmousemove", e);
    }
    get onmouseout() {
      return A.get(this, "onmouseout");
    }
    set onmouseout(e) {
      A.set(this, "onmouseout", e);
    }
    get onmouseover() {
      return A.get(this, "onmouseover");
    }
    set onmouseover(e) {
      A.set(this, "onmouseover", e);
    }
    get onmouseup() {
      return A.get(this, "onmouseup");
    }
    set onmouseup(e) {
      A.set(this, "onmouseup", e);
    }
    get onmousewheel() {
      return A.get(this, "onmousewheel");
    }
    set onmousewheel(e) {
      A.set(this, "onmousewheel", e);
    }
    get onpause() {
      return A.get(this, "onpause");
    }
    set onpause(e) {
      A.set(this, "onpause", e);
    }
    get onplay() {
      return A.get(this, "onplay");
    }
    set onplay(e) {
      A.set(this, "onplay", e);
    }
    get onplaying() {
      return A.get(this, "onplaying");
    }
    set onplaying(e) {
      A.set(this, "onplaying", e);
    }
    get onprogress() {
      return A.get(this, "onprogress");
    }
    set onprogress(e) {
      A.set(this, "onprogress", e);
    }
    get onratechange() {
      return A.get(this, "onratechange");
    }
    set onratechange(e) {
      A.set(this, "onratechange", e);
    }
    get onreset() {
      return A.get(this, "onreset");
    }
    set onreset(e) {
      A.set(this, "onreset", e);
    }
    get onresize() {
      return A.get(this, "onresize");
    }
    set onresize(e) {
      A.set(this, "onresize", e);
    }
    get onscroll() {
      return A.get(this, "onscroll");
    }
    set onscroll(e) {
      A.set(this, "onscroll", e);
    }
    get onseeked() {
      return A.get(this, "onseeked");
    }
    set onseeked(e) {
      A.set(this, "onseeked", e);
    }
    get onseeking() {
      return A.get(this, "onseeking");
    }
    set onseeking(e) {
      A.set(this, "onseeking", e);
    }
    get onselect() {
      return A.get(this, "onselect");
    }
    set onselect(e) {
      A.set(this, "onselect", e);
    }
    get onshow() {
      return A.get(this, "onshow");
    }
    set onshow(e) {
      A.set(this, "onshow", e);
    }
    get onstalled() {
      return A.get(this, "onstalled");
    }
    set onstalled(e) {
      A.set(this, "onstalled", e);
    }
    get onsubmit() {
      return A.get(this, "onsubmit");
    }
    set onsubmit(e) {
      A.set(this, "onsubmit", e);
    }
    get onsuspend() {
      return A.get(this, "onsuspend");
    }
    set onsuspend(e) {
      A.set(this, "onsuspend", e);
    }
    get ontimeupdate() {
      return A.get(this, "ontimeupdate");
    }
    set ontimeupdate(e) {
      A.set(this, "ontimeupdate", e);
    }
    get ontoggle() {
      return A.get(this, "ontoggle");
    }
    set ontoggle(e) {
      A.set(this, "ontoggle", e);
    }
    get onvolumechange() {
      return A.get(this, "onvolumechange");
    }
    set onvolumechange(e) {
      A.set(this, "onvolumechange", e);
    }
    get onwaiting() {
      return A.get(this, "onwaiting");
    }
    set onwaiting(e) {
      A.set(this, "onwaiting", e);
    }
    get onauxclick() {
      return A.get(this, "onauxclick");
    }
    set onauxclick(e) {
      A.set(this, "onauxclick", e);
    }
    get ongotpointercapture() {
      return A.get(this, "ongotpointercapture");
    }
    set ongotpointercapture(e) {
      A.set(this, "ongotpointercapture", e);
    }
    get onlostpointercapture() {
      return A.get(this, "onlostpointercapture");
    }
    set onlostpointercapture(e) {
      A.set(this, "onlostpointercapture", e);
    }
    get onpointercancel() {
      return A.get(this, "onpointercancel");
    }
    set onpointercancel(e) {
      A.set(this, "onpointercancel", e);
    }
    get onpointerdown() {
      return A.get(this, "onpointerdown");
    }
    set onpointerdown(e) {
      A.set(this, "onpointerdown", e);
    }
    get onpointerenter() {
      return A.get(this, "onpointerenter");
    }
    set onpointerenter(e) {
      A.set(this, "onpointerenter", e);
    }
    get onpointerleave() {
      return A.get(this, "onpointerleave");
    }
    set onpointerleave(e) {
      A.set(this, "onpointerleave", e);
    }
    get onpointermove() {
      return A.get(this, "onpointermove");
    }
    set onpointermove(e) {
      A.set(this, "onpointermove", e);
    }
    get onpointerout() {
      return A.get(this, "onpointerout");
    }
    set onpointerout(e) {
      A.set(this, "onpointerout", e);
    }
    get onpointerover() {
      return A.get(this, "onpointerover");
    }
    set onpointerover(e) {
      A.set(this, "onpointerover", e);
    }
    get onpointerup() {
      return A.get(this, "onpointerup");
    }
    set onpointerup(e) {
      A.set(this, "onpointerup", e);
    }
  };
var Ja = "template",
  rr = class extends l {
    constructor(e) {
      super(e, Ja);
      let u = this.ownerDocument.createDocumentFragment();
      (this[Iu] = u)[G] = this;
    }
    get content() {
      if (this.hasChildNodes() && !this[Iu].hasChildNodes())
        for (let e of this.childNodes) this[Iu].appendChild(e.cloneNode(!0));
      return this[Iu];
    }
  };
E(Ja, rr);
var ds = class extends l {
  constructor(e, u = "html") {
    super(e, u);
  }
};
var { toString: yl } = l.prototype,
  Ze = class extends l {
    get innerHTML() {
      return this.textContent;
    }
    set innerHTML(e) {
      this.textContent = e;
    }
    toString() {
      return yl.call(this.cloneNode()).replace("><", () => `>${this.textContent}<`);
    }
  };
var Va = "script",
  Wt = class extends Ze {
    constructor(e, u = Va) {
      super(e, u);
    }
    get type() {
      return h.get(this, "type");
    }
    set type(e) {
      h.set(this, "type", e);
    }
    get src() {
      return h.get(this, "src");
    }
    set src(e) {
      h.set(this, "src", e);
    }
    get defer() {
      return C.get(this, "defer");
    }
    set defer(e) {
      C.set(this, "defer", e);
    }
    get crossOrigin() {
      return h.get(this, "crossorigin");
    }
    set crossOrigin(e) {
      h.set(this, "crossorigin", e);
    }
    get nomodule() {
      return C.get(this, "nomodule");
    }
    set nomodule(e) {
      C.set(this, "nomodule", e);
    }
    get referrerPolicy() {
      return h.get(this, "referrerpolicy");
    }
    set referrerPolicy(e) {
      h.set(this, "referrerpolicy", e);
    }
    get nonce() {
      return h.get(this, "nonce");
    }
    set nonce(e) {
      h.set(this, "nonce", e);
    }
    get async() {
      return C.get(this, "async");
    }
    set async(e) {
      C.set(this, "async", e);
    }
    get text() {
      return this.textContent;
    }
    set text(e) {
      this.textContent = e;
    }
  };
E(Va, Wt);
var hs = class extends l {
  constructor(e, u = "frame") {
    super(e, u);
  }
};
var qa = "iframe",
  sr = class extends l {
    constructor(e, u = qa) {
      super(e, u);
    }
    get src() {
      return h.get(this, "src");
    }
    set src(e) {
      h.set(this, "src", e);
    }
    get srcdoc() {
      return h.get(this, "srcdoc");
    }
    set srcdoc(e) {
      h.set(this, "srcdoc", e);
    }
    get name() {
      return h.get(this, "name");
    }
    set name(e) {
      h.set(this, "name", e);
    }
    get allow() {
      return h.get(this, "allow");
    }
    set allow(e) {
      h.set(this, "allow", e);
    }
    get allowFullscreen() {
      return C.get(this, "allowfullscreen");
    }
    set allowFullscreen(e) {
      C.set(this, "allowfullscreen", e);
    }
    get referrerPolicy() {
      return h.get(this, "referrerpolicy");
    }
    set referrerPolicy(e) {
      h.set(this, "referrerpolicy", e);
    }
    get loading() {
      return h.get(this, "loading");
    }
    set loading(e) {
      h.set(this, "loading", e);
    }
  };
E(qa, sr);
var fs = class extends l {
  constructor(e, u = "object") {
    super(e, u);
  }
};
var ps = class extends l {
  constructor(e, u = "head") {
    super(e, u);
  }
};
var gs = class extends l {
  constructor(e, u = "body") {
    super(e, u);
  }
};
var m0 = Ce(g0(), 1);
var b0 = "style",
  Vt = class extends Ze {
    constructor(e, u = b0) {
      (super(e, u), (this[Rt] = null));
    }
    get sheet() {
      let e = this[Rt];
      return e !== null ? e : (this[Rt] = (0, m0.parse)(this.textContent));
    }
    get innerHTML() {
      return super.innerHTML || "";
    }
    set innerHTML(e) {
      ((super.textContent = e), (this[Rt] = null));
    }
    get innerText() {
      return super.innerText || "";
    }
    set innerText(e) {
      ((super.textContent = e), (this[Rt] = null));
    }
    get textContent() {
      return super.textContent || "";
    }
    set textContent(e) {
      ((super.textContent = e), (this[Rt] = null));
    }
  };
E(b0, Vt);
var or = class extends l {
  constructor(e, u = "time") {
    super(e, u);
  }
  get dateTime() {
    return h.get(this, "datetime");
  }
  set dateTime(e) {
    h.set(this, "datetime", e);
  }
};
E("time", or);
var Ts = class extends l {
  constructor(e, u = "fieldset") {
    super(e, u);
  }
};
var Ds = class extends l {
  constructor(e, u = "embed") {
    super(e, u);
  }
};
var vs = class extends l {
  constructor(e, u = "hr") {
    super(e, u);
  }
};
var Bs = class extends l {
  constructor(e, u = "progress") {
    super(e, u);
  }
};
var Rs = class extends l {
  constructor(e, u = "p") {
    super(e, u);
  }
};
var Ms = class extends l {
  constructor(e, u = "table") {
    super(e, u);
  }
};
var Fs = class extends l {
  constructor(e, u = "frameset") {
    super(e, u);
  }
};
var ks = class extends l {
  constructor(e, u = "li") {
    super(e, u);
  }
};
var Os = class extends l {
  constructor(e, u = "base") {
    super(e, u);
  }
};
var Ls = class extends l {
  constructor(e, u = "datalist") {
    super(e, u);
  }
};
var S0 = "input",
  ar = class extends l {
    constructor(e, u = S0) {
      super(e, u);
    }
    get autofocus() {
      return C.get(this, "autofocus") || -1;
    }
    set autofocus(e) {
      C.set(this, "autofocus", e);
    }
    get disabled() {
      return C.get(this, "disabled");
    }
    set disabled(e) {
      C.set(this, "disabled", e);
    }
    get name() {
      return this.getAttribute("name");
    }
    set name(e) {
      this.setAttribute("name", e);
    }
    get placeholder() {
      return this.getAttribute("placeholder");
    }
    set placeholder(e) {
      this.setAttribute("placeholder", e);
    }
    get type() {
      return this.getAttribute("type");
    }
    set type(e) {
      this.setAttribute("type", e);
    }
    get value() {
      return h.get(this, "value");
    }
    set value(e) {
      h.set(this, "value", e);
    }
  };
E(S0, ar);
var Gs = class extends l {
  constructor(e, u = "param") {
    super(e, u);
  }
};
var Qs = class extends l {
  constructor(e, u = "media") {
    super(e, u);
  }
};
var Hs = class extends l {
  constructor(e, u = "audio") {
    super(e, u);
  }
};
var x0 = "h1",
  cr = class extends l {
    constructor(e, u = x0) {
      super(e, u);
    }
  };
E([x0, "h2", "h3", "h4", "h5", "h6"], cr);
var Ks = class extends l {
  constructor(e, u = "dir") {
    super(e, u);
  }
};
var Us = class extends l {
  constructor(e, u = "quote") {
    super(e, u);
  }
};
var w0 = Ce(y0(), 1);
var { createCanvas: wl } = w0.default,
  I0 = "canvas",
  Ar = class extends l {
    constructor(e, u = I0) {
      (super(e, u), (this[ge] = wl(300, 150)));
    }
    get width() {
      return this[ge].width;
    }
    set width(e) {
      (Me.set(this, "width", e), (this[ge].width = e));
    }
    get height() {
      return this[ge].height;
    }
    set height(e) {
      (Me.set(this, "height", e), (this[ge].height = e));
    }
    getContext(e) {
      return this[ge].getContext(e);
    }
    toDataURL(...e) {
      return this[ge].toDataURL(...e);
    }
  };
E(I0, Ar);
var Ws = class extends l {
  constructor(e, u = "legend") {
    super(e, u);
  }
};
var N0 = "option",
  lr = class extends l {
    constructor(e, u = N0) {
      super(e, u);
    }
    get value() {
      return h.get(this, "value");
    }
    set value(e) {
      h.set(this, "value", e);
    }
    get selected() {
      return C.get(this, "selected");
    }
    set selected(e) {
      let u = this.parentElement?.querySelector("option[selected]");
      (u && u !== this && (u.selected = !1), C.set(this, "selected", e));
    }
  };
E(N0, lr);
var Ys = class extends l {
  constructor(e, u = "span") {
    super(e, u);
  }
};
var Js = class extends l {
  constructor(e, u = "meter") {
    super(e, u);
  }
};
var Vs = class extends l {
  constructor(e, u = "video") {
    super(e, u);
  }
};
var qs = class extends l {
  constructor(e, u = "td") {
    super(e, u);
  }
};
var T0 = "title",
  qt = class extends Ze {
    constructor(e, u = T0) {
      super(e, u);
    }
  };
E(T0, qt);
var Zs = class extends l {
  constructor(e, u = "output") {
    super(e, u);
  }
};
var Ps = class extends l {
  constructor(e, u = "tr") {
    super(e, u);
  }
};
var _s = class extends l {
  constructor(e, u = "data") {
    super(e, u);
  }
};
var Xs = class extends l {
  constructor(e, u = "menu") {
    super(e, u);
  }
};
var D0 = "select",
  dr = class extends l {
    constructor(e, u = D0) {
      super(e, u);
    }
    get options() {
      let e = new U(),
        { firstElementChild: u } = this;
      for (; u; )
        (u.tagName === "OPTGROUP" ? e.push(...u.children) : e.push(u), (u = u.nextElementSibling));
      return e;
    }
    get disabled() {
      return C.get(this, "disabled");
    }
    set disabled(e) {
      C.set(this, "disabled", e);
    }
    get name() {
      return this.getAttribute("name");
    }
    set name(e) {
      this.setAttribute("name", e);
    }
    get value() {
      return this.querySelector("option[selected]")?.value;
    }
  };
E(D0, dr);
var js = class extends l {
  constructor(e, u = "br") {
    super(e, u);
  }
};
var v0 = "button",
  hr = class extends l {
    constructor(e, u = v0) {
      super(e, u);
    }
    get disabled() {
      return C.get(this, "disabled");
    }
    set disabled(e) {
      C.set(this, "disabled", e);
    }
    get name() {
      return this.getAttribute("name");
    }
    set name(e) {
      this.setAttribute("name", e);
    }
    get type() {
      return this.getAttribute("type");
    }
    set type(e) {
      this.setAttribute("type", e);
    }
  };
E(v0, hr);
var zs = class extends l {
  constructor(e, u = "map") {
    super(e, u);
  }
};
var $s = class extends l {
  constructor(e, u = "optgroup") {
    super(e, u);
  }
};
var ei = class extends l {
  constructor(e, u = "dl") {
    super(e, u);
  }
};
var B0 = "textarea",
  Zt = class extends Ze {
    constructor(e, u = B0) {
      super(e, u);
    }
    get disabled() {
      return C.get(this, "disabled");
    }
    set disabled(e) {
      C.set(this, "disabled", e);
    }
    get name() {
      return this.getAttribute("name");
    }
    set name(e) {
      this.setAttribute("name", e);
    }
    get placeholder() {
      return this.getAttribute("placeholder");
    }
    set placeholder(e) {
      this.setAttribute("placeholder", e);
    }
    get type() {
      return this.getAttribute("type");
    }
    set type(e) {
      this.setAttribute("type", e);
    }
    get value() {
      return this.textContent;
    }
    set value(e) {
      this.textContent = e;
    }
  };
E(B0, Zt);
var ti = class extends l {
  constructor(e, u = "font") {
    super(e, u);
  }
};
var ui = class extends l {
  constructor(e, u = "div") {
    super(e, u);
  }
};
var R0 = "link",
  fr = class extends l {
    constructor(e, u = R0) {
      super(e, u);
    }
    get disabled() {
      return C.get(this, "disabled");
    }
    set disabled(e) {
      C.set(this, "disabled", e);
    }
    get href() {
      return h.get(this, "href").trim();
    }
    set href(e) {
      h.set(this, "href", e);
    }
    get hreflang() {
      return h.get(this, "hreflang");
    }
    set hreflang(e) {
      h.set(this, "hreflang", e);
    }
    get media() {
      return h.get(this, "media");
    }
    set media(e) {
      h.set(this, "media", e);
    }
    get rel() {
      return h.get(this, "rel");
    }
    set rel(e) {
      h.set(this, "rel", e);
    }
    get type() {
      return h.get(this, "type");
    }
    set type(e) {
      h.set(this, "type", e);
    }
  };
E(R0, fr);
var M0 = "slot",
  pr = class extends l {
    constructor(e, u = M0) {
      super(e, u);
    }
    get name() {
      return this.getAttribute("name");
    }
    set name(e) {
      this.setAttribute("name", e);
    }
    assign() {}
    assignedNodes(e) {
      let u = !!this.name,
        r = this.getRootNode().host?.childNodes ?? [],
        s;
      if (
        (u ? (s = [...r].filter((i) => i.slot === this.name)) : (s = [...r].filter((i) => !i.slot)),
        e?.flatten)
      ) {
        let i = [];
        for (let n of s)
          n.localName === "slot" ? i.push(...n.assignedNodes({ flatten: !0 })) : i.push(n);
        s = i;
      }
      return s.length ? s : [...this.childNodes];
    }
    assignedElements(e) {
      let u = this.assignedNodes(e).filter((r) => r.nodeType === 1);
      return u.length ? u : [...this.children];
    }
  };
E(M0, pr);
var ri = class extends l {
  constructor(e, u = "form") {
    super(e, u);
  }
};
var F0 = "img",
  Pt = class extends l {
    constructor(e, u = F0) {
      super(e, u);
    }
    get alt() {
      return h.get(this, "alt");
    }
    set alt(e) {
      h.set(this, "alt", e);
    }
    get sizes() {
      return h.get(this, "sizes");
    }
    set sizes(e) {
      h.set(this, "sizes", e);
    }
    get src() {
      return h.get(this, "src");
    }
    set src(e) {
      h.set(this, "src", e);
    }
    get srcset() {
      return h.get(this, "srcset");
    }
    set srcset(e) {
      h.set(this, "srcset", e);
    }
    get title() {
      return h.get(this, "title");
    }
    set title(e) {
      h.set(this, "title", e);
    }
    get width() {
      return Me.get(this, "width");
    }
    set width(e) {
      Me.set(this, "width", e);
    }
    get height() {
      return Me.get(this, "height");
    }
    set height(e) {
      Me.set(this, "height", e);
    }
  };
E(F0, Pt);
var si = class extends l {
  constructor(e, u = "pre") {
    super(e, u);
  }
};
var ii = class extends l {
  constructor(e, u = "ul") {
    super(e, u);
  }
};
var k0 = "meta",
  gr = class extends l {
    constructor(e, u = k0) {
      super(e, u);
    }
    get name() {
      return h.get(this, "name");
    }
    set name(e) {
      h.set(this, "name", e);
    }
    get httpEquiv() {
      return h.get(this, "http-equiv");
    }
    set httpEquiv(e) {
      h.set(this, "http-equiv", e);
    }
    get content() {
      return h.get(this, "content");
    }
    set content(e) {
      h.set(this, "content", e);
    }
    get charset() {
      return h.get(this, "charset");
    }
    set charset(e) {
      h.set(this, "charset", e);
    }
    get media() {
      return h.get(this, "media");
    }
    set media(e) {
      h.set(this, "media", e);
    }
  };
E(k0, gr);
var ni = class extends l {
  constructor(e, u = "picture") {
    super(e, u);
  }
};
var oi = class extends l {
  constructor(e, u = "area") {
    super(e, u);
  }
};
var ai = class extends l {
  constructor(e, u = "ol") {
    super(e, u);
  }
};
var ci = class extends l {
  constructor(e, u = "caption") {
    super(e, u);
  }
};
var O0 = "a",
  mr = class extends l {
    constructor(e, u = O0) {
      super(e, u);
    }
    get href() {
      return encodeURI(decodeURI(h.get(this, "href"))).trim();
    }
    set href(e) {
      h.set(this, "href", decodeURI(e));
    }
    get download() {
      return encodeURI(decodeURI(h.get(this, "download")));
    }
    set download(e) {
      h.set(this, "download", decodeURI(e));
    }
    get target() {
      return h.get(this, "target");
    }
    set target(e) {
      h.set(this, "target", e);
    }
    get type() {
      return h.get(this, "type");
    }
    set type(e) {
      h.set(this, "type", e);
    }
    get rel() {
      return h.get(this, "rel");
    }
    set rel(e) {
      h.set(this, "rel", e);
    }
  };
E(O0, mr);
var Ai = class extends l {
  constructor(e, u = "label") {
    super(e, u);
  }
};
var li = class extends l {
  constructor(e, u = "unknown") {
    super(e, u);
  }
};
var di = class extends l {
  constructor(e, u = "mod") {
    super(e, u);
  }
};
var hi = class extends l {
  constructor(e, u = "details") {
    super(e, u);
  }
};
var L0 = "source",
  br = class extends l {
    constructor(e, u = L0) {
      super(e, u);
    }
    get src() {
      return h.get(this, "src");
    }
    set src(e) {
      h.set(this, "src", e);
    }
    get srcset() {
      return h.get(this, "srcset");
    }
    set srcset(e) {
      h.set(this, "srcset", e);
    }
    get sizes() {
      return h.get(this, "sizes");
    }
    set sizes(e) {
      h.set(this, "sizes", e);
    }
    get type() {
      return h.get(this, "type");
    }
    set type(e) {
      h.set(this, "type", e);
    }
  };
E(L0, br);
var fi = class extends l {
  constructor(e, u = "track") {
    super(e, u);
  }
};
var pi = class extends l {
  constructor(e, u = "marquee") {
    super(e, u);
  }
};
var G0 = {
  HTMLElement: l,
  HTMLTemplateElement: rr,
  HTMLHtmlElement: ds,
  HTMLScriptElement: Wt,
  HTMLFrameElement: hs,
  HTMLIFrameElement: sr,
  HTMLObjectElement: fs,
  HTMLHeadElement: ps,
  HTMLBodyElement: gs,
  HTMLStyleElement: Vt,
  HTMLTimeElement: or,
  HTMLFieldSetElement: Ts,
  HTMLEmbedElement: Ds,
  HTMLHRElement: vs,
  HTMLProgressElement: Bs,
  HTMLParagraphElement: Rs,
  HTMLTableElement: Ms,
  HTMLFrameSetElement: Fs,
  HTMLLIElement: ks,
  HTMLBaseElement: Os,
  HTMLDataListElement: Ls,
  HTMLInputElement: ar,
  HTMLParamElement: Gs,
  HTMLMediaElement: Qs,
  HTMLAudioElement: Hs,
  HTMLHeadingElement: cr,
  HTMLDirectoryElement: Ks,
  HTMLQuoteElement: Us,
  HTMLCanvasElement: Ar,
  HTMLLegendElement: Ws,
  HTMLOptionElement: lr,
  HTMLSpanElement: Ys,
  HTMLMeterElement: Js,
  HTMLVideoElement: Vs,
  HTMLTableCellElement: qs,
  HTMLTitleElement: qt,
  HTMLOutputElement: Zs,
  HTMLTableRowElement: Ps,
  HTMLDataElement: _s,
  HTMLMenuElement: Xs,
  HTMLSelectElement: dr,
  HTMLBRElement: js,
  HTMLButtonElement: hr,
  HTMLMapElement: zs,
  HTMLOptGroupElement: $s,
  HTMLDListElement: ei,
  HTMLTextAreaElement: Zt,
  HTMLFontElement: ti,
  HTMLDivElement: ui,
  HTMLLinkElement: fr,
  HTMLSlotElement: pr,
  HTMLFormElement: ri,
  HTMLImageElement: Pt,
  HTMLPreElement: si,
  HTMLUListElement: ii,
  HTMLMetaElement: gr,
  HTMLPictureElement: ni,
  HTMLAreaElement: oi,
  HTMLOListElement: ai,
  HTMLTableCaptionElement: ci,
  HTMLAnchorElement: mr,
  HTMLLabelElement: Ai,
  HTMLUnknownElement: li,
  HTMLModElement: di,
  HTMLDetailsElement: hi,
  HTMLSourceElement: br,
  HTMLTrackElement: fi,
  HTMLMarqueeElement: pi,
};
var gi = { test: () => !0 },
  Q0 = {
    "text/html": {
      docType: "<!DOCTYPE html>",
      ignoreCase: !0,
      voidElements:
        /^(?:area|base|br|col|embed|hr|img|input|keygen|link|menuitem|meta|param|source|track|wbr)$/i,
    },
    "image/svg+xml": {
      docType: '<?xml version="1.0" encoding="utf-8"?>',
      ignoreCase: !1,
      voidElements: gi,
    },
    "text/xml": {
      docType: '<?xml version="1.0" encoding="utf-8"?>',
      ignoreCase: !1,
      voidElements: gi,
    },
    "application/xml": {
      docType: '<?xml version="1.0" encoding="utf-8"?>',
      ignoreCase: !1,
      voidElements: gi,
    },
    "application/xhtml+xml": {
      docType: '<?xml version="1.0" encoding="utf-8"?>',
      ignoreCase: !1,
      voidElements: gi,
    },
  };
var Cu = class extends ne {
  constructor(e, u = {}) {
    (super(e, u), (this.detail = u.detail));
  }
};
var Sr = class extends ne {
  constructor(e, u = {}) {
    (super(e, u),
      (this.inputType = u.inputType),
      (this.data = u.data),
      (this.dataTransfer = u.dataTransfer),
      (this.isComposing = u.isComposing || !1),
      (this.ranges = u.ranges));
  }
};
var H0 = (t) =>
  class extends Pt {
    constructor(u, r) {
      switch ((super(t), arguments.length)) {
        case 1:
          ((this.height = u), (this.width = u));
          break;
        case 2:
          ((this.height = r), (this.width = u));
          break;
      }
    }
  };
var K0 = ({ [J]: t, [g]: e }, u = null) => {
    Qr(t[T], e[p]);
    do {
      let r = K(t),
        s = r === e ? r : r[p];
      (u ? u.insertBefore(t, u[g]) : t.remove(), (t = s));
    } while (t !== e);
  },
  mi = class t {
    constructor() {
      ((this[J] = null), (this[g] = null), (this.commonAncestorContainer = null));
    }
    insertNode(e) {
      this[g].parentNode.insertBefore(e, this[J]);
    }
    selectNode(e) {
      ((this[J] = e), (this[g] = K(e)));
    }
    selectNodeContents(e) {
      (this.selectNode(e), (this.commonAncestorContainer = e));
    }
    surroundContents(e) {
      e.replaceChildren(this.extractContents());
    }
    setStartBefore(e) {
      this[J] = e;
    }
    setStartAfter(e) {
      this[J] = e.nextSibling;
    }
    setEndBefore(e) {
      this[g] = K(e.previousSibling);
    }
    setEndAfter(e) {
      this[g] = K(e);
    }
    cloneContents() {
      let { [J]: e, [g]: u } = this,
        r = e.ownerDocument.createDocumentFragment();
      for (; e !== u; ) (r.insertBefore(e.cloneNode(!0), r[g]), (e = K(e)), e !== u && (e = e[p]));
      return r;
    }
    deleteContents() {
      K0(this);
    }
    extractContents() {
      let e = this[J].ownerDocument.createDocumentFragment();
      return (K0(this, e), e);
    }
    createContextualFragment(e) {
      let { commonAncestorContainer: u } = this,
        r = "ownerSVGElement" in u,
        s = r ? u.ownerDocument : u,
        i = Hr(s, e);
      if (r) {
        let n = [...i.childNodes];
        ((i = s.createDocumentFragment()),
          Object.setPrototypeOf(i, Qe.prototype),
          (i.ownerSVGElement = s));
        for (let o of n)
          (Object.setPrototypeOf(o, Qe.prototype), (o.ownerSVGElement = s), i.appendChild(o));
      } else this.selectNode(i);
      return i;
    }
    cloneRange() {
      let e = new t();
      return ((e[J] = this[J]), (e[g] = this[g]), e);
    }
  };
var Il = ({ nodeType: t }, e) => {
    switch (t) {
      case 1:
        return e & un;
      case 3:
        return e & rn;
      case 8:
        return e & nn;
      case 4:
        return e & sn;
    }
    return 0;
  },
  bi = class {
    constructor(e, u = tn) {
      ((this.root = e), (this.currentNode = e), (this.whatToShow = u));
      let { [p]: r, [g]: s } = e;
      if (e.nodeType === 9) {
        let { documentElement: n } = e;
        ((r = n), (s = n[g]));
      }
      let i = [];
      for (; r && r !== s; ) (Il(r, u) && i.push(r), (r = r[p]));
      this[G] = { i: 0, nodes: i };
    }
    nextNode() {
      let e = this[G];
      return ((this.currentNode = e.i < e.nodes.length ? e.nodes[e.i++] : null), this.currentNode);
    }
  };
var U0 = (t, e, u) => {
    let { [p]: r, [g]: s } = e;
    return t.call({ ownerDocument: e, [p]: r, [g]: s }, u);
  },
  W0 = Jo({}, Ya, G0, {
    CustomEvent: Cu,
    Event: ne,
    EventTarget: It,
    InputEvent: Sr,
    NamedNodeMap: gu,
    NodeList: U,
  }),
  Si = new WeakMap(),
  xe = class extends Dt {
    constructor(e) {
      (super(null, "#document", 9),
        (this[se] = { active: !1, registry: null }),
        (this[We] = { active: !1, class: null }),
        (this[Be] = Q0[e]),
        (this[St] = null),
        (this[Nu] = null),
        (this[$t] = null),
        (this[ge] = null),
        (this[xt] = null));
    }
    get defaultView() {
      return (
        Si.has(this) ||
          Si.set(
            this,
            new Proxy(globalThis, {
              set: (e, u, r) => {
                switch (u) {
                  case "addEventListener":
                  case "removeEventListener":
                  case "dispatchEvent":
                    this[zt][u] = r;
                    break;
                  default:
                    e[u] = r;
                    break;
                }
                return !0;
              },
              get: (e, u) => {
                switch (u) {
                  case "addEventListener":
                  case "removeEventListener":
                  case "dispatchEvent":
                    if (!this[zt]) {
                      let r = (this[zt] = new It());
                      ((r.dispatchEvent = r.dispatchEvent.bind(r)),
                        (r.addEventListener = r.addEventListener.bind(r)),
                        (r.removeEventListener = r.removeEventListener.bind(r)));
                    }
                    return this[zt][u];
                  case "document":
                    return this;
                  case "navigator":
                    return {
                      userAgent:
                        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/88.0.4324.150 Safari/537.36",
                    };
                  case "window":
                    return Si.get(this);
                  case "customElements":
                    return (this[se].registry || (this[se] = new Kr(this)), this[se]);
                  case "performance":
                    return e.performance;
                  case "DOMParser":
                    return this[Nu];
                  case "Image":
                    return (this[ge] || (this[ge] = H0(this)), this[ge]);
                  case "MutationObserver":
                    return (this[We].class || (this[We] = new Yr(this)), this[We].class);
                }
                return (this[$t] && this[$t][u]) || W0[u] || e[u];
              },
            }),
          ),
        Si.get(this)
      );
    }
    get doctype() {
      let e = this[St];
      if (e) return e;
      let { firstChild: u } = this;
      return u && u.nodeType === 10 ? (this[St] = u) : null;
    }
    set doctype(e) {
      if (/^([a-z:]+)(\s+system|\s+public(\s+"([^"]+)")?)?(\s+"([^"]+)")?/i.test(e)) {
        let { $1: u, $4: r, $6: s } = RegExp;
        ((this[St] = new lt(this, u, r, s)), nt(this, this[St], this[p]));
      }
    }
    get documentElement() {
      return this.firstElementChild;
    }
    get isConnected() {
      return !0;
    }
    _getParent() {
      return this[zt];
    }
    createAttribute(e) {
      return new Ie(this, e);
    }
    createCDATASection(e) {
      return new Nt(this, e);
    }
    createComment(e) {
      return new Tt(this, e);
    }
    createDocumentFragment() {
      return new Kt(this);
    }
    createDocumentType(e, u, r) {
      return new lt(this, e, u, r);
    }
    createElement(e) {
      return new Ge(this, e);
    }
    createRange() {
      let e = new mi();
      return ((e.commonAncestorContainer = this), e);
    }
    createTextNode(e) {
      return new De(this, e);
    }
    createTreeWalker(e, u = -1) {
      return new bi(e, u);
    }
    createNodeIterator(e, u = -1) {
      return this.createTreeWalker(e, u);
    }
    createEvent(e) {
      let u = Vo(e === "Event" ? new ne("") : new Cu(""));
      return (
        (u.initEvent = u.initCustomEvent =
          (r, s = !1, i = !1, n) => {
            ((u.bubbles = !!s),
              qo(u, {
                type: { value: r },
                canBubble: { value: s },
                cancelable: { value: i },
                detail: { value: n },
              }));
          }),
        u
      );
    }
    cloneNode(e = !1) {
      let { constructor: u, [se]: r, [St]: s } = this,
        i = new u();
      if (((i[se] = r), e)) {
        let n = i[g],
          { childNodes: o } = this;
        for (let { length: a } = o, c = 0; c < a; c++) i.insertBefore(o[c].cloneNode(!0), n);
        s && (i[St] = o[0]);
      }
      return i;
    }
    importNode(e) {
      let u = 1 < arguments.length && !!arguments[1],
        r = e.cloneNode(u),
        { [se]: s } = this,
        { active: i } = s,
        n = (o) => {
          let { ownerDocument: a, nodeType: c } = o;
          ((o.ownerDocument = this), i && a !== this && c === 1 && s.upgrade(o));
        };
      if ((n(r), u))
        switch (r.nodeType) {
          case 1:
          case 11: {
            let { [p]: o, [g]: a } = r;
            for (; o !== a; ) (o.nodeType === 1 && n(o), (o = o[p]));
            break;
          }
        }
      return r;
    }
    toString() {
      return this.childNodes.join("");
    }
    querySelector(e) {
      return U0(super.querySelector, this, e);
    }
    querySelectorAll(e) {
      return U0(super.querySelectorAll, this, e);
    }
    getElementsByTagNameNS(e, u) {
      return this.getElementsByTagName(u);
    }
    createAttributeNS(e, u) {
      return this.createAttribute(u);
    }
    createElementNS(e, u, r) {
      return e === kt ? new Qe(this, u, null) : this.createElement(u, r);
    }
  };
H(
  (W0.Document = function () {
    oe();
  }),
  xe,
).prototype = xe.prototype;
var Nl = (t, e, u, r) => {
    if (!e && nu.has(u)) {
      let n = nu.get(u);
      return new n(t, u);
    }
    let {
      [se]: { active: s, registry: i },
    } = t;
    if (s) {
      let n = e ? r.is : u;
      if (i.has(n)) {
        let { Class: o } = i.get(n),
          a = new o(t, u);
        return (ot.set(a, { connected: !1 }), a);
      }
    }
    return new l(t, u);
  },
  xr = class extends xe {
    constructor() {
      super("text/html");
    }
    get all() {
      let e = new U(),
        { [p]: u, [g]: r } = this;
      for (; u !== r; ) (u.nodeType === 1 && e.push(u), (u = u[p]));
      return e;
    }
    get head() {
      let { documentElement: e } = this,
        { firstElementChild: u } = e;
      return ((!u || u.tagName !== "HEAD") && ((u = this.createElement("head")), e.prepend(u)), u);
    }
    get body() {
      let { head: e } = this,
        { nextElementSibling: u } = e;
      return ((!u || u.tagName !== "BODY") && ((u = this.createElement("body")), e.after(u)), u);
    }
    get title() {
      let { head: e } = this;
      return e.getElementsByTagName("title").at(0)?.textContent || "";
    }
    set title(e) {
      let { head: u } = this,
        r = u.getElementsByTagName("title").at(0);
      r
        ? (r.textContent = e)
        : (u.insertBefore(this.createElement("title"), u.firstChild).textContent = e);
    }
    createElement(e, u) {
      let r = !!(u && u.is),
        s = Nl(this, r, e, u);
      return (r && s.setAttribute("is", u.is), s);
    }
  };
var xi = class extends xe {
  constructor() {
    super("image/svg+xml");
  }
  toString() {
    return this[Be].docType + super.toString();
  }
};
var Ci = class extends xe {
  constructor() {
    super("text/xml");
  }
  toString() {
    return this[Be].docType + super.toString();
  }
};
var Cr = class t {
  parseFromString(e, u, r = null) {
    let s = !1,
      i;
    return (
      u === "text/html"
        ? ((s = !0), (i = new xr()))
        : u === "image/svg+xml"
          ? (i = new xi())
          : (i = new Ci()),
      (i[Nu] = t),
      r && (i[$t] = r),
      s && e === "..." && (e = "<!doctype html><html><head></head><body></body></html>"),
      e ? Wr(i, s, e) : i
    );
  }
};
var { parse: c6 } = JSON;
function Tl() {
  oe();
}
H(Tl, xe).prototype = xe.prototype;
var Dl = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"),
  Y0 = (t) => t.replace(/<(\/textarea)/gi, "&lt;$1"),
  eo = (t) => t,
  vl = l.prototype.toString,
  J0 = !1,
  yi = new WeakSet(),
  Ei = new Set(["style", "script"]),
  Z0 = new Set([...Ei, "title"]),
  Bl = /(<!\[CDATA\[[\s\S]*?\]\]>)/,
  P0 = (t, e, u) =>
    t
      .split(Bl)
      .map((r, s) => (s % 2 ? u(r) : e(r)))
      .join(""),
  _0 = (t) => t.slice(9, -3),
  X0 = (t) => P0(t, eo, _0),
  to = (t) => {
    let e = X0(t);
    return e.replace(vi(e) === e ? /</g : /[<&]/g, "<![CDATA[$&]]>");
  },
  j0 = (t) =>
    X0(t)
      .replace(/&/g, "&amp;")
      .replace(/>/g, "&gt;")
      .replace(/<(?!<*[A-Za-z!/?])/g, "&lt;")
      .replace(/</g, "<![CDATA[<]]>");
function Rl(t, e) {
  let u = t.parentElement,
    r = u?.localName.toLowerCase() ?? "";
  return !u || !Z0.has(r) || yi.has(u.ownerDocument)
    ? e
    : vt(u)
      ? Ei.has(r)
        ? to(t.data)
        : j0(t.data)
      : Ei.has(r)
        ? t.data
        : e;
}
function Ml({ name: t, value: e }, u) {
  if (!e.includes("&") || no(e) === e) return u;
  let r = e.replace(/"/g, "&quot;");
  return u === `${t}="${r}"` ? `${t}="${e.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"` : u;
}
var Fl = (t) => `<!--${t.data.replace(/^-?>|--!?>/g, (e) => `${e.slice(0, -1)}&gt;`)}-->`;
function kl() {
  let t = Object.getOwnPropertyDescriptor(mu.prototype, "innerHTML");
  Object.defineProperty(mu.prototype, "innerHTML", {
    ...t,
    set(e) {
      (t.set.call(this, e),
        !yi.has(this.ownerDocument) && (tc(this, String(e)), uc(this, String(e))));
    },
  });
}
function Ol(t) {
  let e = t.localName.toLowerCase();
  return Hl.has(e) ? !0 : !uo.has(e) && !V0.has(e) && vt(t, V0);
}
function Ll() {
  let t = bu.prototype.toString;
  function e() {
    return t.call(this).replace(/ \/>$/, `></${this.localName}>`);
  }
  Object.defineProperty(bu.prototype, "toString", {
    configurable: !0,
    get() {
      return this.localName && !this.firstChild && !Ol(this) ? e : t;
    },
  });
}
function $n(t, e) {
  let u = t.prototype.toString;
  Object.defineProperty(t.prototype, "toString", {
    configurable: !0,
    writable: !0,
    value() {
      return e(this, u.call(this));
    },
  });
}
function Gl() {
  if (!J0) {
    J0 = !0;
    for (let [t, e, u] of [
      [qt, Dl, j0],
      [Zt, Y0, Y0],
      [Vt, eo, to],
      [Wt, eo, to],
    ])
      Object.defineProperty(t.prototype, "toString", {
        configurable: !0,
        writable: !0,
        value() {
          let r = vl.call(this.cloneNode()),
            s = r.lastIndexOf("</"),
            n = vt(this) && !yi.has(this.ownerDocument) ? u : e;
          return r.slice(0, s) + n(this.textContent ?? "") + r.slice(s);
        },
      });
    (kl(), Ll(), $n(tr, Rl), $n(er, Fl), $n($u, Ml));
  }
}
var Ql = new Set(["title", "style", "script", "textarea", "xmp"]),
  uo = new Set(["svg", "math"]),
  z0 = new Set(["foreignobject", "desc"]),
  V0 = new Set([...z0, "title", "mi", "mo", "mn", "ms", "mtext", "annotation-xml"]),
  Hl = new Set("area base br col embed hr img input link meta param source track wbr".split(" ")),
  Kl = /<[A-Za-z!/?]/,
  Ul = new Set(["noscript", "iframe", "noembed", "noframes"]),
  q0 = "--!>",
  $0 = 128,
  Wl = /<!\[CDATA\[[\s\S]*?\]\]>/g,
  ec = "<![CDATA[",
  Yl = class extends Error {
    constructor() {
      (super(
        "This HTML has tags or comments inside an SVG or MathML title, style, script, textarea or xmp element, an end tag inside a comment or attribute of a noscript, iframe, noembed or noframes element, a comment holding --!>, or a <![CDATA[ outside SVG and MathML, which can't be read the way a browser reads them.",
      ),
        (this.name = "HtmlReadUnlikeBrowserError"));
    }
  };
function vt(t, e = z0) {
  for (let u = t.parentElement; u; u = u.parentElement) {
    let r = u.localName.toLowerCase();
    if (e.has(r)) return !1;
    if (uo.has(r)) return !0;
  }
  return !1;
}
var Jl = (t) => t.nodeValue?.startsWith("[CDATA[") === !0 && !vt(t);
function Vl(t) {
  let e = 0;
  return ({ data: u }) => {
    if (!u.startsWith("[CDATA[")) return !1;
    let r = t.indexOf(u, e);
    return r < 0 ? !0 : ((e = r + u.length), !t.startsWith("<!--", r - 4));
  };
}
function tc(t, e) {
  if (!e.includes(ec)) return;
  let u = t.ownerDocument ?? t,
    r = Vl(e),
    s = [],
    i = u.createTreeWalker(t, $0);
  for (; i.nextNode(); ) {
    let n = i.currentNode;
    r(n) && vt(n) && s.push(n);
  }
  for (let n of s) n.replaceWith(u.createTextNode(n.data.slice(7).replace(/\]\]$/, "")));
}
function ql(t) {
  let e = t.localName.toLowerCase();
  if (!Z0.has(e) || !vt(t)) return;
  let u = t.textContent ?? "",
    r = Ei.has(e) ? vi : (i) => i,
    s = P0(u, r, _0);
  s !== u && (t.textContent = s);
}
function uc(t, e) {
  if (!("localName" in t && (uo.has(t.localName) || vt(t))) && !/<(?:svg|math)[\s/>]/i.test(e))
    return;
  let r = t.firstElementChild;
  for (; r; r = rc(r, t)) ql(r);
}
function Zl(t) {
  let e = t.localName.toLowerCase();
  return Ul.has(e)
    ? new RegExp(`</${e}[\\t\\n\\f\\r />]`, "i").test(t.innerHTML)
    : Ql.has(e) && vt(t) && Kl.test((t.textContent ?? "").replace(Wl, ""));
}
function rc(t, e) {
  if (t.firstElementChild) return t.firstElementChild;
  for (let u = t; u && u !== e; u = u.parentElement)
    if (u.nextElementSibling) return u.nextElementSibling;
  return null;
}
function Pl(t, e) {
  for (let r = t.firstElementChild; r; r = rc(r)) if (Zl(r)) return !0;
  if (!e.includes(q0) && !e.includes(ec)) return !1;
  let u = t.createTreeWalker(t, $0);
  for (; u.nextNode(); ) {
    let r = u.currentNode;
    if (r.nodeValue?.includes(q0) || Jl(r)) return !0;
  }
  return !1;
}
function _l(t, e) {
  if ((tc(t, e), Pl(t, e))) throw new Yl();
  uc(t, e);
}
var sc = class extends Cr {
  constructor() {
    (super(), Gl());
  }
  parseFromString(t, e, u) {
    let r = super.parseFromString(t, e, u);
    return (e === "text/html" ? _l(r, t) : yi.add(r), r);
  }
};
var ic = new Set([
    "svg",
    "g",
    "defs",
    "symbol",
    "use",
    "image",
    "a",
    "switch",
    "rect",
    "circle",
    "ellipse",
    "line",
    "polyline",
    "polygon",
    "path",
    "text",
    "tspan",
    "textPath",
    "linearGradient",
    "radialGradient",
    "stop",
    "pattern",
    "mask",
    "clipPath",
    "marker",
    "filter",
    "feBlend",
    "feColorMatrix",
    "feComponentTransfer",
    "feComposite",
    "feConvolveMatrix",
    "feDiffuseLighting",
    "feDisplacementMap",
    "feDistantLight",
    "feDropShadow",
    "feFlood",
    "feFuncA",
    "feFuncB",
    "feFuncG",
    "feFuncR",
    "feGaussianBlur",
    "feImage",
    "feMerge",
    "feMergeNode",
    "feMorphology",
    "feOffset",
    "fePointLight",
    "feSpecularLighting",
    "feSpotLight",
    "feTile",
    "feTurbulence",
    "title",
    "desc",
    "metadata",
    "style",
  ]),
  nc = new Set([
    "id",
    "class",
    "style",
    "transform",
    "viewBox",
    "width",
    "height",
    "x",
    "y",
    "x1",
    "y1",
    "x2",
    "y2",
    "cx",
    "cy",
    "r",
    "rx",
    "ry",
    "fx",
    "fy",
    "points",
    "d",
    "offset",
    "enable-background",
    "gradientUnits",
    "gradientTransform",
    "spreadMethod",
    "patternUnits",
    "patternContentUnits",
    "patternTransform",
    "maskUnits",
    "maskContentUnits",
    "clipPathUnits",
    "clip-rule",
    "filterUnits",
    "primitiveUnits",
    "preserveAspectRatio",
    "space",
    "lang",
    "role",
    "focusable",
    "tabindex",
    "version",
    "baseProfile",
    "fill",
    "fill-opacity",
    "fill-rule",
    "stroke",
    "stroke-width",
    "stroke-opacity",
    "stroke-linecap",
    "stroke-linejoin",
    "stroke-miterlimit",
    "stroke-dasharray",
    "stroke-dashoffset",
    "opacity",
    "color",
    "stop-color",
    "stop-opacity",
    "font-family",
    "font-size",
    "font-weight",
    "font-style",
    "text-anchor",
    "dominant-baseline",
    "alignment-baseline",
    "letter-spacing",
    "word-spacing",
    "text-decoration",
    "clip-path",
    "mask",
    "filter",
    "marker-start",
    "marker-mid",
    "marker-end",
    "marker",
    "cursor",
    "pointer-events",
    "visibility",
    "display",
    "overflow",
    "vector-effect",
    "paint-order",
    "color-interpolation",
    "color-interpolation-filters",
    "isolation",
    "mix-blend-mode",
    "startOffset",
    "method",
    "spacing",
    "side",
    "textLength",
    "lengthAdjust",
    "in",
    "in2",
    "result",
    "mode",
    "type",
    "values",
    "dx",
    "dy",
    "stdDeviation",
    "edgeMode",
    "k1",
    "k2",
    "k3",
    "k4",
    "operator",
    "radius",
    "scale",
    "xChannelSelector",
    "yChannelSelector",
    "baseFrequency",
    "numOctaves",
    "seed",
    "stitchTiles",
    "tableValues",
    "slope",
    "intercept",
    "amplitude",
    "exponent",
    "order",
    "divisor",
    "bias",
    "targetX",
    "targetY",
    "kernelMatrix",
    "preserveAlpha",
    "kernelUnitLength",
    "surfaceScale",
    "diffuseConstant",
    "specularConstant",
    "specularExponent",
    "lighting-color",
    "flood-color",
    "flood-opacity",
    "azimuth",
    "elevation",
    "pointsAtX",
    "pointsAtY",
    "pointsAtZ",
    "limitingConeAngle",
  ]);
function Xl(t) {
  let e = t.lastIndexOf(":");
  return e === -1 ? t : t.slice(e + 1);
}
function jl(t, e) {
  let u = t.trim();
  return u.startsWith("#") ? !0 : /^data:image\//i.test(u) && e.toLowerCase() !== "a";
}
var zl = new Set([
  "",
  "url",
  "rgb",
  "rgba",
  "hsl",
  "hsla",
  "hwb",
  "lab",
  "lch",
  "oklab",
  "oklch",
  "color",
  "color-mix",
  "var",
  "calc",
  "min",
  "max",
  "clamp",
  "matrix",
  "matrix3d",
  "translate",
  "translatex",
  "translatey",
  "translatez",
  "translate3d",
  "scale",
  "scalex",
  "scaley",
  "scalez",
  "scale3d",
  "rotate",
  "rotatex",
  "rotatey",
  "rotatez",
  "rotate3d",
  "skew",
  "skewx",
  "skewy",
  "perspective",
  "cubic-bezier",
  "steps",
  "blur",
  "brightness",
  "contrast",
  "drop-shadow",
  "grayscale",
  "hue-rotate",
  "invert",
  "opacity",
  "saturate",
  "sepia",
]);
function $l(t, e) {
  if (t === void 0) return e ?? "";
  let u = parseInt(t, 16);
  return u === 0 || u > 1114111 || (u >= 55296 && u <= 57343) ? "\uFFFD" : String.fromCodePoint(u);
}
function ed(t) {
  return t
    .replace(
      /\r\n?|\f/g,
      `
`,
    )
    .replace(/\\([0-9a-f]{1,6})[ \t\n]?|\\([\s\S])/gi, (e, u, r) => $l(u, r))
    .toLowerCase();
}
function td(t) {
  return t !== void 0 && /[-\w]/.test(t);
}
function ud(t, e) {
  let u = e;
  for (; td(t[u - 1]); ) u--;
  return t.slice(u, e);
}
function rd(t) {
  for (let e = t.indexOf("("); e !== -1; e = t.indexOf("(", e + 1))
    if (!zl.has(ud(t, e))) return !1;
  return !0;
}
function sd(t) {
  let e = t.trim().replace(/^['"]/, "");
  return e.startsWith("#") && !e.includes("(");
}
function id(t) {
  for (let e = t.indexOf("url("); e !== -1; ) {
    let u = t.indexOf(")", e + 4);
    if (u === -1 || !sd(t.slice(e + 4, u))) return !1;
    e = t.indexOf("url(", u + 1);
  }
  return !0;
}
function oc(t) {
  let e = ed(t);
  return !e.includes("@import") && rd(e) && id(e);
}
function nd(t) {
  return t === "xmlns" || t.startsWith("xmlns:");
}
function od(t) {
  return nc.has(t) || t.startsWith("aria-") || t.startsWith("data-");
}
function ad(t, e, u) {
  if (nd(e)) return !0;
  let r = Xl(e);
  return r === "href" ? jl(u, t) : od(r) && oc(u);
}
function H6(t) {
  let e = new sc().parseFromString(t, "image/svg+xml"),
    u = e.documentElement;
  if (!u) return "";
  for (let r of [...e.querySelectorAll("*")])
    if (r.isConnected) {
      if (!ic.has(r.tagName)) {
        r.remove();
        continue;
      }
      if (r.tagName === "style" && !oc(r.textContent)) {
        r.remove();
        continue;
      }
      for (let s of [...r.attributes]) ad(r.tagName, s.name, s.value) || r.removeAttribute(s.name);
    }
  return u.isConnected ? u.outerHTML : "";
}
export { H6 as sanitizeSvg };
