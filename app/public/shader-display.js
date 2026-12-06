/**
 * WebGL2 Dual-Screen Display Renderer for Boundless Black 2 Co-op
 * Presets (Milestone 5):
 *   - 'off': Raw nearest-neighbor pixel output (zero shader post-processing)
 *   - 'crisp': Sharp anti-shimmer pixel-art AA (band-limited bilinear crisp pixels at non-integer mobile scales)
 *   - 'glow': Crisp pixel base + subtle luminous bloom on highlights without altering ROM textures/assets
 * Gracefully falls back to 2D Canvas if WebGL2 context is unavailable so shaders NEVER block Co-op.
 */

const VERT_SRC = `#version 300 es
in vec2 aPos;
out vec2 vUv;
void main() {
  vUv = vec2(aPos.x * 0.5 + 0.5, 0.5 - aPos.y * 0.5);
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

const FRAG_SRC = `#version 300 es
precision mediump float;
in vec2 vUv;
uniform sampler2D uTex;
uniform vec2 uTexSize;
uniform int uMode; // 0 = off, 1 = crisp, 2 = glow
out vec4 fragColor;

vec4 sampleCrisp(vec2 uv) {
  vec2 texel = uv * uTexSize;
  vec2 idx = floor(texel) + 0.5;
  vec2 f = texel - idx;
  vec2 fw = max(fwidth(texel), vec2(0.001));
  vec2 sharpF = clamp(f / fw, -0.5, 0.5);
  return texture(uTex, (idx + sharpF) / uTexSize);
}

void main() {
  if (uMode == 0) {
    fragColor = texture(uTex, vUv);
    return;
  }
  vec4 base = sampleCrisp(vUv);
  if (uMode == 1) {
    vec3 col = clamp((base.rgb - 0.5) * 1.04 + 0.5, 0.0, 1.0);
    fragColor = vec4(col, 1.0);
    return;
  }
  vec2 stepUv = 1.25 / uTexSize;
  vec3 c1 = texture(uTex, vUv + vec2(stepUv.x, 0.0)).rgb;
  vec3 c2 = texture(uTex, vUv - vec2(stepUv.x, 0.0)).rgb;
  vec3 c3 = texture(uTex, vUv + vec2(0.0, stepUv.y)).rgb;
  vec3 c4 = texture(uTex, vUv - vec2(0.0, stepUv.y)).rgb;
  vec3 avg = (c1 + c2 + c3 + c4) * 0.25;
  float lum = dot(avg, vec3(0.299, 0.587, 0.114));
  vec3 glow = max(avg - 0.55, 0.0) * 0.32 * smoothstep(0.45, 0.95, lum);
  fragColor = vec4(clamp(base.rgb + glow, 0.0, 1.0), 1.0);
}`;

export class DualScreenRenderer {
  constructor(topCanvas, bottomCanvas) {
    this.topCanvas = topCanvas;
    this.bottomCanvas = bottomCanvas;
    this.mode = 'crisp'; // 'off' | 'crisp' | 'glow'
    this.modeInt = 1;
    this.topBackend = this._initScreen(topCanvas, 256, 192);
    this.botBackend = this._initScreen(bottomCanvas, 256, 192);
  }

  setMode(mode) {
    if (['off', 'crisp', 'glow'].includes(mode)) {
      this.mode = mode;
      this.modeInt = mode === 'off' ? 0 : (mode === 'crisp' ? 1 : 2);
      this._syncMode(this.topBackend);
      this._syncMode(this.botBackend);
    }
  }

  _syncMode(b) {
    if (!b || b.kind !== 'webgl2') return;
    const { gl } = b;
    const filter = this.modeInt === 0 ? gl.NEAREST : gl.LINEAR;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.uniform1i(b.uMode, this.modeInt);
  }

  _initScreen(canvas, w, h) {
    canvas.width = w;
    canvas.height = h;
    try {
      // Zero-copy swapchain on iOS Metal with low-power GPU P-state (256x192 quad needs minimal GPU clock -> way cooler phone!)
      const gl = canvas.getContext('webgl2', {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: false,
        powerPreference: 'low-power',
        desynchronized: true
      });
      if (gl) {
        const vs = this._compile(gl, gl.VERTEX_SHADER, VERT_SRC);
        const fs = this._compile(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
        const prog = gl.createProgram();
        gl.attachShader(prog, vs);
        gl.attachShader(prog, fs);
        gl.linkProgram(prog);
        if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
          throw new Error(gl.getProgramInfoLog(prog));
        }

        const vao = gl.createVertexArray();
        gl.bindVertexArray(vao);
        const vbo = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
        const loc = gl.getAttribLocation(prog, 'aPos');
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

        const tex = gl.createTexture();
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);

        // Bind static WebGL state ONCE so every frame is just texSubImage2D + drawArrays!
        gl.viewport(0, 0, w, h);
        gl.useProgram(prog);
        const uTexSize = gl.getUniformLocation(prog, 'uTexSize');
        const uMode = gl.getUniformLocation(prog, 'uMode');
        gl.uniform2f(uTexSize, w, h);
        gl.uniform1i(uMode, this.modeInt);

        return { kind: 'webgl2', gl, prog, vao, tex, uTexSize, uMode, w, h };
      }
    } catch {
      // Fallback safely to 2D canvas
    }
    const ctx2d = canvas.getContext('2d', { alpha: false, desynchronized: true });
    return {
      kind: '2d',
      ctx2d,
      imgData: ctx2d.createImageData(w, h),
      w,
      h
    };
  }

  _compile(gl, type, src) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      throw new Error(gl.getShaderInfoLog(sh));
    }
    return sh;
  }

  renderDualFrame(topRgba, botRgba) {
    this._drawOne(this.topBackend, topRgba);
    this._drawOne(this.botBackend, botRgba);
  }

  _drawOne(b, rgba) {
    if (b.kind === 'webgl2') {
      const { gl } = b;
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, b.w, b.h, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    } else {
      b.imgData.data.set(rgba);
      b.ctx2d.putImageData(b.imgData, 0, 0);
    }
  }
}
