// Shared by content script, background, popup and options page.
(function (g) {
  const DEFAULTS = {
    enabled: true,
    port: 47615,
    style: 'macos',
    size: 1.3,
    fill: '#000000',
    stroke: '#ffffff',
    shadow: true,
    speed: 0.8,
    clickEffect: true,
    clickColor: '#d9d9d9',
    label: '',
    labelColor: '#3b82f6',
    hideAfter: 10,
    typingDelay: 25,
    inputMode: 'synthetic',
    indicator: false,
    indicatorColor: '#3b82f6'
  };

  const SHAPES = {
    macos: {
      name: 'macOS arrow',
      w: 18, h: 26, hx: 1.5, hy: 1.5,
      svg: (f, s) =>
        `<path d="M1.5 1.5V19.5L5.6 15.6L8.4 22.3L11.2 21.1L8.5 14.6H14.2Z" fill="${f}" stroke="${s}" stroke-width="1.5" stroke-linejoin="round"/>`
    },
    modern: {
      name: 'Modern pointer',
      w: 24, h: 24, hx: 4.3, hy: 4.3,
      svg: (f, s) =>
        `<path d="M4.037 4.688a.495.495 0 0 1 .651-.651l16 6.5a.5.5 0 0 1-.063.947l-6.124 1.58a2 2 0 0 0-1.438 1.435l-1.579 6.126a.5.5 0 0 1-.947.063z" fill="${f}" stroke="${s}" stroke-width="1.6" stroke-linejoin="round"/>`
    },
    dot: {
      name: 'Dot',
      w: 24, h: 24, hx: 12, hy: 12,
      svg: (f, s) =>
        `<circle cx="12" cy="12" r="7" fill="${f}" fill-opacity="0.85" stroke="${s}" stroke-width="2"/>`
    }
  };

  const color = (v, fallback) => (/^#[0-9a-f]{3,8}$/i.test(String(v)) ? v : fallback);

  function render(settings) {
    const s = { ...DEFAULTS, ...settings };
    const sh = SHAPES[s.style] || SHAPES.macos;
    const k = Math.min(6, Math.max(0.5, Number(s.size) || 1));
    const fill = color(s.fill, DEFAULTS.fill);
    const stroke = color(s.stroke, DEFAULTS.stroke);
    return {
      svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${sh.w * k}" height="${sh.h * k}" viewBox="0 0 ${sh.w} ${sh.h}">${sh.svg(fill, stroke)}</svg>`,
      hotX: sh.hx * k,
      hotY: sh.hy * k,
      width: sh.w * k,
      height: sh.h * k,
      scale: k
    };
  }

  const KNOWN_AGENTS = [
    [/claude/i, 'Claude Code'],
    [/antigravity/i, 'Antigravity'],
    [/codex/i, 'Codex'],
    [/gemini/i, 'Gemini CLI'],
    [/cursor/i, 'Cursor'],
    [/windsurf/i, 'Windsurf'],
    [/vscode|visual studio code/i, 'VS Code'],
    [/^cli$/i, 'Command line']
  ];

  function prettyName(raw) {
    const name = String(raw || 'Unknown');
    for (const [re, label] of KNOWN_AGENTS) if (re.test(name)) return label;
    return name.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  }

  g.AgentCursorShapes = { DEFAULTS, SHAPES, render, color, prettyName };
})(globalThis);
