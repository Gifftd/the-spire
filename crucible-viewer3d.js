// ═══════════════════════════════════════════════════════════════════════
//  crucible-viewer3d.js
//  WebGL battlefield for The Crucible: terrain with elevation, creatures at
//  their real size and height, areas of effect as volumes. No libraries.
//
//    CrucibleViewer3D.supported()            — can this browser show it?
//    const v = CrucibleViewer3D.create(host, map)
//    v.update(state, event, ms)              — show a state; animate `event`
//    v.setMap(map) / v.resetView() / v.turn(rad) / v.zoom(f) / v.destroy()
//
//  `state` is CrucibleViewer's replay state ({ combatants, … }). Units are
//  5-ft cells. World axes: X = map x, Y = height, Z = map y.
// ═══════════════════════════════════════════════════════════════════════
(function (global) {
  'use strict';

  const VERT = `#version 300 es
    layout(location=0) in vec3 pos; layout(location=1) in vec3 nor;
    layout(location=2) in vec4 col; layout(location=3) in vec2 uv;
    uniform mat4 view; out vec4 vCol; out vec2 vUv; out float vLight;
    void main() {
      gl_Position = view * vec4(pos, 1.0);
      float sun = max(dot(nor, normalize(vec3(0.45, 0.85, 0.3))), 0.0);
      vLight = nor == vec3(0.0) ? 1.0 : 0.5 + 0.5 * sun;
      vCol = col; vUv = uv;
    }`;
  // uv is only meaningful on ground tiles (0..1): it draws the grid.
  const FRAG = `#version 300 es
    precision mediump float;
    in vec4 vCol; in vec2 vUv; in float vLight; out vec4 o;
    void main() {
      vec3 c = vCol.rgb * vLight;
      if (vUv.x >= 0.0) {
        vec2 d = min(vUv, 1.0 - vUv) / max(fwidth(vUv), vec2(1e-4));
        c = mix(c * 0.62, c, clamp(min(d.x, d.y), 0.0, 1.0));
      }
      o = vec4(c, vCol.a);
    }`;

  const NO_UV = -1;
  const hexToRgb = h => {
    const m = /^#?([0-9a-f]{6})$/i.exec(h || '');
    if (!m) return [0.5, 0.5, 0.5];
    const n = parseInt(m[1], 16);
    return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  };
  const shade = (c, f) => c.map(v => Math.min(1, v * f));

  // ─────────── Mesh building ───────────
  function Mesh() { this.v = []; }
  Mesh.prototype = {
    vert(p, n, c, a, u, w) { this.v.push(p[0], p[1], p[2], n[0], n[1], n[2], c[0], c[1], c[2], a, u, w); },
    quad(a, b, c, d, n, col, alpha, grid) {
      const q = grid ? [[0, 0], [1, 0], [1, 1], [0, 1]] : null;
      const put = (p, i) => this.vert(p, n, col, alpha == null ? 1 : alpha, q ? q[i][0] : NO_UV, q ? q[i][1] : NO_UV);
      put(a, 0); put(b, 1); put(c, 2); put(a, 0); put(c, 2); put(d, 3);
    },
    // Axis-aligned box from (x,y,z) to (X,Y,Z).
    box(x, y, z, X, Y, Z, col, alpha) {
      this.quad([x, Y, z], [X, Y, z], [X, Y, Z], [x, Y, Z], [0, 1, 0], col, alpha);
      this.quad([x, y, z], [X, y, z], [X, Y, z], [x, Y, z], [0, 0, -1], col, alpha);
      this.quad([x, y, Z], [X, y, Z], [X, Y, Z], [x, Y, Z], [0, 0, 1], col, alpha);
      this.quad([x, y, z], [x, y, Z], [x, Y, Z], [x, Y, z], [-1, 0, 0], col, alpha);
      this.quad([X, y, z], [X, y, Z], [X, Y, Z], [X, Y, z], [1, 0, 0], col, alpha);
    },
    // Surface of revolution about a vertical axis: rings = [[radius, height], …].
    lathe(cx, cy, cz, rings, col, alpha, sides) {
      sides = sides || 14;
      for (let r = 0; r + 1 < rings.length; r++) {
        const [r0, h0] = rings[r], [r1, h1] = rings[r + 1];
        const slope = Math.atan2(r0 - r1, Math.max(1e-6, Math.abs(h1 - h0))) * Math.sign(h1 - h0 || 1);
        for (let i = 0; i < sides; i++) {
          const a = i / sides * Math.PI * 2, b = (i + 1) / sides * Math.PI * 2, m = (a + b) / 2;
          const n = [Math.cos(m) * Math.cos(slope), Math.sin(slope), Math.sin(m) * Math.cos(slope)];
          this.quad([cx + Math.cos(a) * r0, cy + h0, cz + Math.sin(a) * r0], [cx + Math.cos(b) * r0, cy + h0, cz + Math.sin(b) * r0],
                    [cx + Math.cos(b) * r1, cy + h1, cz + Math.sin(b) * r1], [cx + Math.cos(a) * r1, cy + h1, cz + Math.sin(a) * r1], n, col, alpha);
        }
      }
    },
    ball(cx, cy, cz, r, col, alpha, steps) {
      steps = steps || 7;
      const rings = [];
      for (let i = 0; i <= steps; i++) {
        const t = -Math.PI / 2 + Math.PI * i / steps;
        rings.push([Math.cos(t) * r, Math.sin(t) * r]);
      }
      this.lathe(cx, cy, cz, rings, col, alpha, 18);
    },
    // Tapered beam between two points (radius r0 → r1); also draws cones.
    beam(p, q, r0, r1, col, alpha, sides) {
      const d = sub(q, p), len = Math.hypot(...d);
      if (len < 1e-4) return;
      const u = d.map(v => v / len), side = norm(cross(u, Math.abs(u[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0])), up = cross(side, u);
      sides = sides || 6;
      const at = (o, r, a) => [0, 1, 2].map(k => o[k] + (side[k] * Math.cos(a) + up[k] * Math.sin(a)) * r);
      for (let i = 0; i < sides; i++) {
        const a = i / sides * Math.PI * 2, b = (i + 1) / sides * Math.PI * 2;
        this.quad(at(p, r0, a), at(p, r0, b), at(q, r1, b), at(q, r1, a), [0, 0, 0], col, alpha);
      }
    },
  };

  // ─────────── Vectors and matrices ───────────
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const norm = a => { const l = Math.hypot(...a) || 1; return a.map(v => v / l); };
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  function viewMatrix(eye, target, aspect, far) {
    const f = norm(sub(target, eye)), s = norm(cross(f, [0, 1, 0])), u = cross(s, f);
    const k = 1 / Math.tan(0.75 / 2), near = 0.3, a = (far + near) / (near - far), b = 2 * far * near / (near - far);
    const row = (v, m) => [v[0] * m, v[1] * m, v[2] * m, -dot(v, eye) * m];
    const X = row(s, k / aspect), Y = row(u, k), F = [f[0], f[1], f[2], -dot(f, eye)];
    const m = new Float32Array(16);
    for (let c = 0; c < 4; c++) {
      m[c * 4] = X[c]; m[c * 4 + 1] = Y[c];
      m[c * 4 + 2] = -F[c] * a + (c === 3 ? b : 0);
      m[c * 4 + 3] = F[c];
    }
    return m;
  }

  // ─────────── Terrain ───────────
  const groundAt = (map, x, y) => {
    const row = map && map.elevation && map.elevation[y];
    return (row && Number(row[x])) || 0;
  };
  const terrainAt = (map, x, y) => (map.terrain && map.terrain[y] && map.terrain[y][x]) || null;

  // Slate in the hollows, moss at ground level, sandstone on the heights.
  function levelColor(g) {
    if (g < 0) return shade([0.25, 0.33, 0.38], Math.max(0.45, 1 + g * 0.09));
    const t = Math.min(1, g / 8);
    return [0.30 + 0.36 * t, 0.42 + 0.14 * t, 0.36 + 0.02 * t];
  }

  function terrainMesh(map) {
    const m = new Mesh(), w = map.width, h = map.height;
    let lo = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) lo = Math.min(lo, groundAt(map, x, y));
    const floor = lo - 0.6;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const t = terrainAt(map, x, y), g = groundAt(map, x, y);
        const base = levelColor(g);
        let top = base;
        if (t && t.type === 'difficult') top = [0.47, 0.38, 0.22];
        if (t && t.type === 'damaging') top = [0.80, 0.30, 0.14];
        m.quad([x, g, y], [x + 1, g, y], [x + 1, g, y + 1], [x, g, y + 1], [0, 1, 0], top, 1, true);
        // Cliff faces, banded every 5 ft so heights can be counted.
        for (const [dx, dy, n, a, b] of [[0, -1, [0, 0, -1], [x, y], [x + 1, y]], [0, 1, [0, 0, 1], [x, y + 1], [x + 1, y + 1]],
                                         [-1, 0, [-1, 0, 0], [x, y], [x, y + 1]], [1, 0, [1, 0, 0], [x + 1, y], [x + 1, y + 1]]]) {
          const edge = x + dx < 0 || y + dy < 0 || x + dx >= w || y + dy >= h;
          const down = edge ? floor : groundAt(map, x + dx, y + dy);
          for (let z = g; z > down; z--) {
            const c = shade(levelColor(z), z % 2 ? 0.72 : 0.84), bottom = Math.max(down, z - 1);
            m.quad([a[0], bottom, a[1]], [b[0], bottom, b[1]], [b[0], z, b[1]], [a[0], z, a[1]], n, c);
          }
        }
        if (!t) continue;
        if (t.type === 'wall') m.box(x, g, y, x + 1, g + 2.2, y + 1, [0.46, 0.49, 0.53]);
        else if (t.type === 'cover-half') m.box(x + 0.08, g, y + 0.2, x + 0.92, g + 0.6, y + 0.8, [0.58, 0.51, 0.34]);
        else if (t.type === 'cover-34') m.lathe(x + 0.5, g, y + 0.5, [[0.36, 0], [0.3, 2], [0, 2]], [0.52, 0.44, 0.30]);
        else if (t.type === 'difficult') {
          for (const [ox, oy, s] of [[0.25, 0.3, 0.13], [0.68, 0.62, 0.17], [0.7, 0.2, 0.1]]) {
            m.lathe(x + ox, g, y + oy, [[s, 0], [s * 0.6, s], [0, s * 1.2]], [0.40, 0.33, 0.2], 1, 5);
          }
        }
      }
    }
    return m;
  }

  // ─────────── Viewer ───────────
  function create(host, map) {
    host.innerHTML = '';
    const wrap = document.createElement('div');
    wrap.className = 'board3d';
    const canvas = document.createElement('canvas'), ink = document.createElement('canvas');
    canvas.className = 'board3d-gl'; ink.className = 'board3d-ink';
    canvas.tabIndex = 0;
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', '3D battlefield. Arrow keys turn and tilt, plus and minus zoom.');
    wrap.append(canvas, ink);
    host.appendChild(wrap);

    const gl = canvas.getContext('webgl2', { antialias: true, alpha: false, preserveDrawingBuffer: true });
    if (!gl) { host.innerHTML = ''; return null; }
    const ctx = ink.getContext('2d');
    const program = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, VERT], [gl.FRAGMENT_SHADER, FRAG]]) {
      const s = gl.createShader(type);
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      gl.attachShader(program, s);
    }
    gl.linkProgram(program);
    gl.useProgram(program);
    const uView = gl.getUniformLocation(program, 'view');
    gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

    const makeBatch = () => {
      const vao = gl.createVertexArray(), buf = gl.createBuffer();
      gl.bindVertexArray(vao); gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      let off = 0;
      [3, 3, 4, 2].forEach((n, i) => { gl.enableVertexAttribArray(i); gl.vertexAttribPointer(i, n, gl.FLOAT, false, 48, off); off += n * 4; });
      return { vao, buf, count: 0 };
    };
    const fill = (b, mesh, usage) => {
      gl.bindBuffer(gl.ARRAY_BUFFER, b.buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(mesh.v), usage);
      b.count = mesh.v.length / 12;
    };
    const paint = b => { if (b.count) { gl.bindVertexArray(b.vao); gl.drawArrays(gl.TRIANGLES, 0, b.count); } };
    const ground = makeBatch(), solid = makeBatch(), glass = makeBatch();

    const cam = {};
    let state = { combatants: [] }, event = null, pos = new Map(), dead = false;
    let anim = null, frame = 0, view = null, size = { w: 0, h: 0, dpr: 1 };

    // Far enough back for the whole map, whatever the shape of the window.
    let framed = true;                 // until the user moves the camera
    const frameDist = () => (Math.hypot(map.width, map.height) * 1.2 + 2) / Math.min(1, size.w / size.h);
    function resetView() {
      cam.yaw = 0.6; cam.pitch = 0.85;
      framed = true;
      fit();
      cam.dist = frameDist();
      cam.x = map.width / 2; cam.z = map.height / 2;
      let sum = 0;
      for (let y = 0; y < map.height; y++) for (let x = 0; x < map.width; x++) sum += groundAt(map, x, y);
      cam.y = sum / (map.width * map.height);
      draw();
    }
    function setMap(next) { map = next; fill(ground, terrainMesh(map), gl.STATIC_DRAW); }

    // ── Creatures ──
    const middle = c => { const p = pos.get(c.id) || c, n = c.sizeCells || 1; return [p.x + n / 2, (p.z || 0) + n * 0.45, p.y + n / 2]; };
    function groundUnder(p, n) {
      let g = -Infinity;
      for (let dy = 0; dy < n; dy++) for (let dx = 0; dx < n; dx++) {
        g = Math.max(g, groundAt(map, Math.min(map.width - 1, Math.round(p.x) + dx), Math.min(map.height - 1, Math.round(p.y) + dy)));
      }
      return g;
    }
    function drawCreature(c, opaque, clear) {
      const p = pos.get(c.id) || c, n = c.sizeCells || 1, z = p.z || 0;
      const x = p.x + n / 2, y = p.y + n / 2;
      const out = c.dead || c.downed;
      const col = out ? [0.42, 0.44, 0.47] : c.side === 'pc' ? hexToRgb(c.color || '#7ec5c5') : [0.80, 0.27, 0.25];
      const rim = c.side === 'pc' ? [0.95, 0.93, 0.86] : [0.24, 0.10, 0.10];
      const acting = event && (event.who === c.id || event.source === c.id || event.actor === c.name || event.attacker === c.id);
      opaque.lathe(x, z + 0.02, y, [[0.46 * n, 0], [0.46 * n, 0.07], [0.40 * n, 0.09], [0, 0.09]], acting && !out ? [1, 0.82, 0.35] : rim, 1, 20);
      if (out) {                                   // lying where it fell
        opaque.lathe(x, z + 0.1, y, [[0.33 * n, 0], [0.26 * n, 0.1 * n], [0, 0.12 * n]], col, 1);
        return;
      }
      const lying = c.conditions && c.conditions.has('prone') ? 0.45 : 1;
      opaque.lathe(x, z + 0.1, y, [[0.31 * n, 0], [0.27 * n, 0.22 * n * lying], [0.15 * n, 0.55 * n * lying], [0, 0.57 * n * lying]], col, 1);
      opaque.ball(x, z + 0.1 + 0.64 * n * lying, y, 0.17 * n, shade(col, 1.15), 1);
      const g = groundUnder(p, n), up = z - g;
      if (up > 0.05) {
        if (c.flySpeed > 0) {                      // wings
          for (const s of [-1, 1]) {
            const root = [x, z + 0.42 * n, y], tip = [x + s * 0.72 * n, z + 0.72 * n, y - 0.12 * n], back = [x + s * 0.42 * n, z + 0.34 * n, y + 0.34 * n];
            for (const k of [root, tip, back]) opaque.vert(k, [0, 1, 0], shade(col, 0.85), 1, NO_UV, NO_UV);
          }
        }
        clear.lathe(x, g + 0.03, y, [[0.4 * n, 0], [0, 0]], [0, 0, 0], 0.4, 20);
        clear.beam([x, g, y], [x, z, y], 0.03, 0.03, [0.9, 0.95, 1], 0.55, 4);
      }
    }

    // ── What the current event looks like ──
    const byName = n => state.combatants.find(c => c.name === n) || null;
    const byId = id => state.combatants.find(c => c.id === id) || null;
    function drawEvent(clear, t) {
      const e = event;
      if (!e) return;
      if (e.type === 'move' && e.path) {
        const c = byId(e.who), n = (c && c.sizeCells) || 1;
        const dots = [e.from, ...e.path].map(p => [p.x + n / 2, (p.z || 0) + 0.12, p.y + n / 2]);
        for (let i = 0; i + 1 < dots.length; i++) clear.beam(dots[i], dots[i + 1], 0.05, 0.05, [0.5, 0.85, 0.85], 0.8, 4);
      }
      const from = e.type === 'opportunity-attack' ? byId(e.attacker) : byName(e.actor);
      const to = e.type === 'opportunity-attack' ? byId(e.target) : byName(e.target);
      if (['attack', 'opportunity-attack', 'save', 'heal'].includes(e.type) && from && to && from !== to) {
        const good = e.type === 'heal', hit = e.type === 'save' ? !e.passed : e.hit;
        const p = middle(from), q = middle(to), k = Math.min(1, t * 1.6);
        clear.beam(p, p.map((v, i) => v + (q[i] - v) * k), 0.035, 0.07, good ? [0.45, 0.9, 0.55] : hit ? [1, 0.6, 0.2] : [0.75, 0.78, 0.8], hit || good ? 0.95 : 0.55, 5);
      }
      if (e.type === 'aoe') drawArea(e, clear, Math.min(1, 0.35 + t));
    }
    function drawArea(e, clear, k) {
      const col = [0.88, 0.45, 0.95], c = e.center || {}, z = c.z || 0, s = e.size || 1;
      for (const q of (e.cellsCovered || [])) {
        if (q.x < 0 || q.y < 0 || q.x >= map.width || q.y >= map.height) continue;
        const g = groundAt(map, q.x, q.y) + 0.03;
        clear.quad([q.x, g, q.y], [q.x + 1, g, q.y], [q.x + 1, g, q.y + 1], [q.x, g, q.y + 1], [0, 0, 0], col, 0.32);
      }
      const body = e.from || { x: c.x, y: c.y, z, sizeCells: 1 }, n = body.sizeCells || 1;
      const o = [body.x + n / 2, (body.z || 0) + n / 2, body.y + n / 2];
      if (e.shape === 'cone' || e.shape === 'line') {
        const d = e.direction || { dx: 1, dy: 0 }, u = norm([d.dx, d.dz || 0, d.dy]);
        const skip = (n / 2) / Math.max(Math.abs(u[0]), Math.abs(u[1]), Math.abs(u[2]));
        const p = o.map((v, i) => v + u[i] * skip), q = o.map((v, i) => v + u[i] * (skip + s * k));
        if (e.shape === 'cone') clear.beam(p, q, 0.05, s * k / 2, col, 0.3, 20);
        else clear.beam(p, q, (e.width || 1) / 2, (e.width || 1) / 2, col, 0.4, 8);
      } else if (e.shape === 'cube') clear.box(c.x, z, c.y, c.x + s, z + s * k, c.y + s, col, 0.22);
      else if (e.shape === 'cylinder') clear.lathe(c.x + 0.5, z, c.y + 0.5, [[s + 0.5, 0], [s + 0.5, (e.height || 8) * k]], col, 0.24, 28);
      else if (e.shape === 'emanation') clear.ball(o[0], o[1], o[2], (s + n / 2) * k, col, 0.2, 10);
      else clear.ball(c.x + 0.5, z + 0.5, c.y + 0.5, (s + 0.5) * k, col, 0.24, 10);
    }

    // ── Labels ──
    function project(p) {
      const v = view;
      const w = v[3] * p[0] + v[7] * p[1] + v[11] * p[2] + v[15];
      if (w <= 0.1) return null;
      return { x: ((v[0] * p[0] + v[4] * p[1] + v[8] * p[2] + v[12]) / w + 1) / 2 * size.w,
               y: (1 - (v[1] * p[0] + v[5] * p[1] + v[9] * p[2] + v[13]) / w) / 2 * size.h, w };
    }
    function drawLabels(t) {
      ctx.setTransform(size.dpr, 0, 0, size.dpr, 0, 0);
      ctx.clearRect(0, 0, size.w, size.h);
      ctx.textAlign = 'center';
      const tags = state.combatants.map(c => {
        const p = pos.get(c.id) || c, n = c.sizeCells || 1;
        return { c, n, at: project([p.x + n / 2, (p.z || 0) + (c.dead || c.downed ? 0.35 : 0.98) * n, p.y + n / 2]), z: p.z || 0, g: groundUnder(p, n) };
      }).filter(l => l.at).sort((a, b) => b.at.w - a.at.w);
      for (const { c, at, z, g } of tags) {
        const out = c.dead || c.downed;
        ctx.globalAlpha = out ? 0.55 : 1;
        const y = at.y - 6;
        if (!c.dead) {
          const w = 34, f = c.maxHp ? Math.max(0, Math.min(1, c.hp / c.maxHp)) : 1;
          ctx.fillStyle = 'rgba(8,12,15,0.8)'; ctx.fillRect(at.x - w / 2 - 1, y - 1, w + 2, 6);
          ctx.fillStyle = f > 0.5 ? '#6dd58c' : f > 0.25 ? '#e0b04a' : '#e07070'; ctx.fillRect(at.x - w / 2, y, w * f, 4);
        }
        const up = Math.round(z - g);
        const states = c.conditions && c.conditions.size ? ' · ' + [...c.conditions].join(', ') : '';
        label((c.name || '?') + (c.dead ? ' ✕' : c.downed ? ' (down)' : ''), at.x, y - 5, 11, out ? '#a9b4b8' : '#f3efe4');
        const note = (up > 0 && !out ? (c.flySpeed > 0 ? '' : 'climbing, ') + up * 5 + ' ft up' : '') + states;
        if (note) label(note.replace(/^ · /, ''), at.x, y - 17, 10, '#ffdd99');
      }
      ctx.globalAlpha = 1;
      // Numbers for what just happened.
      const e = event;
      if (!e) return;
      const say = (c, text, color) => {
        const p = c && project([middle(c)[0], middle(c)[1] + (c.sizeCells || 1) * 0.4, middle(c)[2]]);
        if (p) label(text, p.x + 24, p.y - 10 - 14 * Math.min(1, t), 15, color);
      };
      if (e.type === 'attack') say(byName(e.target), e.hit ? '−' + e.damageDealt + (e.crit ? '!' : '') : 'miss', e.hit ? '#ff9a5a' : '#c9d2d6');
      else if (e.type === 'opportunity-attack') say(byId(e.target), e.hit ? '−' + e.damageDealt : 'miss', e.hit ? '#ff9a5a' : '#c9d2d6');
      else if (e.type === 'aoe') for (const x of (e.targets || [])) say(byId(x.id), x.dmg ? '−' + x.dmg : 'no damage', '#e9a6ff');
      else if (e.type === 'save') say(byName(e.target), e.damageDealt ? '−' + e.damageDealt : e.passed ? 'saved' : 'failed', '#e9a6ff');
      else if (e.type === 'heal') say(byName(e.target), '+' + e.amount, '#7fe09a');
      else if (e.type === 'fall') say(byId(e.who), e.amount ? 'falls −' + e.amount : 'falls', '#ffb36b');
      else if (e.type === 'terrain-damage') say(byId(e.who), '−' + e.amount, '#ff9a5a');
    }
    function label(text, x, y, px, color) {
      ctx.font = `600 ${px}px "Crimson Text", Georgia, serif`;
      ctx.lineWidth = 3; ctx.lineJoin = 'round';
      ctx.strokeStyle = 'rgba(8,12,15,0.85)'; ctx.strokeText(text, x, y);
      ctx.fillStyle = color; ctx.fillText(text, x, y);
    }

    // ── Drawing and animation ──
    function fit() {
      const w = Math.max(1, wrap.clientWidth), h = Math.max(1, wrap.clientHeight), dpr = Math.min(2, global.devicePixelRatio || 1);
      if (w === size.w && h === size.h && dpr === size.dpr) return;
      size = { w, h, dpr };
      if (framed) cam.dist = frameDist();
      for (const c of [canvas, ink]) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
    }
    function draw() {
      if (dead) return;
      fit();
      const t = anim ? anim.t : 1;
      const cp = Math.cos(cam.pitch), eye = [cam.x + Math.sin(cam.yaw) * cp * cam.dist, cam.y + Math.sin(cam.pitch) * cam.dist, cam.z + Math.cos(cam.yaw) * cp * cam.dist];
      view = viewMatrix(eye, [cam.x, cam.y, cam.z], size.w / size.h, cam.dist * 4 + 60);
      const opaque = new Mesh(), clear = new Mesh();
      for (const c of state.combatants) drawCreature(c, opaque, clear);
      drawEvent(clear, t);
      fill(solid, opaque, gl.DYNAMIC_DRAW); fill(glass, clear, gl.DYNAMIC_DRAW);
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(0.055, 0.08, 0.095, 1);
      gl.depthMask(true); gl.disable(gl.BLEND);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.uniformMatrix4fv(uView, false, view);
      paint(ground); paint(solid);
      gl.enable(gl.BLEND); gl.depthMask(false);
      paint(glass);
      gl.depthMask(true);
      drawLabels(t);
    }
    function along(route, t) {
      const f = t * (route.length - 1), i = Math.min(route.length - 2, Math.floor(f)), k = f - i;
      const a = route[Math.max(0, i)], b = route[Math.max(0, i) + 1] || a;
      return { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k, z: (a.z || 0) + ((b.z || 0) - (a.z || 0)) * k };
    }
    function tick(now) {
      frame = 0;
      if (!anim || dead) return;
      if (anim.start == null) anim.start = now;
      anim.t = Math.min(1, (now - anim.start) / anim.ms);
      if (anim.route) pos.set(anim.id, along(anim.route, anim.t));
      if (anim.t >= 1) { anim = null; place(); }
      draw();
      if (anim) frame = requestAnimationFrame(tick);
    }
    function place() { pos = new Map(state.combatants.map(c => [c.id, { x: c.x, y: c.y, z: c.z || 0 }])); }

    // Show `next`, which is the state after `ev`. ms > 0 animates the event.
    function update(next, ev, ms) {
      state = next; event = ev || null; anim = null;
      if (frame) { cancelAnimationFrame(frame); frame = 0; }
      const before = pos;
      place();
      if (event && ms > 0) {
        const id = event.type === 'move' || event.type === 'fall' ? event.who : event.target;
        const was = before.get(id), is = pos.get(id);
        const steps = event.type === 'move' && event.path && event.path.length ? [event.from, ...event.path] : null;
        const moved = was && is && (was.x !== is.x || was.y !== is.y || was.z !== is.z);
        anim = { t: 0, ms: ms * 0.8, id, route: steps || (moved ? [was, is] : null) };
        if (anim.route) pos.set(id, along(anim.route, 0));
        frame = requestAnimationFrame(tick);
      }
      draw();
    }

    // ── Camera controls: drag to turn, shift/right-drag or two fingers to pan,
    //    wheel or pinch to zoom, arrows and +/− from the keyboard ──
    const pointers = new Map();
    let pinch = 0;
    const clampCam = () => {
      framed = false;
      cam.pitch = Math.max(0.12, Math.min(1.5, cam.pitch));
      cam.dist = Math.max(4, Math.min(220, cam.dist));
      cam.x = Math.max(0, Math.min(map.width, cam.x)); cam.z = Math.max(0, Math.min(map.height, cam.z));
    };
    const pan = (dx, dy) => {
      const k = cam.dist / Math.max(200, size.h), s = Math.sin(cam.yaw), c = Math.cos(cam.yaw);
      cam.x -= (dx * c + dy * s) * k; cam.z -= (-dx * s + dy * c) * k;
    };
    canvas.addEventListener('pointerdown', e => {
      canvas.setPointerCapture(e.pointerId); pointers.set(e.pointerId, { x: e.clientX, y: e.clientY }); pinch = 0;
    });
    canvas.addEventListener('pointermove', e => {
      const p = pointers.get(e.pointerId);
      if (!p) return;
      const dx = e.clientX - p.x, dy = e.clientY - p.y;
      p.x = e.clientX; p.y = e.clientY;
      if (pointers.size === 2) {
        const [a, b] = [...pointers.values()], gap = Math.hypot(a.x - b.x, a.y - b.y);
        if (pinch) cam.dist *= pinch / Math.max(1, gap);
        pinch = gap; pan(dx / 2, dy / 2);
      } else if (e.shiftKey || (e.buttons & 6)) pan(dx, dy);
      else { cam.yaw -= dx * 0.008; cam.pitch += dy * 0.006; }
      clampCam(); draw();
    });
    for (const n of ['pointerup', 'pointercancel']) canvas.addEventListener(n, e => { pointers.delete(e.pointerId); pinch = 0; });
    canvas.addEventListener('contextmenu', e => e.preventDefault());
    canvas.addEventListener('wheel', e => { e.preventDefault(); cam.dist *= Math.exp(e.deltaY * 0.0012); clampCam(); draw(); }, { passive: false });
    canvas.addEventListener('keydown', e => {
      const act = { ArrowLeft: () => cam.yaw -= 0.15, ArrowRight: () => cam.yaw += 0.15, ArrowUp: () => cam.pitch += 0.1, ArrowDown: () => cam.pitch -= 0.1,
                    '+': () => cam.dist *= 0.88, '=': () => cam.dist *= 0.88, '-': () => cam.dist *= 1.14 }[e.key];
      if (!act) return;
      e.preventDefault(); act(); clampCam(); draw();
    });
    const watcher = global.ResizeObserver ? new ResizeObserver(() => draw()) : null;
    if (watcher) watcher.observe(wrap);

    setMap(map); resetView();
    return {
      update, draw, resetView,
      setMap(next) { setMap(next); draw(); },
      turn(rad) { cam.yaw += rad; draw(); },
      zoom(f) { cam.dist *= f; clampCam(); draw(); },
      get camera() { return cam; },
      // Browsers cap live WebGL contexts, so hand this one back.
      destroy() {
        dead = true;
        if (frame) cancelAnimationFrame(frame);
        if (watcher) watcher.disconnect();
        const lose = gl.getExtension('WEBGL_lose_context');
        if (lose) lose.loseContext();
        host.innerHTML = '';
      },
    };
  }

  let ok = null;
  function supported() {
    if (ok == null) {
      try {
        const gl = document.createElement('canvas').getContext('webgl2');
        ok = !!gl;
        const lose = gl && gl.getExtension('WEBGL_lose_context');
        if (lose) lose.loseContext();
      } catch (e) { ok = false; }
    }
    return ok;
  }

  global.CrucibleViewer3D = { create, supported, levelColor };
})(typeof window !== 'undefined' ? window : globalThis);
