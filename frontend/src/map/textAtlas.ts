import * as THREE from "three";
import { LabelAtlasLRUCache, type AtlasCellStyle } from "./bus3dUtils";

export class TextAtlasManager {
  readonly cols: number;
  readonly rows: number;
  readonly width: number;
  readonly height: number;
  readonly cellWidth: number;
  readonly cellHeight: number;
  readonly canvas: HTMLCanvasElement;
  readonly ctx: CanvasRenderingContext2D;
  readonly texture: THREE.CanvasTexture;
  readonly cache: LabelAtlasLRUCache;
  private privateMatPool = new Map<string, THREE.MeshBasicMaterial>();
  private dirty = false;

  constructor(maxTextureSize = 4096) {
    if (maxTextureSize >= 4096) {
      this.width = 4096;
      this.height = 2048;
      this.cols = 16;
      this.rows = 32;
    } else {
      this.width = 2048;
      this.height = 2048;
      this.cols = 8;
      this.rows = 64;
    }
    this.cellWidth = Math.floor(this.width / this.cols);
    this.cellHeight = Math.floor(this.height / this.rows);
    this.cache = new LabelAtlasLRUCache(this.cols * this.rows);

    this.canvas = document.createElement("canvas");
    this.canvas.width = this.width;
    this.canvas.height = this.height;
    const ctx = this.canvas.getContext("2d");
    if (!ctx) {
      throw new Error("2D canvas context unavailable for 3D bus text atlas");
    }
    this.ctx = ctx;
    this.ctx.fillStyle = "#0b1120";
    this.ctx.fillRect(0, 0, this.width, this.height);

    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.minFilter = THREE.LinearFilter;
    this.texture.magFilter = THREE.LinearFilter;
    this.texture.generateMipmaps = false;
    this.texture.needsUpdate = true;
  }

  getCell(
    style: AtlasCellStyle,
    badgeText: string,
    mainText: string,
    lang: "en" | "kn",
  ): number {
    const cleanBadge = (badgeText || "—").trim();
    const cleanMain = (mainText || "Not available").trim();
    const key = `${style}:${lang}:${cleanBadge}|${cleanMain}`;
    const res = this.cache.acquire(key, style, cleanBadge, cleanMain);
    if (res.needsDraw) {
      this.drawCell(res.entry.cellIndex, style, cleanBadge, cleanMain);
      this.dirty = true;
    }
    return res.entry.cellIndex;
  }

  flushIfDirty(): void {
    if (this.dirty) {
      this.texture.needsUpdate = true;
      this.dirty = false;
    }
  }

  private drawCell(
    cellIndex: number,
    style: AtlasCellStyle,
    badge: string,
    mainText: string,
  ): void {
    const col = cellIndex % this.cols;
    const row = Math.floor(cellIndex / this.cols);
    const x = col * this.cellWidth;
    const y = row * this.cellHeight;
    const w = this.cellWidth;
    const h = this.cellHeight;
    const ctx = this.ctx;

    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.clip();

    if (style === "plate") {
      // Clean high-contrast Indian HSRP / commercial plate styling
      ctx.fillStyle = "#fef9c3";
      ctx.fillRect(x, y, w, h);
      ctx.strokeStyle = "#0f172a";
      ctx.lineWidth = Math.max(2, h * 0.08);
      ctx.strokeRect(x + 2, y + 2, w - 4, h - 4);

      const stripeW = Math.round(w * 0.11);
      ctx.fillStyle = "#1d4ed8";
      ctx.fillRect(x + 3, y + 3, stripeW, h - 6);
      ctx.fillStyle = "#ffffff";
      ctx.font = `700 ${Math.round(h * 0.34)}px system-ui, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("IND", x + 3 + stripeW / 2, y + h * 0.56);

      ctx.fillStyle = "#0f172a";
      const textAreaX = x + stripeW + 8;
      const textAreaW = w - stripeW - 14;
      let fontSize = Math.round(h * 0.62);
      ctx.font = `800 ${fontSize}px ui-monospace, "Consolas", monospace`;
      while (fontSize > 12 && ctx.measureText(mainText).width > textAreaW) {
        fontSize -= 2;
        ctx.font = `800 ${fontSize}px ui-monospace, "Consolas", monospace`;
      }
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(mainText, textAreaX + textAreaW / 2, y + h * 0.54, textAreaW);
      ctx.restore();
      return;
    }

    // LED Board ("board" or "rear")
    ctx.fillStyle = "#0b1120";
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = "#334155";
    ctx.lineWidth = 2;
    ctx.strokeRect(x + 1, y + 1, w - 2, h - 2);

    if (style === "rear") {
      // Route number centered prominently + small sub-destination
      let rSize = Math.round(h * 0.56);
      ctx.font = `800 ${rSize}px "Noto Sans Kannada", "Tunga", system-ui, sans-serif`;
      const maxW = w - 16;
      while (rSize > 12 && ctx.measureText(badge).width > maxW) {
        rSize -= 2;
        ctx.font = `800 ${rSize}px "Noto Sans Kannada", "Tunga", system-ui, sans-serif`;
      }
      ctx.fillStyle = "#fbbf24";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      if (mainText && mainText !== "Not available" && h >= 44) {
        ctx.fillText(badge, x + w / 2, y + h * 0.36, maxW);
        ctx.fillStyle = "#cbd5e1";
        ctx.font = `600 ${Math.max(11, Math.round(h * 0.28))}px "Noto Sans Kannada", "Tunga", system-ui, sans-serif`;
        ctx.fillText(this.fitText(mainText, maxW), x + w / 2, y + h * 0.76, maxW);
      } else {
        ctx.fillText(badge, x + w / 2, y + h * 0.52, maxW);
      }
      ctx.restore();
      return;
    }

    // "board": front + side destination boards (Amber route badge + Destination)
    const badgeFont = Math.round(h * 0.52);
    ctx.font = `800 ${badgeFont}px system-ui, sans-serif`;
    const badgeMeasured = Math.min(w * 0.42, ctx.measureText(badge).width + 18);
    const badgeW = Math.max(Math.round(w * 0.22), Math.round(badgeMeasured));
    ctx.fillStyle = "#fbbf24";
    ctx.fillRect(x + 4, y + 4, badgeW, h - 8);

    ctx.fillStyle = "#0f172a";
    let bSize = Math.round(h * 0.48);
    ctx.font = `800 ${bSize}px system-ui, sans-serif`;
    while (bSize > 11 && ctx.measureText(badge).width > badgeW - 8) {
      bSize -= 2;
      ctx.font = `800 ${bSize}px system-ui, sans-serif`;
    }
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(badge, x + 4 + badgeW / 2, y + h * 0.53, badgeW - 6);

    // Destination text to the right
    const destX = x + badgeW + 10;
    const destW = w - badgeW - 14;
    ctx.fillStyle = "#f8fafc";
    const dSize = Math.max(12, Math.round(h * 0.46));
    ctx.font = `700 ${dSize}px "Noto Sans Kannada", "Tunga", system-ui, sans-serif`;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(this.fitText(mainText, destW), destX, y + h * 0.53, destW);

    ctx.restore();
  }

  private fitText(text: string, maxWidth: number): string {
    const ctx = this.ctx;
    if (ctx.measureText(text).width <= maxWidth) return text;
    let lo = 0;
    let hi = text.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      const cand = text.slice(0, mid) + "…";
      if (ctx.measureText(cand).width <= maxWidth) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    return lo <= 0 ? "…" : text.slice(0, lo) + "…";
  }

  createInstancedAtlasMaterial(): THREE.MeshBasicMaterial {
    const mat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      map: this.texture,
      side: THREE.DoubleSide,
      depthTest: true,
      depthWrite: true,
    });
    const cols = this.cols;
    const rows = this.rows;
    mat.customProgramCacheKey = () => `bmtc-atlas-${cols}x${rows}`;
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uAtlasCols = { value: cols };
      shader.uniforms.uAtlasRows = { value: rows };

      shader.vertexShader = shader.vertexShader
        .replace(
          "#include <common>",
          `#include <common>
attribute float aCellIndex;
uniform float uAtlasCols;
uniform float uAtlasRows;
varying float vCellIndex;`,
        )
        .replace(
          "#include <uv_vertex>",
          `#include <uv_vertex>
vCellIndex = aCellIndex;
#ifdef USE_MAP
if (aCellIndex >= 0.0) {
  float col = mod(aCellIndex, uAtlasCols);
  float rowFromTop = floor(aCellIndex / uAtlasCols);
  float insetU = 0.004;
  float insetV = 0.02;
  vec2 clampedUv = clamp(MAP_UV, vec2(0.0), vec2(1.0));
  float u = (col + mix(insetU, 1.0 - insetU, clampedUv.x)) / uAtlasCols;
  float v = 1.0 - (rowFromTop + mix(insetV, 1.0 - insetV, 1.0 - clampedUv.y)) / uAtlasRows;
  vMapUv = vec2(u, v);
}
#endif`,
        );

      shader.fragmentShader = shader.fragmentShader
        .replace(
          "#include <common>",
          `#include <common>
varying float vCellIndex;`,
        )
        .replace(
          "#include <map_fragment>",
          `if (vCellIndex < 0.0) {
  diffuseColor = vec4(0.07, 0.08, 0.11, 1.0);
} else {
  #ifdef USE_MAP
  vec4 sampledDiffuseColor = texture2D( map, vMapUv );
  diffuseColor = vec4(sampledDiffuseColor.rgb, sampledDiffuseColor.a);
  #endif
}`,
        );
    };
    return mat;
  }

  getPrivateAtlasMaterial(
    cellIndex: number,
    kind: "board" | "plate",
  ): THREE.MeshBasicMaterial {
    const key = `${kind}:${cellIndex}`;
    const existing = this.privateMatPool.get(key);
    if (existing) return existing;

    const col = cellIndex % this.cols;
    const row = Math.floor(cellIndex / this.cols);
    const tex = this.texture.clone();
    tex.repeat.set(1 / this.cols, 1 / this.rows);
    tex.offset.set(col / this.cols, 1 - (row + 1) / this.rows);
    tex.needsUpdate = true;

    const mat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      map: tex,
      side: THREE.DoubleSide,
    });
    if (this.privateMatPool.size > 400) {
      for (const [k, m] of this.privateMatPool.entries()) {
        m.map?.dispose();
        m.dispose();
        this.privateMatPool.delete(k);
        if (this.privateMatPool.size <= 320) break;
      }
    }
    this.privateMatPool.set(key, mat);
    return mat;
  }

  dispose(): void {
    for (const m of this.privateMatPool.values()) {
      m.map?.dispose();
      m.dispose();
    }
    this.privateMatPool.clear();
    this.cache.clear();
    this.texture.dispose();
  }
}
