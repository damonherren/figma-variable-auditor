// Figma Variable Auditor — main plugin code

figma.showUI(__html__, { width: 520, height: 640, title: "Variable Auditor" });

figma.ui.onmessage = async function (msg) {
  if (msg.type === "scan") {
    try {
      var issues = await scan();
      figma.ui.postMessage({ type: "results", issues: issues });
    } catch (err) {
      figma.ui.postMessage({ type: "error", message: String(err) });
    }
  } else if (msg.type === "select") {
    var node = figma.getNodeById(msg.nodeId);
    if (node && node.type !== "DOCUMENT" && node.type !== "PAGE") {
      figma.currentPage.selection = [node];
      figma.viewport.scrollAndZoomIntoView([node]);
    }
  } else if (msg.type === "close") {
    figma.closePlugin();
  }
};

// ─── Utilities ────────────────────────────────────────────────────────────────

function toHex(v) {
  return Math.round(v * 255).toString(16).padStart(2, "0");
}

function colorHex(c) {
  return "#" + toHex(c.r) + toHex(c.g) + toHex(c.b);
}

// Returns true if the given property (or array index of that property) is
// bound to a variable on the node.
function isBound(node, prop, index) {
  if (!node.boundVariables) return false;
  var b = node.boundVariables[prop];
  if (!b) return false;
  if (index !== undefined) return !!(Array.isArray(b) && b[index]);
  return true;
}

// Build a short breadcrumb path: "Grandparent › Parent › Node"
function getPath(node) {
  var parts = [];
  var n = node;
  var depth = 0;
  while (n && n.type !== "PAGE" && depth < 4) {
    parts.unshift(n.name);
    n = n.parent;
    depth++;
  }
  if (n && n.type !== "PAGE") parts.unshift("…");
  return parts.join(" › ");
}

function issue(node, path, category, property, value, suggestions) {
  return {
    nodeId: node.id,
    nodeName: node.name,
    nodePath: path,
    category: category,
    property: property,
    value: value,
    suggestions: suggestions || [],
  };
}

// ─── Variable lookup ──────────────────────────────────────────────────────────

// Builds two maps from the file's local variables:
//   colorMap:  "#rrggbb"  → [{ name, collection }]
//   numberMap: "12"       → [{ name, collection }]
// Aliased variables are included by resolving their chain to a raw value.
async function buildVariableLookup() {
  var allVars = await figma.variables.getLocalVariablesAsync();
  var allCollections = await figma.variables.getLocalVariableCollectionsAsync();

  var collectionNameById = {};
  for (var col of allCollections) collectionNameById[col.id] = col.name;

  // Build id → variable map so we can follow alias chains
  var varById = {};
  for (var v of allVars) varById[v.id] = v;

  var colorMap = {};
  var numberMap = {};

  for (var variable of allVars) {
    var collectionName = collectionNameById[variable.variableCollectionId] || "";
    var rawValue = resolveRawValue(variable, varById);
    if (rawValue === null) continue;

    var entry = { name: variable.name, collection: collectionName };

    if (variable.resolvedType === "COLOR" && typeof rawValue === "object") {
      var hex = colorHex(rawValue);
      if (!colorMap[hex]) colorMap[hex] = [];
      if (!colorMap[hex].some(function (e) { return e.name === variable.name; })) {
        colorMap[hex].push(entry);
      }
    } else if (variable.resolvedType === "FLOAT" && typeof rawValue === "number") {
      // Normalize to avoid float imprecision (e.g. 8.000000001 → "8")
      var key = String(Math.round(rawValue * 100) / 100);
      if (!numberMap[key]) numberMap[key] = [];
      if (!numberMap[key].some(function (e) { return e.name === variable.name; })) {
        numberMap[key].push(entry);
      }
    }
  }

  return { colorMap: colorMap, numberMap: numberMap };
}

// Follow alias chains until we reach a raw value.
// Returns null if the chain is broken or circular.
function resolveRawValue(variable, varById) {
  var visited = {};
  var current = variable;
  while (current) {
    if (visited[current.id]) return null; // circular alias
    visited[current.id] = true;

    var modeIds = Object.keys(current.valuesByMode);
    if (modeIds.length === 0) return null;
    var value = current.valuesByMode[modeIds[0]];

    if (value && typeof value === "object" && value.type === "VARIABLE_ALIAS") {
      current = varById[value.id] || null;
    } else {
      return value;
    }
  }
  return null;
}

function suggestColor(hex, lookup) {
  return lookup.colorMap[hex] || [];
}

function suggestNumber(num, lookup) {
  var key = String(Math.round(num * 100) / 100);
  return lookup.numberMap[key] || [];
}

// ─── Per-property checks ──────────────────────────────────────────────────────

function checkFills(node, path, out, lookup) {
  if (!("fills" in node) || node.fills === figma.mixed || !Array.isArray(node.fills)) return;
  node.fills.forEach(function (fill, i) {
    if (fill.type !== "SOLID") return;
    if (isBound(node, "fills", i)) return;
    var hex = colorHex(fill.color);
    var display = hex;
    if (fill.opacity !== undefined && fill.opacity < 1) display += " " + Math.round(fill.opacity * 100) + "%";
    out.push(issue(node, path, "color", "Fill", display, suggestColor(hex, lookup)));
  });
}

function checkStrokes(node, path, out, lookup) {
  if (!("strokes" in node) || !Array.isArray(node.strokes) || node.strokes.length === 0) return;
  node.strokes.forEach(function (stroke, i) {
    if (stroke.type !== "SOLID") return;
    if (isBound(node, "strokes", i)) return;
    var hex = colorHex(stroke.color);
    out.push(issue(node, path, "color", "Stroke Color", hex, suggestColor(hex, lookup)));
  });
}

function checkEffects(node, path, out, lookup) {
  if (!("effects" in node) || node.effects === figma.mixed || !Array.isArray(node.effects)) return;
  node.effects.forEach(function (effect, i) {
    if (effect.type !== "DROP_SHADOW" && effect.type !== "INNER_SHADOW") return;
    if (!effect.visible) return;
    var bindings = node.boundVariables && node.boundVariables.effects;
    var bound = bindings && bindings[i];
    if (bound) return;
    var hex = colorHex(effect.color);
    var label = effect.type === "DROP_SHADOW" ? "Drop Shadow Color" : "Inner Shadow Color";
    out.push(issue(node, path, "color", label, hex, suggestColor(hex, lookup)));
  });
}

function checkOpacity(node, path, out, lookup) {
  if (!("opacity" in node) || node.opacity === 1) return;
  if (isBound(node, "opacity")) return;
  out.push(issue(node, path, "opacity", "Opacity", Math.round(node.opacity * 100) + "%",
    suggestNumber(node.opacity, lookup)));
}

function checkCornerRadius(node, path, out, lookup) {
  if (!("cornerRadius" in node)) return;
  if (node.cornerRadius !== figma.mixed) {
    if (node.cornerRadius > 0 && !isBound(node, "cornerRadius")) {
      out.push(issue(node, path, "radius", "Corner Radius", node.cornerRadius + "px",
        suggestNumber(node.cornerRadius, lookup)));
    }
  } else {
    var corners = [
      { prop: "topLeftRadius",     label: "Top Left Radius" },
      { prop: "topRightRadius",    label: "Top Right Radius" },
      { prop: "bottomLeftRadius",  label: "Bottom Left Radius" },
      { prop: "bottomRightRadius", label: "Bottom Right Radius" },
    ];
    corners.forEach(function (c) {
      if (c.prop in node && node[c.prop] > 0 && !isBound(node, c.prop)) {
        out.push(issue(node, path, "radius", c.label, node[c.prop] + "px",
          suggestNumber(node[c.prop], lookup)));
      }
    });
  }
}

function checkStrokeWeight(node, path, out, lookup) {
  if (!("strokeWeight" in node) || !node.strokes || node.strokes.length === 0) return;
  if (node.strokeWeight === figma.mixed || isBound(node, "strokeWeight")) return;
  out.push(issue(node, path, "stroke", "Stroke Weight", node.strokeWeight + "px",
    suggestNumber(node.strokeWeight, lookup)));
}

function checkSpacing(node, path, out, lookup) {
  if (!node.layoutMode || node.layoutMode === "NONE") return;
  var props = [
    { prop: "paddingLeft",        label: "Padding Left" },
    { prop: "paddingRight",       label: "Padding Right" },
    { prop: "paddingTop",         label: "Padding Top" },
    { prop: "paddingBottom",      label: "Padding Bottom" },
    { prop: "itemSpacing",        label: "Gap" },
    { prop: "counterAxisSpacing", label: "Counter Gap" },
  ];
  props.forEach(function (p) {
    if (!(p.prop in node) || node[p.prop] === 0) return;
    if (isBound(node, p.prop)) return;
    out.push(issue(node, path, "spacing", p.label, node[p.prop] + "px",
      suggestNumber(node[p.prop], lookup)));
  });
}

function checkText(node, path, out, lookup) {
  if (node.type !== "TEXT") return;

  var scalars = [
    { prop: "fontSize",         label: "Font Size",         fmt: function (v) { return v + "px"; } },
    { prop: "paragraphSpacing", label: "Paragraph Spacing", fmt: function (v) { return v + "px"; } },
    { prop: "paragraphIndent",  label: "Paragraph Indent",  fmt: function (v) { return v + "px"; } },
  ];
  scalars.forEach(function (s) {
    var val = node[s.prop];
    if (val === figma.mixed || !val) return;
    if (isBound(node, s.prop)) return;
    out.push(issue(node, path, "typography", s.label, s.fmt(val),
      suggestNumber(val, lookup)));
  });

  if (node.fontName !== figma.mixed) {
    if (!isBound(node, "fontFamily")) {
      out.push(issue(node, path, "typography", "Font Family", node.fontName.family));
    }
    if (!isBound(node, "fontStyle")) {
      out.push(issue(node, path, "typography", "Font Style", node.fontName.style));
    }
  }

  if (node.lineHeight !== figma.mixed && node.lineHeight.unit !== "AUTO" && !isBound(node, "lineHeight")) {
    var lh = node.lineHeight.unit === "PERCENT"
      ? Math.round(node.lineHeight.value) + "%"
      : node.lineHeight.value + "px";
    var lhSugg = node.lineHeight.unit !== "PERCENT" ? suggestNumber(node.lineHeight.value, lookup) : [];
    out.push(issue(node, path, "typography", "Line Height", lh, lhSugg));
  }

  if (node.letterSpacing !== figma.mixed && node.letterSpacing.value !== 0 && !isBound(node, "letterSpacing")) {
    var ls = node.letterSpacing.unit === "PERCENT"
      ? node.letterSpacing.value + "%"
      : node.letterSpacing.value + "px";
    var lsSugg = node.letterSpacing.unit !== "PERCENT" ? suggestNumber(node.letterSpacing.value, lookup) : [];
    out.push(issue(node, path, "typography", "Letter Spacing", ls, lsSugg));
  }
}

// ─── Main scan ────────────────────────────────────────────────────────────────

function checkNode(node, out, lookup) {
  var path = getPath(node);
  checkFills(node, path, out, lookup);
  checkStrokes(node, path, out, lookup);
  checkEffects(node, path, out, lookup);
  checkOpacity(node, path, out, lookup);
  checkCornerRadius(node, path, out, lookup);
  checkStrokeWeight(node, path, out, lookup);
  checkSpacing(node, path, out, lookup);
  checkText(node, path, out, lookup);
}

async function scan() {
  var lookup = await buildVariableLookup();
  var issues = [];
  var nodes = figma.currentPage.findAll();
  for (var i = 0; i < nodes.length; i++) {
    checkNode(nodes[i], issues, lookup);
  }
  return issues;
}
