import { DOMParser, onErrorStopParsing, type Element as XmlElement } from '@xmldom/xmldom';
import type { Bounds, Control, StepDevice, View } from '../../execution/step-model.js';
import { deviceSkills } from '../../skills/registry.js';
import { isWriteTarget } from '../../execution/intent.js';
export type HarmonyNode = { attributes: Record<string, string>; children?: HarmonyNode[] };
function isHarmonyLayout(layout: unknown): layout is HarmonyNode {
  return !!layout && typeof layout === 'object' && 'attributes' in layout && !!layout.attributes;
}

// Capabilities are observed per frame. A fallback snapshot may have controls but no hierarchy.
export function deviceCapabilities(device: StepDevice, view: View) {
  const skills = deviceSkills(device);
  return {
    structuredResults: (typeof view.layout === 'string' && view.layout.trimStart().startsWith('<')) ||
      (isHarmonyLayout(view.layout) && focusedHarmonyWindow(view.layout)?.attributes.bundleName === view.app),
    screenshot: typeof device.screenshot === 'function',
    installedApps: !!skills.listInstalledApps,
    lockProbe: typeof device.isLocked === 'function',
    home: !!skills.goHome,
    dismissKeyboard: !!skills.dismissKeyboard,
  };
}
export function bounds(s: string | null | undefined): Bounds | undefined {
  const m = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(s || '');
  if (!m) return;
  const [x, y, r, b] = m.slice(1).map(Number);
  return { x, y, width: r - x, height: b - y };
}
const labels = (...xs: (string | null | undefined)[]) => [
  ...new Set(xs.filter((s): s is string => !!s)),
];
function booleanAttribute(value: string | undefined) {
  return value === 'true' ? true : value === 'false' ? false : undefined;
}
function sliderValue(role: string, ...readings: (string | undefined)[]) {
  if (!/(?:SeekBar|Slider)$/i.test(role)) return;
  // Native progress may be on a custom scale. Only treat explicit
  // percentages as percentages. Do not infer a value from the thumb.
  for (const raw of readings) {
    const percent = raw?.trim().match(/^(\d{1,3}(?:\.\d+)?)\s*[%％]$/u);
    if (percent && Number(percent[1]) <= 100) return Number(percent[1]) + '%';
  }
}
function iosClickable(role: string, hittable: string) {
  if (role === 'XCUIElementTypeButton') return booleanAttribute(hittable);
  // Hittable images and labels can be decorative. Only a non-hittable text backdrop is passive.
  if (role === 'XCUIElementTypeStaticText' && hittable === 'false') return false;
}
function onScreen(b: Bounds | undefined, w: number, h: number): b is Bounds {
  return (
    !!b &&
    [b.x, b.y, b.width, b.height].every(Number.isFinite) &&
    b.width > 0 &&
    b.height > 0 &&
    b.x < w &&
    b.y < h &&
    b.x + b.width > 0 &&
    b.y + b.height > 0
  );
}
export function focusedHarmonyWindow(root: HarmonyNode) {
  const windows: HarmonyNode[] = [];
  function findWin(n: HarmonyNode) {
    if (n.attributes.bundleName) {
      if (n.attributes.focused === 'true') windows.push(n);
      return;
    }
    n.children?.forEach(findWin);
  }
  findWin(root);
  return windows.length === 1 ? windows[0] : undefined;
}

function harmonySecret(a: HarmonyNode['attributes']) {
  return a.password === 'true' || /password/i.test(a.type) ||
    /^(password|newpassword|numberpassword)$/i.test(a.inputType || '');
}

// ArkUI can put a visible TextInput inside a zero-sized Stack and
// BuilderProxyNode. These wrappers have no pixels of their own, but do
// not clip their children. Never expose a hidden node as a control.
function harmonyChildren(parent: HarmonyNode, host: string, throughProxy = false): HarmonyNode[] {
  return (parent.children ?? []).flatMap(child => {
    const a = child.attributes;
    if (!throughProxy && a.visible !== 'false') return [child];
    if (a.bundleName || (host && a.hostWindowId && a.hostWindowId !== host) ||
        (a.opacity && Number(a.opacity) <= 0)) return [];
    if (a.visible === 'true') return [child];
    if (a.visible !== 'false' || (a.type !== 'Stack' && a.type !== 'BuilderProxyNode') ||
        a.clip !== 'false' || a.enabled === 'false' || harmonySecret(a)) return [];
    const box = bounds(a.bounds);
    return box?.width === 0 && box.height === 0 ? harmonyChildren(child, host, true) : [];
  });
}

// SceneBoard exposes the rotating clock hands as separate images. Keep their
// actual hit boxes for every action, including taps inside the clock icon.
const clockFaces = new WeakMap<Control, Bounds>();

export function captureComparisonView(view: View): View {
  if (view.app !== 'com.ohos.sceneboard' || view.visualFallback) return view;
  return { ...view, controls: view.controls.map(control => {
    const face = clockFaces.get(control);
    return face ? { ...control, bounds: face, clockDecoration: true } : control;
  }) };
}

function clockLayer(node: HarmonyNode, control: Control, face: Bounds) {
  if (control.role !== 'Image' || control.id || control.labels.length || control.clickable !== false ||
      control.focused || control.secret || control.checked !== undefined || node.children?.length) return false;
  const b = control.bounds;
  // A rotated hand spans one axis of the face and stays centered on both.
  return b.width <= face.width && b.height <= face.height &&
    (b.width === face.width || b.height === face.height) &&
    Math.abs(2 * (b.x - face.x) + b.width - face.width) <= 1 &&
    Math.abs(2 * (b.y - face.y) + b.height - face.height) <= 1;
}

export function harmonyView(root: HarmonyNode, rotation: number): View {
  const screen = bounds(root.attributes.bounds);
  if (!screen || screen.x !== 0 || screen.y !== 0 || screen.width <= 0 || screen.height <= 0)
    throw new Error('DISPLAY_GEOMETRY_UNAVAILABLE');
  const { width, height } = screen;
  const win = focusedHarmonyWindow(root);
  if (!win) throw new Error('FOREGROUND_WINDOW_AMBIGUOUS');
  const { hostWindowId, abilityName, pagePath, bundleName } = win.attributes;
  const controls: Control[] = [];
  let focusedEditorIdentity: string | undefined;
  function collect(n: HarmonyNode, searchFocused = false, clockFace?: Bounds) {
    const a = n.attributes,
      b = bounds(a.bounds);
    if (a.visible === 'false') return;
    const secret = harmonySecret(a);
    if (onScreen(b, width, height) && a.type) {
      const editable = !secret && ['TextInput', 'TextArea', 'SearchField', 'RichEditor'].includes(a.type);
      // ArkUI may regenerate viewid-N when the user clears a search field.
      // Only trust the window-scoped native handle for these generated IDs.
      if (editable && (abilityName || pagePath) && a.focused === 'true' && /^viewid-\d+$/.test(a.id) &&
          hostWindowId && a.hostWindowId === hostWindowId && /^[1-9]\d*$/.test(a.accessibilityId) &&
          a.hashcode === hostWindowId + ':' + a.accessibilityId)
        focusedEditorIdentity = a.hashcode;
      const control: Control = {
        id: a.id || '',
        labels: secret ? [] : labels(a.text, a.description, a.hint),
        role: a.type,
        bounds: b,
        enabled: a.enabled !== 'false',
        clickable: booleanAttribute(a.clickable),
        focused: a.focused === 'true' || (searchFocused && a.type === 'SearchField'),
        editable,
        secret,
        checked: a.checkable === 'true' || /^(?:Toggle|Checkbox|Radio|Switch)$/i.test(a.type)
          ? booleanAttribute(a.checked) : undefined,
        value: editable ? a.text : secret ? undefined : sliderValue(a.type, a.value, a.text, a.description),
      };
      controls.push(control);
      if (clockFace && clockLayer(n, control, clockFace)) clockFaces.set(control, clockFace);
    }
    if (secret) return;
    const face = bundleName === 'com.ohos.sceneboard' && a.type === 'Column' &&
      a.id?.startsWith('AppIcon_Image_com.huawei.hmos.clock') && onScreen(b, width, height) && b.width === b.height
      ? b : a.type === 'Stack' ? clockFace : undefined;
    harmonyChildren(n, hostWindowId).forEach((c) =>
      collect(c, searchFocused || (a.type === 'Search' && a.focused === 'true'), face),
    );
  }
  collect(win);
  const owner = [hostWindowId, abilityName, pagePath];
  return {
    app: win.attributes.bundleName,
    window: [...owner, win.attributes.bounds].join('/'),
    // The keyboard can resize the same app window between text injection and readback.
    windowIdentity: hostWindowId && (abilityName || pagePath) ? JSON.stringify(owner) : undefined,
    focusedEditorIdentity: controls.filter(c => c.editable || c.secret).length === 1 ? focusedEditorIdentity : undefined,
    width,
    height,
    rotation,
    controls,
    layout: root,
  };
}
export function parseXmlLayout(source: string) {
  try {
    return new DOMParser({ onError: onErrorStopParsing }).parseFromString(source, 'application/xml');
  } catch {
    throw Error('LAYOUT_UNAVAILABLE');
  }
}

// Android InputType packs the class and variation into the low 12 bits.
// Never expose a password as an editor, even when the app omits password=true.
const androidPasswordTypes = [0x81, 0x91, 0xe1, 0x12]; // Text, visible, web and numeric password.
function xmlSecret(el: XmlElement) {
  if (el.getAttribute('password') === 'true' || el.getAttribute('type') === 'XCUIElementTypeSecureTextField')
    return true;
  return androidPasswordTypes.includes(Number(el.getAttribute('input-type')) & 0xfff);
}

function androidEditable(el: XmlElement, role: string) {
  const explicit = el.getAttribute('editable');
  if (!role || explicit === 'false' || el.getAttribute('text-entry-key') === 'true') return false;
  if (role === 'android.widget.EditText' || explicit === 'true') return true;
  const actions = el.getAttribute('actions');
  if (actions) return actions.split(',').some(action => action.trim() === 'ACTION_SET_TEXT');
  // Older UiAutomator2 sources can omit actions. Require both a real input
  // class (text, number, phone, date/time) and native focus support.
  const type = Number(el.getAttribute('input-type'));
  if (!Number.isSafeInteger(type) || type <= 0) return false;
  const kind = type & 0xf;
  return kind >= 1 && kind <= 4 &&
    (el.getAttribute('focused') === 'true' || el.getAttribute('focusable') === 'true');
}

// Recheck the same evidence when Appium locates the live node. A same-class
// view at the same coordinates can replace the editor after the XML snapshot.
// XPath 1.0 number() yields NaN on a missing or malformed input-type. Negate
// equality tests so that native editors without this optional field still work.
const androidPasswordXPath = androidPasswordTypes
  .map(type => `(number(@input-type) mod 4096 + 4096) mod 4096 = ${type}`).join(' or ');
const customEditorXPath = [
  "@editable='true'",
  "contains(concat(',', translate(normalize-space(@actions), ' ', ''), ','), ',ACTION_SET_TEXT,')",
  "(not(string(@actions)) and (@focused='true' or @focusable='true') and number(@input-type) > 0 " +
    "and floor(number(@input-type)) = number(@input-type) and number(@input-type) mod 16 >= 1 " +
    "and number(@input-type) mod 16 <= 4)",
].join(' or ');

// A hierarchy is needed to distinguish an ordered list of cards from loose
// screen labels. Keep platform attribute names and visibility rules here.
export type LayoutNode = {
  id: string;
  kind: 'list' | 'text' | 'other';
  box?: Bounds;
  description: string;
  text: string;
  children: LayoutNode[];
};

export function layoutTree(view: View): LayoutNode | undefined {
  function node(id: string, role: string, box: Bounds | undefined, text: string, description: string,
    children: LayoutNode[]): LayoutNode {
    const kind = /(?:RecyclerView|ListView|GridView|CollectionView|Table)$|^(?:List|Grid|WaterFlow)$/.test(role)
      ? 'list' : /(?:TextView|StaticText)$|^Text$/.test(role) ? 'text' : 'other';
    return { id: id.split('/').at(-1)!, kind, box: onScreen(box, view.width, view.height) ? box : undefined,
      text: text.trim(), description, children };
  }

  function harmony(entry: HarmonyNode, host: string): LayoutNode[] {
    const a = entry.attributes;
    if (a.visible === 'false' || (a.bundleName && a.bundleName !== view.app) || harmonySecret(a)) return [];
    return [node(a.id || '', a.type || '', bounds(a.bounds), a.text || '', a.description || '',
      harmonyChildren(entry, host).flatMap(child => harmony(child, host)))];
  }

  function xml(el: XmlElement): LayoutNode[] {
    const a = (key: string) => el.getAttribute(key) || '';
    if (a('displayed') === 'false' || a('visible') === 'false' || xmlSecret(el) ||
        (el.hasAttribute('package') && a('package') !== view.app)) return [];
    const box = el.hasAttribute('bounds') ? bounds(a('bounds')) :
      { x: Number(a('x')), y: Number(a('y')), width: Number(a('width')), height: Number(a('height')) };
    const children = Array.from(el.childNodes).flatMap(child => child.nodeType === 1 ? xml(child as XmlElement) : []);
    return [node(a('resource-id') || a('name'), a('class') || a('type'), box, a('text') || a('label'),
      a('content-desc'), children)];
  }

  if (isHarmonyLayout(view.layout)) {
    const window = focusedHarmonyWindow(view.layout);
    if (window) return harmony(window, window.attributes.hostWindowId)[0];
  } else if (typeof view.layout === 'string' && view.layout.trim()) {
    const root = parseXmlLayout(view.layout).documentElement;
    if (root) return xml(root)[0];
  }
}

export function xmlControls(
  platform: 'android' | 'ios',
  source: string,
  app: string,
  width: number,
  height: number,
): Control[] {
  const doc = parseXmlLayout(source);
  const result: Control[] = [];
  const androidNodes = new Map<XmlElement, Control>();
  const secureNodes = new Set<XmlElement>();
  for (const n of Array.from(doc.getElementsByTagName('*'))) {
    // An accessibility implementation may expose the value as a child label.
    const secret = xmlSecret(n) || (!!n.parentElement && secureNodes.has(n.parentElement));
    if (secret) secureNodes.add(n);
    const a = (k: string) => n.getAttribute(k) ?? '';
    const ios = platform === 'ios';
    if (ios ? a('visible') !== 'true' : a('package') !== app || a('displayed') === 'false') continue;
    const b = ios
      ? { x: Number(a('x')), y: Number(a('y')), width: Number(a('width')), height: Number(a('height')) }
      : bounds(a('bounds'));
    if (!onScreen(b, width, height)) continue;
    const role = a(ios ? 'type' : 'class');
    const editable = !secret && (ios
      ? ['XCUIElementTypeTextField', 'XCUIElementTypeTextView', 'XCUIElementTypeSearchField'].includes(role)
      : androidEditable(n, role));
    const value = ios ? a('value') : a('text');
    const showingHint = editable && (ios
      ? !!a('placeholderValue') && (!value || value === a('placeholderValue'))
      : a('showing-hint') === 'true');
    const control: Control = {
      showingHint: showingHint || undefined,
      checked: ios
        ? /^XCUIElementType(?:Switch|CheckBox|RadioButton)$/i.test(role)
          ? value === '1' ? true : value === '0' ? false : booleanAttribute(value)
          : undefined
        : a('checkable') === 'true'
          ? booleanAttribute(a('checked'))
          : undefined,
      id: secret && ios ? '' : a(ios ? 'name' : 'resource-id'),
      labels: secret ? [] : ios
        ? labels(a('label'), editable ? a('placeholderValue') : '')
        : labels(a('text'), a('content-desc'), a('hint')),
      role,
      bounds: b,
      enabled: a('enabled') !== 'false',
      clickable: ios ? iosClickable(role, a('hittable')) : booleanAttribute(a('clickable')),
      focused: a('focused') === 'true',
      editable,
      secret,
      value: editable ? (showingHint ? '' : value)
        : secret ? undefined : sliderValue(role, a('value'), value, a('stateDescription'), a('content-desc')),
    };
    // A navigation bar also hosts Save, Send and Publish. Require explicit
    // back/cancel semantics and prefer the visible label over a reused ID.
    if (ios && role === 'XCUIElementTypeButton' && !secret && control.enabled && control.clickable !== false &&
        /^(?:BackButton|Back|返回|Cancel|取消)$/i.test((a('label') || a('name')).trim()) && !isWriteTarget(control))
      control.navigation = true;
    result.push(control);
    if (!ios) androidNodes.set(n, control);
  }
  if (platform === 'android') attachAndroidCards(androidNodes);
  return result;
}

function isCardRoot(el: XmlElement) {
  const role = el.getAttribute('class') || '';
  const id = el.getAttribute('resource-id') || '';
  return /CardView$/.test(role) ||
    /(?:RecyclerView|ListView|GridView|ViewPager2?)$/.test(el.parentElement?.getAttribute('class') || '') ||
    (/(?:Layout|ViewGroup)$/.test(role) && /(?:^|\/)(?:row|card|list_item|item_container)$/.test(id));
}

function xmlNodeTest(el: XmlElement) {
  const role = el.getAttribute('class'), id = el.getAttribute('resource-id');
  if (!role) return '*';
  return `*[@class=${xpathLiteral(role)}${id ? ' and @resource-id=' + xpathLiteral(id) : ''}]`;
}

// An anchor lives on a specific branch of the row. A title from a nested carousel belongs to its own card.
function markerPath(row: XmlElement, marker: XmlElement, label: string) {
  const path: string[] = [];
  for (let el = marker; el !== row; el = el.parentElement!) path.unshift(xmlNodeTest(el));
  const attr = ['text', 'content-desc', 'hint'].find(key => marker.getAttribute(key) === label)!;
  return `${path.join('/') || 'self::*'}[@${attr}=${xpathLiteral(label)} and not(@displayed='false')]`;
}

function attachAndroidCards(nodes: Map<XmlElement, Control>) {
  const groups = new Map<string, XmlElement[]>();
  for (const [el, c] of nodes) {
    if (!c.id || c.editable || c.secret) continue;
    const key = JSON.stringify([c.id, c.role]);
    const group = groups.get(key);
    if (group) group.push(el);
    else groups.set(key, [el]);
  }
  const labelCache = new Map<XmlElement, Map<string, XmlElement>>();
  function cardLabels(row: XmlElement) {
    const cached = labelCache.get(row);
    if (cached) return cached;
    const titles = new Map<string, XmlElement>();
    const text = new Map<string, XmlElement>();
    function visit(el: XmlElement) {
      if ((el !== row && isCardRoot(el)) || el.getAttribute('displayed') === 'false') return;
      const c = nodes.get(el);
      if (c?.editable || c?.secret) return;
      if (c) {
        const named = /title|caption|author|name/i.test(c.id);
        const labels = named || el === row ? c.labels :
          c.role.endsWith('TextView') ? [el.getAttribute('text')] : [];
        const markers = named ? titles : text;
        for (const label of labels)
          if (label && /\p{L}/u.test(label) && !markers.has(label)) markers.set(label, el);
      }
      for (let child = el.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === 1) visit(child as XmlElement);
      }
    }
    visit(row);
    for (const [label, el] of text) if (!titles.has(label)) titles.set(label, el);
    labelCache.set(row, titles);
    return titles;
  }
  for (const peers of groups.values()) {
    const counts = new Map<XmlElement, number>();
    if (peers.length > 1) {
      for (const el of peers) {
        for (let p: XmlElement | null = el; p; p = p.parentElement) counts.set(p, (counts.get(p) ?? 0) + 1);
      }
    }
    const rows = peers.map((el) => {
      let fallback: { row: XmlElement; depth: number } | undefined;
      let depth = 0;
      for (let p: XmlElement | null = el; p?.parentElement; p = p.parentElement, depth++) {
        const parent = p.parentElement;
        if (isCardRoot(p)) return { row: p, depth };
        // Some apps expose ordinary layout wrappers for each repeated list item.
        if (p !== el && counts.get(p) === 1 && (counts.get(parent) ?? 0) > 1) fallback = { row: p, depth };
      }
      return fallback;
    });
    const owners = new Set(rows.flatMap((r) => r ? [r.row] : []));
    const frequency = new Map<string, number>();
    if (owners.size > 1) {
      for (const row of owners) {
        for (const label of cardLabels(row).keys()) frequency.set(label, (frequency.get(label) ?? 0) + 1);
      }
    }
    rows.forEach((item, i) => {
      if (!item) return;
      const { row, depth } = item;
      const owner = nodes.get(row);
      if (!owner || owner.secret || owner.editable) return;
      for (const [label, marker] of cardLabels(row)) {
        if ((frequency.get(label) ?? 1) > 1) continue;
        const axis = depth ? `ancestor::*[${depth}]/self::` : 'self::';
        const parent = row.parentElement ? `[parent::${xmlNodeTest(row.parentElement)}]` : '';
        const ancestor = axis + xmlNodeTest(row) + parent + `[${markerPath(row, marker, label)}]`;
        nodes.get(peers[i])!.card = { label, ancestor, bounds: owner.bounds };
        break;
      }
    });
  }
}
export function xpathLiteral(s: string) {
  if (!s.includes("'")) return "'" + s + "'";
  if (!s.includes('"')) return '"' + s + '"';
  return (
    'concat(' +
    s
      .split("'")
      .map((part) => "'" + part + "'")
      .join(', "\'", ') +
    ')'
  );
}
export function nodeXPath(platform: 'android' | 'ios', app: string, n: Control, label?: string, exactBounds = true) {
  const b = n.bounds,
    ios = platform === 'ios';
  const attrs: Record<string, string> = ios
    ? {
        type: n.role,
        x: String(b.x),
        y: String(b.y),
        width: String(b.width),
        height: String(b.height),
        visible: 'true',
      }
    : { package: app, class: n.role };
  if (!ios && exactBounds) attrs.bounds = `[${b.x},${b.y}][${b.x + b.width},${b.y + b.height}]`;
  if (n.id) attrs[ios ? 'name' : 'resource-id'] = n.id;
  if (ios && !n.editable && n.labels[0]) attrs.label = n.labels[0];
  const conditions = Object.entries(attrs).map(([k, v]) => '@' + k + '=' + xpathLiteral(v));
  if (ios && n.editable)
    conditions.push("not(ancestor-or-self::*[@type='XCUIElementTypeSecureTextField' or @password='true'])");
  if (ios && n.editable && n.labels[0]) {
    // WDA can expose only a placeholder, with neither a name nor a label.
    const literal = xpathLiteral(label || n.labels[0]);
    conditions.push(`(@label=${literal} or @placeholderValue=${literal})`);
  }
  if (n.editable || (!ios && !exactBounds)) conditions.push("not(@enabled='false')");
  if (!ios && (n.editable || !exactBounds)) conditions.push("not(@displayed='false')");
  if (!ios && n.editable) {
    conditions.push(`not(ancestor-or-self::*[@password='true' or ${androidPasswordXPath}])`,
      "not(@editable='false')", "not(@text-entry-key='true')");
    if (n.role !== 'android.widget.EditText') conditions.push(`(${customEditorXPath})`);
  }
  if (!ios && label) {
    const literal = xpathLiteral(label);
    conditions.push(`(@text=${literal} or @content-desc=${literal} or @hint=${literal})`);
  }
  return '//*[' + conditions.join(' and ') + ']';
}
