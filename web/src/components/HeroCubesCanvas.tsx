"use client";

import React, { useEffect, useRef } from "react";

const BUCKETS = 16;

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

// Precomputed fill colors per quantized k bucket [face0, face1, face2]
const LIGHT_FILLS: [string, string, string][] = Array.from({ length: BUCKETS }, (_, b) => {
  const k = b / (BUCKETS - 1);
  return [
    `rgba(255, 255, 255, ${lerp(0.75, 0.95, k)})`,
    `rgba(0, 0, 0, ${lerp(0.02, 0.045, k)})`,
    `rgba(0, 0, 0, ${lerp(0.008, 0.02, k)})`,
  ];
});

const DARK_FILLS: [string, string, string][] = Array.from({ length: BUCKETS }, (_, b) => {
  const k = b / (BUCKETS - 1);
  const baseAlpha = 0.02;
  return [
    `rgba(239,234,217,${lerp(baseAlpha, baseAlpha * 3.2, k)})`,
    `rgba(239,234,217,${lerp(baseAlpha * 3.2, baseAlpha, k)})`,
    `rgba(239,234,217,${baseAlpha * 1.8 + baseAlpha * k})`,
  ];
});

// Screenpipe geometric constants
const H_SPACING = 34 * Math.sqrt(3); // Column horizontal spacing (~58.89px)
const VERTICES = [0, 1, 2, 3, 4, 5].map((e) => {
  const rad = (Math.PI / 180) * (60 * e - 90);
  return [34 * Math.cos(rad), 34 * Math.sin(rad)] as const;
});
// 3 isometric rhombus faces per cube (-1 represents the cube center)
const FACES = [
  [0, 1, -1, 5],
  [1, 2, 3, -1],
  [5, -1, 3, 4],
] as const;
// Flat [x0, y0, x1, y1, x2, y2, x3, y3] offsets per face
const FACE_OFFSETS = FACES.map((face) => {
  const coords = new Float64Array(8);
  for (let pt = 0; pt < 4; pt++) {
    const idx = face[pt];
    coords[pt * 2] = idx < 0 ? 0 : VERTICES[idx][0];
    coords[pt * 2 + 1] = idx < 0 ? 0 : VERTICES[idx][1];
  }
  return coords;
});

/**
 * Screenpipe Authentic Isometric Cube Tessellation Canvas
 * Directly ported from the user's Multi-Agent project.
 * Renders the 3D isometric tumbling-cube / rhombic geometric grid with
 * kinetic ambient waves and interactive pointer ripple reactions.
 */
interface HeroCubesCanvasProps {
  isDark?: boolean;
}

export function HeroCubesCanvas({ isDark: isDarkProp }: HeroCubesCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const isDarkPropRef = useRef<boolean | undefined>(isDarkProp);
  const isDarkRef = useRef<boolean>(isDarkProp ?? false);
  const syncThemeRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const strokeCanvas = document.createElement("canvas");
    const strokeCtx = strokeCanvas.getContext("2d");

    const lightBgGradient = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    lightBgGradient.addColorStop(0, "#FAFBFB");
    lightBgGradient.addColorStop(0.5, "#F5F5F0");
    lightBgGradient.addColorStop(1, "#ECECE6");

    let width = 0;
    let height = 0;
    let dpr = 1;
    let animId = 0;
    let canvasLeft = 0;
    let canvasTop = 0;

    if (isDarkPropRef.current === undefined) {
      isDarkRef.current = document.documentElement.classList.contains("dark");
    } else {
      isDarkRef.current = isDarkPropRef.current;
    }
    let isInView = true;

    // Precomputed grid geometry & per-bucket scratch buffers (resized on resize)
    let cubeCount = 0;
    let cubeX = new Float32Array(0);
    let cubeY = new Float32Array(0);
    let cubeDistCenter = new Float32Array(0);
    let bucketX: Float32Array[] = Array.from({ length: BUCKETS }, () => new Float32Array(0));
    let bucketY: Float32Array[] = Array.from({ length: BUCKETS }, () => new Float32Array(0));
    const bucketCounts = new Int32Array(BUCKETS);

    let time = 0;
    let lastTimestamp = 0;
    let mouseX = 0;
    let mouseY = 0;
    let curX = 0;
    let curY = 0;
    let hasMouse = false;

    const rebuildStrokeCanvas = () => {
      if (!strokeCtx || width <= 0 || height <= 0) return;
      strokeCtx.clearRect(0, 0, width, height);
      strokeCtx.lineWidth = 0.75;
      const maxDim = 0.85 * Math.max(width, height);

      for (let i = 0; i < cubeCount; i++) {
        const x = cubeX[i];
        const y = cubeY[i];
        const yDist = clamp01(1 - cubeDistCenter[i] / maxDim);
        strokeCtx.strokeStyle = isDarkRef.current
          ? `rgba(239,234,217,${0.08 + 0.04 * yDist})`
          : `rgba(0, 0, 0, ${0.065 + 0.035 * yDist})`;

        strokeCtx.beginPath();
        for (let f = 0; f < 3; f++) {
          const fo = FACE_OFFSETS[f];
          strokeCtx.moveTo(x + fo[0], y + fo[1]);
          strokeCtx.lineTo(x + fo[2], y + fo[3]);
          strokeCtx.lineTo(x + fo[4], y + fo[5]);
          strokeCtx.lineTo(x + fo[6], y + fo[7]);
          strokeCtx.closePath();
        }
        strokeCtx.stroke();
      }
    };

    const updateCanvasRect = () => {
      const rect = canvas.getBoundingClientRect();
      canvasLeft = rect.left;
      canvasTop = rect.top;
    };

    const resize = () => {
      dpr = Math.min(2, window.devicePixelRatio || 1);
      const rect = canvas.getBoundingClientRect();
      canvasLeft = rect.left;
      canvasTop = rect.top;
      width = rect.width;
      height = rect.height;

      const pixelW = Math.max(1, Math.round(width * dpr));
      const pixelH = Math.max(1, Math.round(height * dpr));
      canvas.width = pixelW;
      canvas.height = pixelH;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      strokeCanvas.width = pixelW;
      strokeCanvas.height = pixelH;
      strokeCtx?.setTransform(dpr, 0, 0, dpr, 0, 0);

      if (width <= 0 || height <= 0) {
        cubeCount = 0;
        return;
      }

      const cols = Math.ceil(width / H_SPACING) + 2;
      const rows = Math.ceil(height / 51) + 2;
      const total = (rows + 1) * (cols + 1);
      cubeCount = total;

      cubeX = new Float32Array(total);
      cubeY = new Float32Array(total);
      cubeDistCenter = new Float32Array(total);
      bucketX = Array.from({ length: BUCKETS }, () => new Float32Array(total));
      bucketY = Array.from({ length: BUCKETS }, () => new Float32Array(total));

      const centerX = 0.5 * width;
      const centerY = 0.44 * height;
      let idx = 0;
      for (let r = -1; r < rows; r++) {
        const y = 51 * r;
        const xOffset = r & 1 ? H_SPACING / 2 : 0;
        for (let c = -1; c < cols; c++) {
          const x = c * H_SPACING + xOffset;
          const dx = x - centerX;
          const dy = y - centerY;
          cubeX[idx] = x;
          cubeY[idx] = y;
          cubeDistCenter[idx] = Math.sqrt(dx * dx + dy * dy);
          idx++;
        }
      }

      rebuildStrokeCanvas();
    };

    const onPointerMove = (e: PointerEvent) => {
      mouseX = e.clientX - canvasLeft;
      mouseY = e.clientY - canvasTop;
      hasMouse = true;
    };
    window.addEventListener("pointermove", onPointerMove, { passive: true });
    window.addEventListener("scroll", updateCanvasRect, { passive: true });

    const render = (dt = 0) => {
      if (width <= 0 || height <= 0) return;
      if (!isDarkRef.current) {
        // Paint Light Mode studio radial background directly onto the canvas so
        // semi-transparent cube faces never composite over a stale dark backdrop.
        ctx.save();
        ctx.translate(0.5 * width, 0.38 * height);
        ctx.scale(0.95 * width, 0.8 * height);
        ctx.fillStyle = lightBgGradient;
        ctx.fillRect(-1, -1, 2, 2);
        ctx.restore();
      } else {
        ctx.clearRect(0, 0, width, height);
      }

      if (!hasMouse) {
        curX = 0.5 * width;
        curY = 0.44 * height;
      } else {
        const follow = dt > 0 ? 1 - Math.pow(1 - 0.08, dt * 60) : 0.08;
        curX += (mouseX - curX) * follow;
        curY += (mouseY - curY) * follow;
      }

      bucketCounts.fill(0);

      const waveTime = time * 1.5;
      const pointerTime = time * 3.2;

      for (let i = 0; i < cubeCount; i++) {
        const x = cubeX[i];
        const y = cubeY[i];

        // Kinetic ambient wave + interactive pointer ripple
        const wave = Math.sin(waveTime - 0.012 * cubeDistCenter[i]);
        let pointerWave = 0;
        if (hasMouse) {
          const dx = x - curX;
          const dy = y - curY;
          const distSq = dx * dx + dy * dy;
          if (distSq < 176400) {
            const distPointer = Math.sqrt(distSq);
            pointerWave =
              Math.sin(pointerTime - 0.025 * distPointer) * (1 - distPointer / 420);
          }
        }
        const k = clamp01((wave + pointerWave * 0.8 + 1) / 2);
        const b = (k * (BUCKETS - 1) + 0.5) | 0;
        const pos = bucketCounts[b]++;
        bucketX[b][pos] = x;
        bucketY[b][pos] = y;
      }

      const fills = isDarkRef.current ? DARK_FILLS : LIGHT_FILLS;

      // Batch fill calls per quantized k bucket and face
      for (let b = 0; b < BUCKETS; b++) {
        const count = bucketCounts[b];
        if (count === 0) continue;
        const bx = bucketX[b];
        const by = bucketY[b];
        const bucketFills = fills[b];

        for (let f = 0; f < 3; f++) {
          const fo = FACE_OFFSETS[f];
          ctx.beginPath();
          for (let i = 0; i < count; i++) {
            const x = bx[i];
            const y = by[i];
            ctx.moveTo(x + fo[0], y + fo[1]);
            ctx.lineTo(x + fo[2], y + fo[3]);
            ctx.lineTo(x + fo[4], y + fo[5]);
            ctx.lineTo(x + fo[6], y + fo[7]);
            ctx.closePath();
          }
          ctx.fillStyle = bucketFills[f];
          ctx.fill();
        }
      }

      // Composite pre-rendered static isometric grid strokes in a single drawImage call
      ctx.drawImage(strokeCanvas, 0, 0, width, height);
    };

    syncThemeRef.current = () => {
      rebuildStrokeCanvas();
      render(0);
    };

    let observer: MutationObserver | null = null;
    if (isDarkPropRef.current === undefined) {
      const updateColors = () => {
        isDarkRef.current = document.documentElement.classList.contains("dark");
        rebuildStrokeCanvas();
        render(0);
      };

      observer = new MutationObserver(updateColors);
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["class"],
      });
    }

    const handleResize = () => {
      resize();
      render(0);
    };

    resize();
    render(0);
    window.addEventListener("resize", handleResize);

    const prefersReducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    const loop = (now: number) => {
      if (document.hidden || !isInView || prefersReducedMotion) {
        animId = 0;
        return;
      }
      if (lastTimestamp === 0) {
        lastTimestamp = now;
      }
      const dt = Math.min((now - lastTimestamp) / 1000, 0.05);
      lastTimestamp = now;
      time += dt * 1.08;
      render(dt);
      animId = requestAnimationFrame(loop);
    };

    const startLoop = () => {
      if (animId !== 0 || document.hidden || !isInView || prefersReducedMotion) {
        return;
      }
      lastTimestamp = 0;
      animId = requestAnimationFrame(loop);
    };

    const stopLoop = () => {
      if (animId !== 0) {
        cancelAnimationFrame(animId);
        animId = 0;
      }
    };

    startLoop();

    const handleVisibilityChange = () => {
      if (document.hidden) {
        stopLoop();
      } else {
        startLoop();
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);

    const intersectionObserver = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;
        isInView = entry.isIntersecting;
        if (isInView) {
          startLoop();
        } else {
          stopLoop();
        }
      },
      { threshold: 0 }
    );
    intersectionObserver.observe(canvas);

    return () => {
      syncThemeRef.current = null;
      stopLoop();
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("scroll", updateCanvasRect);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      observer?.disconnect();
      intersectionObserver.disconnect();
    };
  }, []);

  useEffect(() => {
    isDarkPropRef.current = isDarkProp;
    if (isDarkProp === undefined) return;
    isDarkRef.current = isDarkProp;
    syncThemeRef.current?.();
  }, [isDarkProp]);

  return (
    <>
      {/* 3D Isometric Tessellation Canvas */}
      <canvas
        ref={canvasRef}
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 z-0 opacity-100 dark:opacity-75"
        style={{ display: "block", width: "100%", height: "100%" }}
      />
      {/* Soft edge vignette to smoothly blend into edges */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 z-0 opacity-25 dark:opacity-60"
        style={{
          background:
            "radial-gradient(ellipse 95% 85% at 50% 38%, transparent 55%, rgba(220, 220, 216, 0.4) 100%)",
        }}
      />
    </>
  );
}
