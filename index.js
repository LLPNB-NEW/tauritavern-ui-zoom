/**
 * UI Zoom — browser-like whole-interface zoom for TauriTavern / SillyTavern.
 *
 * Why this exists
 * ---------------
 * Tauri/wry disables WebView2's built-in zoom control (`IsZoomControlEnabled`),
 * so the window cannot be zoomed like a browser tab (Ctrl + wheel / Ctrl + +/- / 0).
 * This extension re-implements it inside the page:
 *
 *  1. The CSS `zoom` property is applied to <html>. Chromium scales layout, text,
 *     popups and `position: fixed` bars exactly like browser zoom does.
 *  2. CSS `zoom` does *not* scale the viewport itself, so every viewport-relative
 *     length (vh / dvh / svh / lvh / vw / dvw / svw / lvw / vmin / vmax) that the
 *     app CSS declares is rewritten into `calc(<len> / var(--tt-ui-zoom))` and
 *     injected as a last-wins stylesheet. Viewport-sized containers therefore keep
 *     filling the window instead of overflowing — matching real browser zoom, where
 *     px/rem/em scale up while viewport units stay a fraction of the screen.
 *     Inline styles get the same treatment, whether written with `style.setProperty()`
 *     or by direct property assignment (`el.style.width = '100vw'`). A DOM watcher
 *     catches the remaining write paths (Blink resolves direct property writes through
 *     a named-property interceptor, and `cssText` / `setAttribute` / jQuery `.css()`
 *     bypass the prototype entirely), so third-party extensions that size their own
 *     overlays in viewport units stay inside the window.
 *  3. `--doc-height` (written by the app from `window.innerHeight`) is overridden
 *     the same way, because it is consumed as a CSS length.
 *  4. CSS `zoom` makes Chromium report mouse/geometry coordinates in *visual* pixels
 *     while CSS lengths and `offsetWidth`/`getComputedStyle` stay in unzoomed CSS
 *     pixels. That inconsistency breaks every JS-positioned popup and the Moving UI
 *     drag. The "coordinate fix" (on by default) normalises the JS coordinate space
 *     back to CSS pixels, i.e. the app's JS sees the same numbers it would see at
 *     100% zoom for the same layout.
 *
 * Known deviation from real browser zoom: CSS media queries (`@media (max-width…)`)
 * are still evaluated against the unzoomed viewport, so breakpoint-driven layout
 * does not shift with zoom. Everything else is emulated.
 *
 * Shortcuts (browser-like): Ctrl + wheel, Ctrl + '+' / '-', Ctrl + '0'.
 * Fallback family that still reaches the page when the WebView swallows browser
 * accelerator keys: Ctrl + Alt + '+' / '-' / '0'.
 *
 * The zoom factor is persisted both in `localStorage` and in
 * `extension_settings.tauritavernUiZoom` (settings.json).
 */

const ZOOM_VAR = '--tt-ui-zoom';
const COMPENSATION_STYLE_ID = 'tt_ui_zoom_compensation';
const PANEL_CONTAINER_ID = 'tt_ui_zoom_container';
const INDICATOR_ID = 'tt_ui_zoom_indicator';
const STORAGE_KEY = 'tauritavern.uiZoom';
const SETTINGS_KEY = 'tauritavernUiZoom';
const COORDINATE_FIX_STORAGE_KEY = 'tauritavern.uiZoomCoordinateFix';
const COORDINATE_FIX_SETTINGS_KEY = 'tauritavernUiZoomCoordinateFix';
const PANEL_GUARD_CLASS = 'tt-ui-zoom-panel-guard';
const PANEL_GUARD_STORAGE_KEY = 'tauritavern.uiZoomPanelGuard';
const PANEL_GUARD_SETTINGS_KEY = 'tauritavernUiZoomPanelGuard';

/** Chat width (in vw) at or above which the side panels have no usable gap left. */
const PANEL_GUARD_CHAT_WIDTH_VW = 80;

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 5;

/** Chrome's zoom ladder, so stepping feels like a browser. */
const ZOOM_LADDER = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];

const WHEEL_STEP_INTERVAL_MS = 60;
const WHEEL_MIN_DELTA = 1;
const INDICATOR_DURATION_MS = 1000;
const COMPENSATION_REBUILD_DELAY_MS = 400;
const PANEL_MOUNT_TIMEOUT_MS = 60000;

/**
 * A viewport unit that has not been compensated yet. The negative lookahead keeps the
 * rewrite idempotent — `calc(100vw / var(--tt-ui-zoom))` must never be divided twice,
 * which matters now that the rewrite also walks live inline styles.
 */
const VIEWPORT_UNIT_SOURCE = '(-?(?:\\d+\\.?\\d*|\\.\\d+))(dvh|svh|lvh|dvw|svw|lvw|vmin|vmax|vh|vw)(?![\\w-])(?!\\s*/\\s*var\\(--tt-ui-zoom\\))';
const viewportUnitGlobal = new RegExp(VIEWPORT_UNIT_SOURCE, 'g');
const viewportUnitTest = new RegExp(VIEWPORT_UNIT_SOURCE);

/** Cheap pre-filter for live `style` attributes; false positives are harmless. */
const LOOSE_VIEWPORT_UNIT_TEST = /[\d.]+(?:dvh|svh|lvh|dvw|svw|lvw|vmin|vmax|vh|vw)/;

/**
 * Style properties whose values may carry viewport units. Every one of them exists
 * on CSSStyleDeclaration.prototype in both spellings (dashed and camelCase), and
 * frameworks write the camelCase accessor: `node.style.marginTop = '10vh'`.
 */
const LENGTH_PROPERTIES = [
    'width', 'height', 'min-width', 'max-width', 'min-height', 'max-height',
    'top', 'right', 'bottom', 'left', 'inset', 'margin', 'margin-top', 'margin-right',
    'margin-bottom', 'margin-left', 'padding', 'padding-top', 'padding-right',
    'padding-bottom', 'padding-left', 'gap', 'row-gap', 'column-gap', 'font-size',
    'line-height', 'border-radius', 'border-width', 'flex-basis', 'translate',
];

const BASE_CSS = [
    ':root {',
    `    ${ZOOM_VAR}: 1;`,
    '    /* The app writes --doc-height from window.innerHeight (unzoomed px).',
    '       Divide it so a 100%-height box still matches the window under zoom. */',
    '    --doc-height: calc(100vh / var(--tt-ui-zoom)) !important;',
    '}',
    'html {',
    `    zoom: var(${ZOOM_VAR});`,
    '}',
    '/* Zoom scales px-based popup content while the popup frame is capped to the',
    '   viewport, so a long panel can spill outside the window and push its buttons',
    '   out of reach. Keep every open popup inside the window, with a scrollable',
    '   content area. */',
    'dialog.popup[open] {',
    '    max-height: calc(100dvh / var(--tt-ui-zoom) - 2em) !important;',
    '    max-width: calc(100dvw / var(--tt-ui-zoom) - 2em) !important;',
    '}',
    'dialog.popup[open] > .popup-body {',
    '    min-height: 0 !important;',
    '    max-height: calc(100dvh / var(--tt-ui-zoom) - 3em) !important;',
    '}',
    'dialog.popup[open] > .popup-body > .popup-content {',
    '    min-height: 0 !important;',
    '    overflow-y: auto !important;',
    '}',
    'dialog.popup[open] > .popup-body > .popup-content > * {',
    '    min-height: 0;',
    '}',
    '/* Extensions that mount a full-screen editor as an iframe inside the page size it',
    '   with an inline `width: 100vw; height: 100vh` (SPreset Editor does). Viewport',
    '   units resolve against the unzoomed viewport, so such a frame ends up exactly one',
    '   zoom factor too large and only its top-left corner stays visible. The JS intercept',
    '   rewrites those writes; this rule clamps whatever still slips through. */',
    'iframe[style*="100vw"],',
    'iframe[style*="100vh"] {',
    '    max-width: calc(100vw / var(--tt-ui-zoom)) !important;',
    '    max-height: calc(100vh / var(--tt-ui-zoom)) !important;',
    '}',
    '/* The character-management and AI-configuration panels do not live in the chat',
    '   column; they live in the gap beside it:',
    '       width = (100vw - --sheldWidth) / 2   with a 100px minimum.',
    '   With a full-width chat (页面宽度 100) there is no gap left, so they collapse',
    '   into a 100px sliver and everything inside wraps character-by-character. Real',
    '   browser zoom would trip the app own narrow-viewport layout (media queries see',
    '   the zoomed viewport there), which renders these panels as full-width overlays.',
    '   CSS media queries cannot see CSS `zoom`, so emulate that here instead — only',
    '   while the chat leaves no usable gap. */',
    `body.${PANEL_GUARD_CLASS} #right-nav-panel.openDrawer,`,
    `body.${PANEL_GUARD_CLASS} #left-nav-panel.openDrawer {`,
    '    width: calc(100vw / var(--tt-ui-zoom)) !important;',
    '    max-width: calc(100vw / var(--tt-ui-zoom)) !important;',
    '    left: 0 !important;',
    '    right: auto !important;',
    '    top: var(--topBarBlockSize) !important;',
    '    height: calc(100dvh / var(--tt-ui-zoom) - var(--topBarBlockSize)) !important;',
    '    max-height: calc(100dvh / var(--tt-ui-zoom) - var(--topBarBlockSize)) !important;',
    '}',
].join('\n');

const state = {
    zoom: 1,
    coordinateFix: true,
    panelGuard: true,
    chatWidthVw: null,
    wheelStamp: 0,
    indicatorTimer: 0,
    rebuildTimer: 0,
    panelMounted: false,
    sheetCache: new WeakMap(),
    styleObserver: null,
    overlayFrames: new WeakMap(),
    overlayInspectTimer: 0,
};

/**
 * Reads the viewport size the way the browser hands it out *before* any patching.
 *
 * `visualViewport.height` / `innerHeight` are reported in visual pixels under a CSS
 * zoom (see the coordinate-space section below), and installCoordinateNormalization()
 * divides them by the zoom factor. Third-party UI that caches a viewport length adds
 * its own confusion: it stores the number it read as a CSS length, so with the fix
 * disabled the cached length is `zoom *` too large. Having the unpatched getters here
 * is what lets rewriteViewportCustomProperty() tell which of the two worlds a value
 * came from.
 */
const rawViewportSize = (() => {
    try {
        const widthGetter = Object.getOwnPropertyDescriptor(window, 'innerWidth')?.get;
        const heightGetter = Object.getOwnPropertyDescriptor(window, 'innerHeight')?.get;
        if (typeof widthGetter === 'function' && typeof heightGetter === 'function') {
            return () => ({
                width: widthGetter.call(window),
                height: heightGetter.call(window),
            });
        }
    } catch {
        // fall through to the derived reader
    }
    return () => {
        const factor = state.coordinateFix ? state.zoom : 1;
        return {
            width: window.innerWidth * factor,
            height: window.innerHeight * factor,
        };
    };
})();

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function clampZoom(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) {
        return 1;
    }
    return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(numeric * 1000) / 1000));
}

function getStContext() {
    try {
        return globalThis.SillyTavern?.getContext?.() ?? null;
    } catch {
        return null;
    }
}

function hasViewportUnit(text) {
    viewportUnitTest.lastIndex = 0;
    return viewportUnitTest.test(text);
}

function rewriteViewportUnits(text) {
    viewportUnitGlobal.lastIndex = 0;
    return text.replace(viewportUnitGlobal, (_match, amount, unit) => `calc(${amount}${unit} / var(${ZOOM_VAR}))`);
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

function readStoredZoom() {
    const context = getStContext();
    const fromSettings = Number(context?.extensionSettings?.[SETTINGS_KEY]);
    if (Number.isFinite(fromSettings) && fromSettings > 0) {
        return clampZoom(fromSettings);
    }

    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (raw !== null) {
            const numeric = Number(raw);
            if (Number.isFinite(numeric) && numeric > 0) {
                return clampZoom(numeric);
            }
        }
    } catch {
        // localStorage can be unavailable; fall through to the default.
    }

    return 1;
}

function persistZoom(value) {
    try {
        localStorage.setItem(STORAGE_KEY, String(value));
    } catch {
        // ignore
    }

    const context = getStContext();
    if (context?.extensionSettings) {
        try {
            context.extensionSettings[SETTINGS_KEY] = value;
            context.saveSettingsDebounced?.();
        } catch {
            // ignore
        }
    }
}

function readCoordinateFixPreference() {
    const context = getStContext();
    const fromSettings = context?.extensionSettings?.[COORDINATE_FIX_SETTINGS_KEY];
    if (typeof fromSettings === 'boolean') {
        return fromSettings;
    }

    try {
        const raw = localStorage.getItem(COORDINATE_FIX_STORAGE_KEY);
        if (raw === 'true' || raw === 'false') {
            return raw === 'true';
        }
    } catch {
        // ignore
    }

    return true;
}

function persistCoordinateFixPreference(enabled) {
    try {
        localStorage.setItem(COORDINATE_FIX_STORAGE_KEY, String(enabled));
    } catch {
        // ignore
    }

    const context = getStContext();
    if (context?.extensionSettings) {
        try {
            context.extensionSettings[COORDINATE_FIX_SETTINGS_KEY] = enabled;
            context.saveSettingsDebounced?.();
        } catch {
            // ignore
        }
    }
}

function readPanelGuardPreference() {
    const context = getStContext();
    const fromSettings = context?.extensionSettings?.[PANEL_GUARD_SETTINGS_KEY];
    if (typeof fromSettings === 'boolean') {
        return fromSettings;
    }

    try {
        const raw = localStorage.getItem(PANEL_GUARD_STORAGE_KEY);
        if (raw === 'true' || raw === 'false') {
            return raw === 'true';
        }
    } catch {
        // ignore
    }

    return true;
}

function persistPanelGuardPreference(enabled) {
    try {
        localStorage.setItem(PANEL_GUARD_STORAGE_KEY, String(enabled));
    } catch {
        // ignore
    }

    const context = getStContext();
    if (context?.extensionSettings) {
        try {
            context.extensionSettings[PANEL_GUARD_SETTINGS_KEY] = enabled;
            context.saveSettingsDebounced?.();
        } catch {
            // ignore
        }
    }
}

// ---------------------------------------------------------------------------
// Viewport-unit compensation
// ---------------------------------------------------------------------------

function compensatedDeclarations(style) {
    const declarations = [];
    for (let index = 0; index < style.length; index += 1) {
        const property = style.item(index);
        const value = style.getPropertyValue(property);
        if (!hasViewportUnit(value)) {
            continue;
        }
        const priority = style.getPropertyPriority(property);
        declarations.push(`${property}:${rewriteViewportUnits(value)}${priority ? ` !${priority}` : ''}`);
    }
    return declarations.join(';');
}

/**
 * Rebuild one rule with only its viewport-unit declarations kept.
 *
 * Copying whole rules into a later sheet is what breaks third-party cards: a rule that
 * carries one `vh` also re-applies its `background`/`border`, and being later in the
 * cascade it wins over the theme or preset that styled the card afterwards. Keeping just
 * the compensated declarations preserves the original order for the properties we touch
 * and leaves every other declaration exactly where it was.
 */
function compensateRule(rule) {
    let text = '';
    try {
        text = rule.cssText || '';
    } catch {
        return '';
    }
    if (!text || !hasViewportUnit(text)) {
        return '';
    }

    const selector = rule.selectorText || rule.keyText;
    if (rule.style && selector) {
        const declarations = compensatedDeclarations(rule.style);
        let inner = '';
        if (rule.cssRules && rule.cssRules.length) {
            inner = Array.from(rule.cssRules).map(compensateRule).filter(Boolean).join('\n');
        }
        if (!declarations) {
            return inner ? `${selector}{${inner}}` : '';
        }
        // CSS nesting keeps children inside their parent selector block.
        return inner
            ? `${selector}{${declarations}}\n${selector}{${inner}}`
            : `${selector}{${declarations}}`;
    }

    if (!rule.cssRules || !rule.cssRules.length) {
        return '';
    }

    const children = Array.from(rule.cssRules).map(compensateRule).filter(Boolean);
    if (!children.length) {
        return '';
    }
    const prelude = text.slice(0, text.indexOf('{')).trim();
    return prelude ? `${prelude}{\n${children.join('\n')}\n}` : children.join('\n');
}

function collectSheetCompensation(sheet) {
    const cached = state.sheetCache.get(sheet);
    if (cached !== undefined) {
        return cached;
    }

    const parts = [];
    try {
        for (const rule of Array.from(sheet.cssRules || [])) {
            const text = compensateRule(rule);
            if (text) {
                parts.push(text);
            }
        }
    } catch {
        // Cross-origin sheet: nothing we can read or rewrite.
    }

    const result = parts.join('\n');
    // Only cache positive results: a stylesheet that is still empty (or filled later
    // in place) must be re-scanned on the next rebuild.
    if (result) {
        state.sheetCache.set(sheet, result);
    }

    return result;
}

function buildCompensationCss() {
    const parts = [BASE_CSS];

    for (const sheet of Array.from(document.styleSheets)) {
        const owner = sheet.ownerNode;
        if (owner && owner.id === COMPENSATION_STYLE_ID) {
            continue;
        }
        const css = collectSheetCompensation(sheet);
        if (css) {
            parts.push(css);
        }
    }

    return parts.join('\n');
}

function ensureCompensationStyle() {
    let style = document.getElementById(COMPENSATION_STYLE_ID);
    if (!style) {
        style = document.createElement('style');
        style.id = COMPENSATION_STYLE_ID;
        style.dataset.tauritavernUiZoom = 'true';
        (document.head || document.documentElement).appendChild(style);
    }
    return style;
}

function rebuildCompensation() {
    if (state.rebuildTimer) {
        clearTimeout(state.rebuildTimer);
        state.rebuildTimer = 0;
    }

    const style = ensureCompensationStyle();
    const css = buildCompensationCss();
    if (style.textContent !== css) {
        style.textContent = css;
    }

    // Keep the override sheet last so it wins over equal-specificity app rules that
    // may have been injected after the extension was activated.
    const head = document.head;
    if (head && head.lastElementChild !== style) {
        head.appendChild(style);
    }
}

function scheduleCompensationRebuild() {
    if (state.rebuildTimer) {
        return;
    }
    state.rebuildTimer = setTimeout(() => {
        state.rebuildTimer = 0;
        try {
            rebuildCompensation();
        } catch (error) {
            console.warn('[ui-zoom] compensation rebuild failed', error);
        }
    }, COMPENSATION_REBUILD_DELAY_MS);
}

// ---------------------------------------------------------------------------
// Inline viewport-unit compensation
//
// The stylesheet rewrite above cannot touch inline styles. The app sets e.g.
// `--sheldWidth: 50vw` (and the autocomplete sets `--bottomOffset: calc(100vh -
// ...px)`) via `style.setProperty()`, and those values are then consumed as CSS
// lengths next to our already-compensated `100vw`/`100vh` rules. Leaving them in
// unzoomed viewport units makes the character panel / autocomplete layout drift
// out of place. Rewriting them to `calc(<len> / var(--tt-ui-zoom))` keeps them
// consistent and, because they reference the live `--tt-ui-zoom`, they stay
// correct when the zoom changes.
// ---------------------------------------------------------------------------

function rewriteInlineValue(value) {
    return hasViewportUnit(value) ? rewriteViewportUnits(value) : value;
}

/**
 * A third-party overlay that caches the viewport size in a custom property
 * (`panel.style.setProperty('--ufi-viewport-height', '1300px')`, as the 4A script does)
 * stores a length measured in *visual* pixels and then consumes it as a CSS length, so
 * the cached length is `zoom` times too large. Rewriting the cached px value to
 * `calc(<px> / var(--tt-ui-zoom))` keeps such an overlay inside the visible area after a
 * zoom step, whether or not the coordinate fix is enabled.
 */
function rewriteViewportCustomProperty(property, value) {
    if (typeof property !== 'string' || !property.startsWith('--') || typeof value !== 'string') {
        return value;
    }
    const match = /^\s*(\d+(?:\.\d+)?)px\s*$/.exec(value);
    if (!match) {
        return value;
    }
    const cached = Number(match[1]);
    const size = rawViewportSize();
    const near = (a, b) => Math.abs(a - b) <= 1.5;
    if (!near(cached, size.height) && !near(cached, size.width)) {
        return value;
    }
    return `calc(${value.trim()} / var(${ZOOM_VAR}))`;
}

/**
 * Remembers how wide the chat column is, so the side-panel guard only kicks in when
 * the chat leaves no usable gap for the character / AI-configuration panels.
 */
function noteChatWidth(value) {
    const match = /^\s*([\d.]+)vw\s*$/.exec(String(value ?? ''));
    if (!match) {
        return;
    }
    const width = Number(match[1]);
    if (!Number.isFinite(width)) {
        return;
    }
    state.chatWidthVw = width;
    refreshPanelGuard();
}

function refreshPanelGuard() {
    const enabled = state.panelGuard
        && Number.isFinite(state.chatWidthVw)
        && state.chatWidthVw >= PANEL_GUARD_CHAT_WIDTH_VW;
    document.body?.classList.toggle(PANEL_GUARD_CLASS, enabled);
}

function compensateExistingInlineViewportUnits() {
    const style = document.documentElement.style;
    for (let i = 0; i < style.length; i++) {
        const property = style[i];
        if (typeof property !== 'string' || !property.startsWith('--')) {
            continue;
        }
        const value = style.getPropertyValue(property);
        if (property === '--sheldWidth') {
            noteChatWidth(value);
        }
        const rewritten = rewriteInlineValue(value);
        if (rewritten !== value) {
            style.setProperty(property, rewritten);
        }
    }
}

function installViewportUnitIntercept() {
    if (typeof CSSStyleDeclaration === 'undefined') {
        return;
    }
    const original = CSSStyleDeclaration.prototype.setProperty;
    if (original.__ttUiZoomWrapped) {
        return;
    }

    function wrappedSetProperty(property, value, priority) {
        if (property === '--sheldWidth') {
            noteChatWidth(value);
        }
        if (typeof value === 'string') {
            value = rewriteViewportCustomProperty(property, value);
            value = rewriteInlineValue(value);
        }
        return original.call(this, property, value, priority);
    }
    wrappedSetProperty.__ttUiZoomWrapped = true;

    CSSStyleDeclaration.prototype.setProperty = wrappedSetProperty;
}

/**
 * The values above are also written straight onto the declaration —
 * `element.style.width = '100vw'`, or, as SPreset Editor's frame-sizer does it,
 * `Object.assign(frame.style, { width: '100vw', height: '100vh' })` — and such writes
 * never reach setProperty(). Intercepting the accessors on CSSStyleDeclaration.prototype
 * catches every one of them, whatever library performed the write.
 */
function installInlineLengthIntercept() {
    if (typeof CSSStyleDeclaration === 'undefined') {
        return;
    }

    const prototype = CSSStyleDeclaration.prototype;
    const names = new Set();
    for (const property of LENGTH_PROPERTIES) {
        names.add(property);
        names.add(property.replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase()));
    }

    for (const name of names) {
        let inherited;
        try {
            inherited = findPropertyDescriptor(prototype, name);
        } catch {
            inherited = undefined;
        }
        if (!inherited || typeof inherited.set !== 'function' || inherited.set.__ttUiZoomWrapped) {
            continue;
        }

        const originalSet = inherited.set;
        const wrappedSet = function wrappedLengthSetter(value) {
            if (typeof value === 'string') {
                value = rewriteInlineValue(value);
            }
            return originalSet.call(this, value);
        };
        wrappedSet.__ttUiZoomWrapped = true;

        try {
            Object.defineProperty(prototype, name, {
                configurable: true,
                enumerable: inherited.enumerable ?? false,
                get: inherited.get,
                set: wrappedSet,
            });
        } catch (error) {
            console.warn('[ui-zoom] could not intercept style.' + name, error);
        }
    }
}

// ---------------------------------------------------------------------------
// Live inline-style normalisation
//
// Blink resolves `style.width = '100vw'` through a named-property interceptor rather
// than through an accessor on CSSStyleDeclaration.prototype, so the patch above cannot
// see it there — and jQuery-based extensions write inline styles the same way. Watching
// the document for `style` attribute mutations catches every remaining path (property
// writes, Object.assign, cssText, setAttribute, jQuery .css()) and normalises the
// declarations in place. Mutation records are delivered before the next paint, so the
// corrected value is what actually gets rendered.
// ---------------------------------------------------------------------------

function normalizeStyleAttribute(element) {
    const raw = element?.getAttribute?.('style');
    if (typeof raw !== 'string' || !LOOSE_VIEWPORT_UNIT_TEST.test(raw)) {
        return;
    }

    const style = element.style;
    if (!style || typeof style.length !== 'number') {
        return;
    }

    const pending = [];
    for (let index = 0; index < style.length; index++) {
        const property = style[index];
        const value = style.getPropertyValue(property);
        if (typeof value === 'string' && hasViewportUnit(value)) {
            pending.push([property, value, style.getPropertyPriority(property)]);
        }
    }

    for (const [property, value, priority] of pending) {
        style.setProperty(property, rewriteInlineValue(value), priority);
    }
}

function normalizeStyleTree(node) {
    if (!node || node.nodeType !== 1) {
        return;
    }
    normalizeStyleAttribute(node);
    const descendants = node.querySelectorAll?.('[style]');
    if (descendants) {
        for (const descendant of descendants) {
            normalizeStyleAttribute(descendant);
        }
    }
}

function installInlineStyleWatcher() {
    if (typeof MutationObserver !== 'function' || !document.documentElement) {
        return;
    }

    const observer = new MutationObserver(records => {
        for (const record of records) {
            if (record.type === 'attributes') {
                normalizeStyleAttribute(record.target);
                continue;
            }
            for (const node of record.addedNodes) {
                normalizeStyleTree(node);
                if (node && node.nodeType === 1 && (node.tagName === 'IFRAME' || node.querySelector?.('iframe'))) {
                    scheduleOverlayInspect();
                }
            }
        }
    });

    observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['style'],
        childList: true,
        subtree: true,
    });
    state.styleObserver = observer;
}

// ---------------------------------------------------------------------------
// Coordinate-space normalisation
//
// Under `zoom` on <html> Chromium reports getBoundingClientRect(), clientX/clientY,
// elementFromPoint() and window.innerWidth in *visual* pixels, while CSS lengths,
// offsetWidth and getComputedStyle stay in unzoomed CSS pixels. Dividing the former
// by the zoom factor puts the whole JS world back into CSS pixels, which is exactly
// the coordinate space the app sees at 100% zoom.
// ---------------------------------------------------------------------------

function makeRect(x, y, width, height) {
    if (typeof DOMRect === 'function') {
        return new DOMRect(x, y, width, height);
    }
    return {
        x, y, width, height,
        left: x,
        top: y,
        right: x + width,
        bottom: y + height,
        toJSON() {
            return { x, y, width, height, left: x, top: y, right: x + width, bottom: y + height };
        },
    };
}

function findPropertyDescriptor(target, property) {
    let current = target;
    while (current) {
        const descriptor = Object.getOwnPropertyDescriptor(current, property);
        if (descriptor) {
            return descriptor;
        }
        current = Object.getPrototypeOf(current);
    }
    return undefined;
}

function redefineGetter(target, property, compute) {
    if (!target) {
        return false;
    }

    try {
        const inherited = findPropertyDescriptor(target, property);
        const original = inherited?.get;
        if (typeof original !== 'function') {
            return false;
        }

        Object.defineProperty(target, property, {
            configurable: true,
            enumerable: inherited.enumerable ?? false,
            get() {
                const value = original.call(this);
                return typeof value === 'number' ? compute(value) : value;
            },
        });
        return true;
    } catch {
        return false;
    }
}

function installCoordinateNormalization() {
    const toCss = value => value / state.zoom;
    const toVisual = value => value * state.zoom;

    const scaleRect = rect => makeRect(
        toCss(rect.left),
        toCss(rect.top),
        toCss(rect.width),
        toCss(rect.height),
    );

    const wrapRectGetter = (target, property) => {
        const original = target?.[property];
        if (typeof original !== 'function') {
            return;
        }
        try {
            Object.defineProperty(target, property, {
                configurable: true,
                writable: true,
                value: function (...args) {
                    return scaleRect(original.apply(this, args));
                },
            });
        } catch {
            // ignore
        }
    };

    const wrapRectListGetter = (target, property) => {
        const original = target?.[property];
        if (typeof original !== 'function') {
            return;
        }
        try {
            Object.defineProperty(target, property, {
                configurable: true,
                writable: true,
                value: function (...args) {
                    const list = original.apply(this, args);
                    const rects = Array.from(list, scaleRect);
                    rects.item = index => rects[index] ?? null;
                    return rects;
                },
            });
        } catch {
            // ignore
        }
    };

    wrapRectGetter(Element.prototype, 'getBoundingClientRect');
    wrapRectListGetter(Element.prototype, 'getClientRects');
    if (typeof Range !== 'undefined') {
        wrapRectGetter(Range.prototype, 'getBoundingClientRect');
        wrapRectListGetter(Range.prototype, 'getClientRects');
    }

    for (const property of ['clientX', 'clientY', 'pageX', 'pageY', 'offsetX', 'offsetY']) {
        redefineGetter(MouseEvent.prototype, property, toCss);
    }
    if (typeof Touch !== 'undefined') {
        for (const property of ['clientX', 'clientY', 'pageX', 'pageY']) {
            redefineGetter(Touch.prototype, property, toCss);
        }
    }

    redefineGetter(window, 'innerWidth', toCss);
    redefineGetter(window, 'innerHeight', toCss);
    // Measured on Chromium: the root element reports client/scroll metrics in visual
    // pixels while `offsetWidth` and all non-root elements (including body) already
    // report unzoomed CSS pixels.
    for (const property of ['clientWidth', 'clientHeight', 'scrollWidth', 'scrollHeight']) {
        redefineGetter(document.documentElement, property, toCss);
    }

    const visualViewport = window.visualViewport;
    if (visualViewport) {
        for (const property of ['width', 'height', 'offsetLeft', 'offsetTop']) {
            redefineGetter(visualViewport, property, toCss);
        }
    }

    for (const name of ['elementFromPoint', 'elementsFromPoint', 'caretRangeFromPoint', 'caretPositionFromPoint']) {
        const original = document[name];
        if (typeof original !== 'function') {
            continue;
        }
        try {
            Object.defineProperty(document, name, {
                configurable: true,
                writable: true,
                value: function (x, y, ...rest) {
                    return original.call(this, toVisual(x), toVisual(y), ...rest);
                },
            });
        } catch {
            // ignore
        }
    }
}

// ---------------------------------------------------------------------------
// Startup log
// ---------------------------------------------------------------------------

function logStartupState() {
    try {
        const style = document.getElementById(COMPENSATION_STYLE_ID);
        const rules = style ? (style.textContent.match(/calc\(/g) || []).length : 0;
        console.info(
            `[ui-zoom] active — zoom ${Math.round(state.zoom * 100)}%, `
            + `coordinate fix ${state.coordinateFix ? 'on' : 'off'}, ${rules} compensated rules`,
        );
    } catch {
        // ignore
    }

    // Remove diagnostics left behind by an earlier diagnostic build.
    const context = getStContext();
    if (context?.extensionSettings && 'tauritavernUiZoomDiagnostics' in context.extensionSettings) {
        try {
            delete context.extensionSettings.tauritavernUiZoomDiagnostics;
            context.saveSettingsDebounced?.();
        } catch {
            // ignore
        }
    }
}

// ---------------------------------------------------------------------------
// Zoom indicator (small centered bubble, like Chrome's zoom feedback)
// ---------------------------------------------------------------------------

function showIndicator(value) {
    if (!document.body) {
        return;
    }

    let indicator = document.getElementById(INDICATOR_ID);
    if (!indicator) {
        indicator = document.createElement('div');
        indicator.id = INDICATOR_ID;
        indicator.className = 'tt-ui-zoom-indicator';
        document.body.appendChild(indicator);
    }

    indicator.textContent = `${Math.round(value * 100)}%`;
    indicator.classList.add('visible');

    if (state.indicatorTimer) {
        clearTimeout(state.indicatorTimer);
    }
    state.indicatorTimer = setTimeout(() => {
        state.indicatorTimer = 0;
        indicator.classList.remove('visible');
    }, INDICATOR_DURATION_MS);
}

// ---------------------------------------------------------------------------
// Applying zoom
// ---------------------------------------------------------------------------

function refreshPanel(value) {
    const range = document.getElementById('tt_ui_zoom_range');
    const label = document.getElementById('tt_ui_zoom_value');
    const percent = Math.round(value * 100);

    if (range && Number(range.value) !== percent) {
        range.value = String(percent);
    }
    if (label) {
        label.textContent = `${percent}%`;
    }
}

function notifyViewportChange() {
    // Chromium does not fire a resize event when the layout viewport changes because of
    // CSS zoom on <html>, yet third-party UI keeps px values it measured from the old
    // viewport (the 4A script stores its panel height in --ufi-viewport-height, for
    // example). Re-emitting the event lets those overlays re-measure instead of growing
    // past the bottom of the visible area after a zoom step.
    const fire = () => {
        try {
            window.dispatchEvent(new Event('resize'));
        } catch {
            // ignore
        }
        const visualViewport = window.visualViewport;
        if (visualViewport) {
            try {
                visualViewport.dispatchEvent(new Event('resize'));
            } catch {
                // ignore
            }
        }
    };

    fire();
    try {
        window.requestAnimationFrame(fire);
    } catch {
        // ignore
    }
}

// ---------------------------------------------------------------------------
// Overlay scroll rescue
//
// Some scripts mount their editor as a same-origin iframe that covers the whole
// viewport (SPreset Editor does) and draw a fixed-width desktop layout inside it.
// Zooming in shrinks the CSS-pixel viewport, so that layout eventually gets wider
// than the frame; the editor then hides the excess (body { overflow: hidden }) and
// its right-hand columns become unreachable. A real browser zoom would have left a
// horizontal scrollbar there, so re-enable scrolling while — and only while — the
// document actually overflows. Nothing is touched for a frame that fits.
// ---------------------------------------------------------------------------

const OVERLAY_RESCUE_STYLE_ID = 'tt_ui_zoom_overlay_scroll_rescue';
const OVERLAY_RESCUE_CSS = 'html, body { overflow: auto !important; }';
// Overlay editors (SPreset & co.) have two layout breakpoints of their own: below the narrow
// one they collapse to a single pane, and their multi-column layout needs about 980 px. A
// window can sit in the dead band between the two numbers, where the editor is neither narrow
// enough to collapse nor wide enough to fit, so its right-hand column is clipped. Pulling the
// overlay down to the narrow breakpoint puts it back on the layout it already ships.
const OVERLAY_NARROW_BREAKPOINT = 840;
const OVERLAY_WIDE_MINIMUM = 978;
const LAST_OVERLAY_KEY = 'tauritavern.uiZoomLastOverlay';
const OVERLAY_SNAPSHOT_MIN_INTERVAL_MS = 2000;
let overlaySnapshotStamp = 0;

function overlayFrameList() {
    const frames = [];
    const walk = (root, depth) => {
        let list = null;
        try {
            list = root.querySelectorAll('iframe');
        } catch {
            return;
        }
        for (const frame of list) {
            frames.push(frame);
            if (depth >= 2) {
                continue;
            }
            try {
                const doc = frame.contentDocument;
                if (doc && doc.documentElement) {
                    walk(doc, depth + 1);
                }
            } catch {
                // Cross-origin frame: its innards are not ours to touch.
            }
        }
    };
    walk(document, 0);
    return frames;
}

function overlayCoversViewport(rect) {
    const width = Number(window.innerWidth) || 0;
    const height = Number(window.innerHeight) || 0;
    if (!width || !height) {
        return false;
    }
    return rect.width >= width * 0.9 && rect.height >= height * 0.9;
}

function overlayWatchFrame(frame) {
    if (state.overlayFrames.has(frame)) {
        return;
    }
    let doc = null;
    try {
        doc = frame.contentDocument;
    } catch {
        return;
    }
    if (!doc || !doc.documentElement) {
        return;
    }
    const entry = { observer: null, saved: null, pinned: null, band: false };
    try {
        const observer = new MutationObserver(() => scheduleOverlayInspect());
        observer.observe(doc.documentElement, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['class', 'style'],
        });
        entry.observer = observer;
    } catch {
        // Cross-origin or torn down mid-inspection; nothing to watch.
    }
    state.overlayFrames.set(frame, entry);
}

function pinOverlayFrame(frame, width, height) {
    const nextWidth = `${Math.round(width)}px`;
    const nextHeight = `${Math.round(height)}px`;

    // Remember what the page itself had there, so releasing restores the original
    // inline values instead of leaving the frame without the size the app gave it.
    const entry = state.overlayFrames.get(frame);
    if (entry && !entry.saved) {
        entry.saved = {
            width: [frame.style.getPropertyValue('width'), frame.style.getPropertyPriority('width')],
            height: [frame.style.getPropertyValue('height'), frame.style.getPropertyPriority('height')],
            left: [frame.style.getPropertyValue('left'), frame.style.getPropertyPriority('left')],
            top: [frame.style.getPropertyValue('top'), frame.style.getPropertyPriority('top')],
        };
    }

    // Only touch the style when it changes.
    if (frame.style.getPropertyValue('width') !== nextWidth
        || frame.style.getPropertyValue('height') !== nextHeight
        || frame.style.getPropertyValue('left') !== '0px'
        || frame.style.getPropertyValue('top') !== '0px') {
        frame.style.setProperty('width', nextWidth, 'important');
        frame.style.setProperty('height', nextHeight, 'important');
        frame.style.setProperty('left', '0px', 'important');
        frame.style.setProperty('top', '0px', 'important');
    }
    if (entry) {
        entry.pinned = { width: nextWidth, height: nextHeight, left: '0px', top: '0px' };
    }
    frame.dataset.ttUiZoomPinned = '1';
}

function releaseOverlayFrame(frame) {
    const entry = state.overlayFrames.get(frame);
    const saved = entry ? entry.saved : null;
    const pinned = entry ? entry.pinned : null;

    const restore = (property) => {
        // If the page wrote its own value after we pinned, that value is newer than ours and
        // must win — restoring the pre-pin value would resurrect an old (often full-window) size.
        if (pinned && pinned[property] !== undefined
            && frame.style.getPropertyValue(property) !== pinned[property]) {
            return;
        }
        const pair = saved ? saved[property] : null;
        if (pair && pair[0]) {
            frame.style.setProperty(property, pair[0], pair[1] || '');
        } else {
            frame.style.removeProperty(property);
        }
    };

    restore('width');
    restore('height');
    restore('left');
    restore('top');

    if (entry) {
        entry.saved = null;
        entry.pinned = null;
        entry.band = false;
    }
    delete frame.dataset.ttUiZoomPinned;
}

function overlayFrameIsOutOfFlow(frame) {
    try {
        const view = frame.ownerDocument && frame.ownerDocument.defaultView
            ? frame.ownerDocument.defaultView
            : window;
        const position = view.getComputedStyle(frame).position;
        return position === 'fixed' || position === 'absolute';
    } catch {
        return false;
    }
}

function inspectOverlayFrame(frame) {
    const rect = frame.getBoundingClientRect();

    // Only a frame taken out of the flow can cover the window. An inline embed that merely
    // happens to be as tall as the viewport (an expanded status-bar card) must be left at the
    // width its container gives it — pinning it to the viewport would push it past the message
    // column and cut its right edge off.
    if (!overlayCoversViewport(rect) || !overlayFrameIsOutOfFlow(frame)) {
        let staleStyle = null;
        try {
            staleStyle = frame.contentDocument?.getElementById(OVERLAY_RESCUE_STYLE_ID) || null;
        } catch {
            staleStyle = null;
        }
        if (staleStyle) {
            staleStyle.remove();
        }
        // A frame can be full-window for a moment while it is still loading and then settle
        // into an inline embed (a status-bar card). Leaving the earlier pin in place would
        // keep it wider than the message column and cut its right edge off, so undo it.
        if (frame.dataset.ttUiZoomPinned) {
            releaseOverlayFrame(frame);
        }
        return;
    }

    overlayWatchFrame(frame);

    // Safety net: an overlay editor is supposed to cover the window exactly once. If a
    // frame still reports a 100vw-sized box (a mount path the inline rewrite cannot see),
    // pin it to the viewport instead of leaving it 1.75x too large with its right-hand
    // columns off screen. Nothing here needs the inner document, so the pin also reaches a
    // cross-origin wrapper that hosts the real editor frame.
    const viewportWidth = Number(window.innerWidth) || 0;
    const viewportHeight = Number(window.innerHeight) || 0;
    const oversized = rect.width > viewportWidth + 2 || rect.height > viewportHeight + 2;
    const inNarrowBand = viewportWidth > OVERLAY_NARROW_BREAKPOINT
        && viewportWidth < OVERLAY_WIDE_MINIMUM;

    let doc = null;
    try {
        doc = frame.contentDocument;
    } catch {
        doc = null;
    }

    const root = doc && doc.documentElement ? doc.documentElement : null;
    const body = doc ? doc.body : null;
    let overflowX = 0;
    let overflowY = 0;
    if (root) {
        overflowX = Math.max(
            root.scrollWidth - root.clientWidth,
            body ? body.scrollWidth - body.clientWidth : 0,
        );
        overflowY = Math.max(
            root.scrollHeight - root.clientHeight,
            body ? body.scrollHeight - body.clientHeight : 0,
        );
    }

    const entry = state.overlayFrames.get(frame);
    const bandPinned = Boolean(entry && entry.band);

    if (viewportWidth && viewportHeight) {
        // Only pull the overlay down to its narrow breakpoint when its own content really does
        // not fit. A fluid overlay (a status-bar document, a full-window scene view) never
        // reports horizontal overflow at the real window width, and squeezing it to the
        // breakpoint would change its layout for no reason.
        const needsNarrowBand = inNarrowBand && overflowX > 8 && !bandPinned;
        if (oversized || needsNarrowBand) {
            const narrow = needsNarrowBand || (inNarrowBand && overflowX > 8);
            pinOverlayFrame(
                frame,
                narrow ? OVERLAY_NARROW_BREAKPOINT : viewportWidth,
                viewportHeight,
            );
            if (entry) {
                entry.band = narrow;
            }
        } else if (!inNarrowBand && !bandPinned && frame.dataset.ttUiZoomPinned) {
            releaseOverlayFrame(frame);
        }
    }

    if (!root) {
        // Cross-origin overlay: the pin above is the only lever we have.
        return;
    }

    const existingRescue = doc.getElementById(OVERLAY_RESCUE_STYLE_ID);
    if (overflowX <= 2 && overflowY <= 2) {
        if (existingRescue) {
            existingRescue.remove();
        }
        return;
    }

    if (existingRescue) {
        return;
    }

    const rescue = doc.createElement('style');
    rescue.id = OVERLAY_RESCUE_STYLE_ID;
    rescue.textContent = OVERLAY_RESCUE_CSS;
    const host = doc.head || root;
    host.appendChild(rescue);
}

function inspectOverlayFrames() {
    let sawOverlay = false;
    for (const frame of overlayFrameList()) {
        try {
            inspectOverlayFrame(frame);
            if (!sawOverlay && overlayCoversViewport(frame.getBoundingClientRect())) {
                sawOverlay = true;
            }
        } catch {
            // A frame can disappear between query and inspection.
        }
    }
    rememberOverlaySnapshot(sawOverlay);
}

function rememberOverlaySnapshot(sawOverlay) {
    if (!sawOverlay) {
        return;
    }
    const now = Date.now();
    if (now - overlaySnapshotStamp < OVERLAY_SNAPSHOT_MIN_INTERVAL_MS) {
        return;
    }
    overlaySnapshotStamp = now;
    try {
        const snapshot = { at: new Date(now).toISOString(), ...overlayDiagnostics() };
        delete snapshot.lastOverlay;
        localStorage.setItem(LAST_OVERLAY_KEY, JSON.stringify(snapshot));
    } catch {
        // Storage can be full or disabled; the live report is still available.
    }
}

function readLastOverlaySnapshot() {
    try {
        const raw = localStorage.getItem(LAST_OVERLAY_KEY);
        return raw ? JSON.parse(raw) : null;
    } catch {
        return null;
    }
}

function scheduleOverlayInspect() {
    if (state.overlayInspectTimer) {
        return;
    }
    state.overlayInspectTimer = window.setTimeout(() => {
        state.overlayInspectTimer = 0;
        try {
            inspectOverlayFrames();
        } catch (error) {
            console.warn('[ui-zoom] overlay rescue failed', error);
        }
    }, 250);
}

/**
 * Chat layout numbers: the report needs them to explain "正文显示不全" reports,
 * which are usually about the chat column being wider than the viewport.
 */
function chatDiagnostics() {
    const round = value => Math.round(Number(value) * 10) / 10;

    const rectOf = element => {
        if (!element) {
            return null;
        }
        const rect = element.getBoundingClientRect();
        return [
            round(rect.left), round(rect.top), round(rect.width), round(rect.height),
        ];
    };

    const computedOf = (element, properties) => {
        if (!element) {
            return null;
        }
        const style = getComputedStyle(element);
        const out = {};
        for (const property of properties) {
            out[property] = String(style.getPropertyValue(property) || '').trim();
        }
        return out;
    };

    const docElement = document.documentElement;
    const body = document.body;
    const sheld = document.getElementById('sheld');
    const chat = document.getElementById('chat');
    const message = chat ? chat.querySelector('.mes') : null;
    const messageText = message ? message.querySelector('.mes_text') : null;
    const avatar = message
        ? message.querySelector('.mesAvatarWrapper, .avatar')
        : null;

    try {
        return {
            viewport: [round(window.innerWidth), round(window.innerHeight)],
        html: [
            docElement.scrollWidth, docElement.clientWidth,
            docElement.scrollHeight, docElement.clientHeight,
        ],
        body: body
            ? [body.scrollWidth, body.clientWidth, round(body.getBoundingClientRect().width)]
            : null,
        sheldWidthVar: String(
            getComputedStyle(docElement).getPropertyValue('--sheldWidth') || '',
        ).trim(),
        sheld: sheld
            ? {
                rect: rectOf(sheld),
                inlineWidth: String(sheld.style.width || ''),
                computedWidth: String(getComputedStyle(sheld).width || ''),
            }
            : null,
        chat: chat ? { rect: rectOf(chat), scrollWidth: chat.scrollWidth } : null,
        message: message ? { rect: rectOf(message) } : null,
        messageText: messageText
            ? {
                rect: rectOf(messageText),
                style: computedOf(messageText, ['width', 'font-size', 'line-height', 'padding', 'background-color', 'max-width']),
            }
            : null,
        avatar: avatar
            ? { rect: rectOf(avatar), display: String(getComputedStyle(avatar).display || '') }
            : null,
        topBar: rectOf(document.getElementById('top-bar') || document.getElementById('top-settings-holder')),
        };
    } catch (error) {
        return { error: String(error && error.message ? error.message : error) };
    }
}

/**
 * Rendered-message inspector: preset/extension cards live inside `.mes_text` as plain
 * markup, so a broken background or border can only be explained from the real DOM.
 */
function cardDiagnostics() {
    const round = value => Math.round(Number(value) * 10) / 10;

    const describe = element => {
        let rect = null;
        try {
            const box = element.getBoundingClientRect();
            rect = [round(box.left), round(box.top), round(box.width), round(box.height)];
        } catch {
            rect = null;
        }

        let style = null;
        try {
            const computed = getComputedStyle(element);
            style = {
                background: String(computed.getPropertyValue('background-color') || '').trim(),
                backgroundImage: String(computed.getPropertyValue('background-image') || '').trim().slice(0, 60),
                border: [
                    computed.getPropertyValue('border-top-width'),
                    computed.getPropertyValue('border-top-style'),
                    computed.getPropertyValue('border-top-color'),
                ].join(' ').trim(),
                radius: String(computed.getPropertyValue('border-top-left-radius') || '').trim(),
                width: String(computed.getPropertyValue('width') || '').trim(),
                height: String(computed.getPropertyValue('height') || '').trim(),
                maxHeight: String(computed.getPropertyValue('max-height') || '').trim(),
                overflow: String(computed.getPropertyValue('overflow') || '').trim(),
            };
        } catch {
            style = null;
        }

        return {
            tag: String(element.tagName || '').toLowerCase(),
            class: String(element.getAttribute('class') || '').slice(0, 60),
            shadow: Boolean(element.shadowRoot),
            rect,
            style,
        };
    };

    let messages = [];
    try {
        messages = Array.from(document.querySelectorAll('#chat .mes'));
    } catch {
        messages = [];
    }

    const message = messages.length ? messages[messages.length - 1] : null;
    const text = message ? (message.querySelector('.mes_text') || message) : null;

    let children = [];
    if (text) {
        try {
            children = Array.from(text.children).slice(0, 10).map(describe);
        } catch {
            children = [];
        }
    }

    const sheets = [];
    try {
        for (const sheet of Array.from(document.styleSheets)) {
            let ruleCount = 0;
            let viewportRuleCount = 0;
            try {
                const rules = sheet.cssRules || [];
                ruleCount = rules.length;
                for (const rule of Array.from(rules)) {
                    if (hasViewportUnit(String(rule.cssText || ''))) {
                        viewportRuleCount += 1;
                    }
                }
            } catch {
                ruleCount = -1;
            }
            const owner = sheet.ownerNode;
            sheets.push({
                id: owner && owner.id ? owner.id : '',
                href: String(sheet.href || '').slice(0, 60),
                adopted: !owner,
                rules: ruleCount,
                viewportRules: viewportRuleCount,
            });
        }
    } catch {
        // ignore
    }

    return {
        messageCount: messages.length,
        children,
        html: text ? String(text.innerHTML || '').slice(0, 1200) : '',
        sheets: sheets.slice(0, 24),
    };
}

function overlayDiagnostics() {
    const round = value => Math.round(Number(value) * 10) / 10;
    const report = {
        zoom: state.zoom,
        coordinateFix: state.coordinateFix,
        panelGuard: state.panelGuard,
        inner: [round(window.innerWidth), round(window.innerHeight)],
        outer: [window.outerWidth, window.outerHeight],
        dpr: window.devicePixelRatio,
        frames: [],
        chat: chatDiagnostics(),
        cards: (() => {
            try {
                return cardDiagnostics();
            } catch (error) {
                return { error: String(error && error.message ? error.message : error) };
            }
        })(),
    };

    const describe = (frame, depth, path) => {
        const entry = { id: path, depth };
        try {
            const rect = frame.getBoundingClientRect();
            entry.rect = [
                round(rect.left), round(rect.top), round(rect.width), round(rect.height),
            ];
            entry.overlay = overlayCoversViewport(rect);
        } catch {
            entry.rect = null;
        }
        entry.pinned = frame.dataset.ttUiZoomPinned === '1';
        entry.style = String(frame.getAttribute('style') || '').slice(0, 140);
        try {
            const doc = frame.contentDocument;
            entry.sameOrigin = Boolean(doc && doc.documentElement);
            if (doc && doc.documentElement) {
                entry.inner = [
                    doc.documentElement.scrollWidth,
                    doc.documentElement.clientWidth,
                    doc.documentElement.scrollHeight,
                    doc.documentElement.clientHeight,
                ];
                entry.rescued = Boolean(doc.getElementById(OVERLAY_RESCUE_STYLE_ID));
                entry.title = String(doc.title || '').slice(0, 32);
            }
        } catch {
            entry.sameOrigin = false;
        }
        return entry;
    };

    // Overlays are not always direct children of the app document: a host can wrap them in a
    // same-origin sandbox frame, so walk down a few levels and report the whole tree.
    const walk = (root, depth, prefix) => {
        let list = null;
        try {
            list = root.querySelectorAll('iframe');
        } catch {
            return;
        }
        [...list].forEach((frame, index) => {
            const path = prefix ? `${prefix}.${index}` : String(index);
            report.frames.push(describe(frame, depth, path));
            if (depth >= 3) {
                return;
            }
            try {
                const doc = frame.contentDocument;
                if (doc && doc.documentElement) {
                    walk(doc, depth + 1, path);
                }
            } catch {
                // Cross-origin: nothing inside is readable.
            }
        });
    };

    walk(document, 0, '');
    report.lastOverlay = readLastOverlaySnapshot();

    return report;
}

async function copyOverlayDiagnostics(textarea, button) {
    const text = JSON.stringify(overlayDiagnostics());

    if (textarea) {
        textarea.hidden = false;
        textarea.value = text;
    }

    let copied = false;
    try {
        await navigator.clipboard.writeText(text);
        copied = true;
    } catch {
        copied = false;
    }

    if (textarea && !copied) {
        textarea.focus();
        textarea.select();
    }

    if (button) {
        const label = button.querySelector('span');
        if (label) {
            const original = label.textContent;
            label.textContent = copied ? '已复制到剪贴板' : '已填入下面的框，请按 Ctrl+C';
            window.setTimeout(() => {
                label.textContent = original;
            }, 4000);
        }
    }

    return copied;
}

function applyZoom(value, options = {}) {
    const { persist = true, announce = true } = options;
    const next = clampZoom(value);
    state.zoom = next;

    const root = document.documentElement;
    root.style.setProperty(ZOOM_VAR, String(next));
    root.style.zoom = String(next);

    refreshPanel(next);

    if (persist) {
        persistZoom(next);
    }
    if (announce) {
        showIndicator(next);
    }
    notifyViewportChange();
    scheduleOverlayInspect();

    return next;
}

function zoomStep(direction) {
    const current = state.zoom;
    const epsilon = 1e-3;

    if (direction > 0) {
        const next = ZOOM_LADDER.find(value => value > current + epsilon);
        return applyZoom(next ?? MAX_ZOOM);
    }

    const lower = [...ZOOM_LADDER].reverse().find(value => value < current - epsilon);
    return applyZoom(lower ?? MIN_ZOOM);
}

// ---------------------------------------------------------------------------
// Input handling
// ---------------------------------------------------------------------------

function matchZoomAction(event) {
    const key = String(event.key || '');
    const code = String(event.code || '');

    if (key === '+' || key === '=' || code === 'NumpadAdd' || key === 'Add') {
        return 'in';
    }
    if (key === '-' || key === '_' || code === 'NumpadSubtract' || key === 'Subtract') {
        return 'out';
    }
    if (key === '0' || code === 'Numpad0') {
        return 'reset';
    }

    return null;
}

function onKeyDown(event) {
    if (event.defaultPrevented) {
        return;
    }
    if (!(event.ctrlKey || event.metaKey)) {
        return;
    }

    const action = matchZoomAction(event);
    if (!action) {
        return;
    }

    // Plain Ctrl + +/-/0 is the browser-like family; Ctrl + Alt + ... is the
    // fallback family that always reaches the page. Both are handled here.
    event.preventDefault();
    event.stopPropagation();

    if (action === 'in') {
        zoomStep(1);
    } else if (action === 'out') {
        zoomStep(-1);
    } else {
        applyZoom(1);
    }
}

function onWheel(event) {
    if (!(event.ctrlKey || event.metaKey)) {
        return;
    }
    if (Math.abs(event.deltaY) < WHEEL_MIN_DELTA) {
        return;
    }

    // Ctrl + wheel is page zoom in a browser; pinch-to-zoom on a trackpad also
    // arrives as a ctrl+wheel event, hence the small throttle.
    event.preventDefault();
    event.stopPropagation();

    const now = Date.now();
    if (now - state.wheelStamp < WHEEL_STEP_INTERVAL_MS) {
        return;
    }
    state.wheelStamp = now;

    zoomStep(event.deltaY < 0 ? 1 : -1);
}

function installInputHandlers() {
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('wheel', onWheel, { capture: true, passive: false });
}

// ---------------------------------------------------------------------------
// Settings panel (Extensions drawer)
// ---------------------------------------------------------------------------

function createPanel() {
    const container = document.createElement('div');
    container.className = 'extension_container';
    container.id = PANEL_CONTAINER_ID;
    container.innerHTML = `
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>界面缩放 UI Zoom</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <div class="tt-ui-zoom-row">
                    <div id="tt_ui_zoom_out" class="menu_button menu_button_icon" title="缩小 (Ctrl + -)">
                        <i class="fa-solid fa-minus"></i>
                    </div>
                    <input id="tt_ui_zoom_range" class="tt-ui-zoom-range" type="range"
                        min="${Math.round(MIN_ZOOM * 100)}" max="${Math.round(MAX_ZOOM * 100)}"
                        step="5" value="100" title="拖动调整整个界面的缩放比例">
                    <div id="tt_ui_zoom_in" class="menu_button menu_button_icon" title="放大 (Ctrl + +)">
                        <i class="fa-solid fa-plus"></i>
                    </div>
                    <span id="tt_ui_zoom_value" class="tt-ui-zoom-value">100%</span>
                </div>
                <div class="tt-ui-zoom-row">
                    <div id="tt_ui_zoom_reset" class="menu_button menu_button_icon" title="恢复 100% (Ctrl + 0)">
                        <i class="fa-solid fa-rotate-left"></i>
                        <span>恢复 100%</span>
                    </div>
                </div>
                <div class="tt-ui-zoom-row">
                    <label class="checkbox_label" title="把鼠标坐标换算回 CSS 像素，避免放大后弹窗、右键菜单、拖动位置出现偏移。修改后需要重启界面才生效。">
                        <input type="checkbox" id="tt_ui_zoom_coordinate_fix">
                        <span>坐标修正（推荐，重启界面后生效）</span>
                    </label>
                </div>
                <div class="tt-ui-zoom-row">
                    <label class="checkbox_label" title="角色管理 / AI 配置面板平时住在聊天区两侧的空隙里，宽度 =（窗口宽 − 页面宽度）/2，最小 100px。页面宽度调到 100 时没有空隙，它们会被压成 100px 窄条、文字逐字换行。打开这个开关后，只有在这种情况下才把这两个面板铺满窗口（App 在窄窗口下的做法）。">
                        <input type="checkbox" id="tt_ui_zoom_panel_guard">
                        <span>页面宽度接近 100 时侧边栏铺满（推荐）</span>
                    </label>
                </div>
                <div class="tt-ui-zoom-row">
                    <div id="tt_ui_zoom_diag" class="menu_button menu_button_icon" title="生成浮层诊断信息：窗口尺寸、缩放比例和每个浮层的位置、是否同源、内部是否溢出。排查「放大后浮层内容被裁」时，请复制这段文字发给开发者。">
                        <i class="fa-solid fa-stethoscope"></i>
                        <span>复制浮层诊断</span>
                    </div>
                </div>
                <textarea id="tt_ui_zoom_diag_out" class="text_pole tt-ui-zoom-diag" rows="4" readonly hidden></textarea>
                <small class="tt-ui-zoom-hint">
                    <b>Ctrl + 鼠标滚轮</b> 缩放整个界面，和浏览器一样；<b>Ctrl + 加号 / 减号</b> 放大缩小，<b>Ctrl + 0</b> 恢复 100%。<br>
                    如果这几个组合键被系统或 WebView 占用，请改用 <b>Ctrl + Alt + 加号 / 减号 / 0</b>，或直接拖动上面的滑块。<br>
                    缩放比例会自动保存，下次启动仍然生效。
                </small>
            </div>
        </div>
    `;
    return container;
}

function bindPanel(container) {
    const range = container.querySelector('#tt_ui_zoom_range');
    const out = container.querySelector('#tt_ui_zoom_out');
    const inn = container.querySelector('#tt_ui_zoom_in');
    const reset = container.querySelector('#tt_ui_zoom_reset');
    const coordinateFix = container.querySelector('#tt_ui_zoom_coordinate_fix');
    const panelGuard = container.querySelector('#tt_ui_zoom_panel_guard');

    range?.addEventListener('input', () => {
        applyZoom(Number(range.value) / 100, { persist: false });
    });
    range?.addEventListener('change', () => {
        applyZoom(Number(range.value) / 100);
    });
    out?.addEventListener('click', () => zoomStep(-1));
    inn?.addEventListener('click', () => zoomStep(1));
    reset?.addEventListener('click', () => applyZoom(1));

    if (coordinateFix) {
        coordinateFix.checked = state.coordinateFix;
        coordinateFix.addEventListener('change', () => {
            state.coordinateFix = coordinateFix.checked;
            persistCoordinateFixPreference(state.coordinateFix);
        });
    }

    if (panelGuard) {
        panelGuard.checked = state.panelGuard;
        panelGuard.addEventListener('change', () => {
            state.panelGuard = panelGuard.checked;
            persistPanelGuardPreference(state.panelGuard);
            refreshPanelGuard();
        });
    }

    const diag = container.querySelector('#tt_ui_zoom_diag');
    const diagOut = container.querySelector('#tt_ui_zoom_diag_out');
    diag?.addEventListener('click', () => {
        void copyOverlayDiagnostics(diagOut, diag);
    });
}

function mountPanel() {
    if (state.panelMounted && document.getElementById(PANEL_CONTAINER_ID)) {
        return;
    }

    const settingsHost = document.getElementById('extensions_settings');
    if (!settingsHost) {
        return;
    }

    document.getElementById(PANEL_CONTAINER_ID)?.remove();
    const container = createPanel();
    bindPanel(container);
    settingsHost.append(container);
    state.panelMounted = true;
    refreshPanel(state.zoom);
}

function waitForPanelHost() {
    const started = Date.now();
    const timer = setInterval(() => {
        mountPanel();
        if (state.panelMounted || Date.now() - started > PANEL_MOUNT_TIMEOUT_MS) {
            clearInterval(timer);
        }
    }, 1000);
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

function watchStylesheets() {
    if (!document.head) {
        return;
    }

    const observer = new MutationObserver(mutations => {
        // Ignore our own style element being written/re-appended.
        const relevant = mutations.some(mutation => {
            const nodes = [...Array.from(mutation.addedNodes), ...Array.from(mutation.removedNodes)];
            return nodes.some(node => !(node.nodeType === 1 && node.id === COMPENSATION_STYLE_ID));
        });
        if (relevant) {
            scheduleCompensationRebuild();
        }
    });
    observer.observe(document.head, { childList: true, subtree: true });

    window.addEventListener('load', () => scheduleCompensationRebuild());
    // Linked stylesheets may still be loading/parsing right after activation.
    [250, 1000, 3000, 8000].forEach(delay => setTimeout(() => scheduleCompensationRebuild(), delay));
}

function boot() {
    state.coordinateFix = readCoordinateFixPreference();
    state.panelGuard = readPanelGuardPreference();

    const existing = globalThis.__ttUiZoom;
    if (existing) {
        // Extension was re-activated without a page reload: re-apply and refresh UI.
        existing.applyZoom(readStoredZoom(), { persist: false, announce: false });
        existing.rebuildCompensation();
        refreshPanelGuard();
        return;
    }

    globalThis.__ttUiZoom = { applyZoom, zoomStep, rebuildCompensation, refreshPanelGuard, state };

    installInputHandlers();
    ensureCompensationStyle();
    applyZoom(readStoredZoom(), { persist: false, announce: false });
    compensateExistingInlineViewportUnits();
    installViewportUnitIntercept();
    installInlineLengthIntercept();
    installInlineStyleWatcher();
    refreshPanelGuard();
    rebuildCompensation();
    watchStylesheets();
    scheduleOverlayInspect();
    window.addEventListener('resize', scheduleOverlayInspect);

    if (state.coordinateFix) {
        try {
            installCoordinateNormalization();
        } catch (error) {
            console.warn('[ui-zoom] coordinate normalization failed', error);
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', waitForPanelHost, { once: true });
    } else {
        waitForPanelHost();
    }

    // Report the settled state to the frontend console once startup is done.
    setTimeout(() => {
        try {
            logStartupState();
        } catch (error) {
            console.warn('[ui-zoom] startup log failed', error);
        }
    }, 3000);
}

boot();
