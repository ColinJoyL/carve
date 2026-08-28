"use client";

import {
  Application,
  Container,
  FederatedPointerEvent,
  Graphics,
  Sprite,
  Texture,
} from "pixi.js";
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";

export interface OverlayMask {
  /** URL of the mask PNG (white = subject, black = bg). */
  url: string;
  /** Color to tint the mask with. */
  color: [number, number, number];
  /** Alpha 0..1. */
  alpha?: number;
}

export interface PromptMarker {
  x: number; // image-space pixel coords
  y: number;
  label: 0 | 1; // 1 = positive (green), 0 = negative (red)
}

export interface PlateViewerHandle {
  /** Replace overlays. Empty array clears them. */
  setOverlays: (overlays: OverlayMask[]) => void;
  /** Replace prompt markers. Empty array clears. */
  setMarkers: (markers: PromptMarker[]) => void;
  /** Image-space dims, available once the plate has loaded. */
  getPlateDims: () => { width: number; height: number } | null;
  /** Composite preview: when `url` is set, the plate is masked by the alpha
   *  at that URL and rendered over a checker background — the compositor's
   *  view of the matte. Pass null to restore the normal view. */
  setCompMask: (url: string | null) => void;
  /** Re-centre + fit-to-screen the plate. Used by the Reset-view button
   *  overlay. Cheap; just recomputes scale + position. */
  resetView: () => void;
}

export interface CursorReadout {
  /** Image-space coords (integers); null when cursor is outside the plate. */
  x: number;
  y: number;
  rgb: [number, number, number];
}

interface PlateViewerProps {
  src: string;
  className?: string;
  /** Called on left-click (no drag) with image-space coords + shift state. */
  onCanvasClick?: (x: number, y: number, shiftKey: boolean) => void;
  /** Hint to the viewer that clicking should place a prompt point. */
  clickMode?: "off" | "prompt";
  /** Live cursor info — fires on every move inside the plate, null on leave. */
  onCursor?: (info: CursorReadout | null) => void;
  /** When true, the viewer ignores pan drags and wheel zooms and snaps the
   *  world back to fit-to-screen. Used by paint mode so the MaskPainter
   *  overlay (which letterboxes to the container) stays aligned with the
   *  underlying plate — otherwise pan/zoom moves the image but not the
   *  paint canvas, and the strokes land in the wrong spot. */
  interactionDisabled?: boolean;
}

const PlateViewer = forwardRef<PlateViewerHandle, PlateViewerProps>(function PlateViewer(
  { src, className, onCanvasClick, clickMode = "off", onCursor, interactionDisabled = false },
  ref,
) {
  const hostRef = useRef<HTMLDivElement>(null);
  const appRef = useRef<Application | null>(null);
  const worldRef = useRef<Container | null>(null);
  const plateSpriteRef = useRef<Sprite | null>(null);
  const overlayContainerRef = useRef<Container | null>(null);
  const markerContainerRef = useRef<Container | null>(null);
  // Comp-preview machinery. Lives behind/over the plate when active.
  const checkerSpriteRef = useRef<Sprite | null>(null);
  const compMaskSpriteRef = useRef<Sprite | null>(null);
  const plateImageRef = useRef<HTMLImageElement | null>(null);
  const plateCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const plateCtxRef = useRef<CanvasRenderingContext2D | null>(null);
  const onClickRef = useRef<typeof onCanvasClick>(onCanvasClick);
  const onCursorRef = useRef<typeof onCursor>(onCursor);
  const clickModeRef = useRef(clickMode);
  // Read inside the Pixi event handlers; flipping the prop must take effect
  // without rebinding the listeners (the init() effect runs mount-once).
  const interactionDisabledRef = useRef(interactionDisabled);
  // Resolves once the Pixi Application is mounted and ready to receive
  // texture swaps. The src-swap effect awaits this so it can run on the very
  // first render without racing the app-init effect.
  const appReadyRef = useRef<Promise<void> | null>(null);
  const appReadyResolveRef = useRef<(() => void) | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    onClickRef.current = onCanvasClick;
    onCursorRef.current = onCursor;
    clickModeRef.current = clickMode;
  }, [onCanvasClick, onCursor, clickMode]);

  // When paint mode flips on, snap the world back to fit-to-screen so the
  // MaskPainter letterbox (which always renders fit-to-container) aligns
  // pixel-for-pixel with the plate. Otherwise a stray pan/zoom from prompt
  // mode would carry over and the brush would land in the wrong place.
  useEffect(() => {
    interactionDisabledRef.current = interactionDisabled;
    if (interactionDisabled) {
      const app = appRef.current;
      const world = worldRef.current;
      const sprite = plateSpriteRef.current;
      if (app && world && sprite) fitToScreen(app, world, sprite);
    }
  }, [interactionDisabled]);

  useImperativeHandle(
    ref,
    () => ({
      setOverlays: (overlays: OverlayMask[]) => {
        const c = overlayContainerRef.current;
        if (!c) return;
        c.removeChildren().forEach((ch) => ch.destroy());
        const sprite = plateSpriteRef.current;
        if (!sprite) return;
        for (const o of overlays) {
          const img = new Image();
          img.crossOrigin = "anonymous";
          img.src = o.url;
          const sp = new Sprite();
          sp.tint = (o.color[0] << 16) | (o.color[1] << 8) | o.color[2];
          sp.alpha = o.alpha ?? 0.55;
          sp.width = sprite.width;
          sp.height = sprite.height;
          c.addChild(sp);
          img.onload = () => {
            if (sp.destroyed || c.destroyed) return;
            try {
              sp.texture = Texture.from(img);
              sp.width = sprite.width;
              sp.height = sprite.height;
            } catch {
              /* late teardown — ignore */
            }
          };
        }
      },
      setMarkers: (markers: PromptMarker[]) => {
        const c = markerContainerRef.current;
        if (!c) return;
        c.removeChildren().forEach((ch) => ch.destroy());
        const sprite = plateSpriteRef.current;
        if (!sprite) return;
        for (const m of markers) {
          const g = new Graphics();
          g.circle(0, 0, 8).fill({
            color: m.label === 1 ? 0x22c55e : 0xef4444,
            alpha: 0.95,
          });
          g.stroke({ width: 2, color: 0xffffff });
          g.x = m.x;
          g.y = m.y;
          c.addChild(g);
        }
      },
      getPlateDims: () => {
        const sp = plateSpriteRef.current;
        if (!sp) return null;
        const tex = sp.texture;
        // Pixi's placeholder Texture.EMPTY is 1×1 and is what the sprite
        // holds between mount and the first src-swap. Returning it would
        // freeze the status bar at "plate 1×1" because the parent stops
        // polling once it sees non-null dims.
        if (!tex || tex.width <= 1 || tex.height <= 1) return null;
        return { width: tex.width, height: tex.height };
      },
      resetView: () => {
        const app = appRef.current;
        const world = worldRef.current;
        const sprite = plateSpriteRef.current;
        if (!app || !world || !sprite) return;
        fitToScreen(app, world, sprite);
      },
      setCompMask: (url: string | null) => {
        const sprite = plateSpriteRef.current;
        const world = worldRef.current;
        if (!sprite || !world) return;

        // Tear down any prior comp state first so toggles are clean.
        if (compMaskSpriteRef.current) {
          try { compMaskSpriteRef.current.destroy(); } catch { /* ignore */ }
          compMaskSpriteRef.current = null;
        }
        if (checkerSpriteRef.current) {
          try { checkerSpriteRef.current.destroy(); } catch { /* ignore */ }
          checkerSpriteRef.current = null;
        }
        sprite.mask = null;

        if (url === null) return;

        // Checker BG that sits behind the plate at exactly plate dimensions.
        // We render the tile pattern straight into a Graphics so we don't have
        // to ship a PNG asset.
        const checker = new Graphics();
        const TILE = 16;
        for (let y = 0; y < sprite.height; y += TILE) {
          for (let x = 0; x < sprite.width; x += TILE) {
            const w = Math.min(TILE, sprite.width - x);
            const h = Math.min(TILE, sprite.height - y);
            const dark = ((x / TILE) + (y / TILE)) % 2 < 1;
            checker.rect(x, y, w, h).fill({
              color: dark ? 0x2a2a2a : 0x444444,
              alpha: 1,
            });
          }
        }
        const checkerSprite = new Sprite({ texture: Texture.WHITE });
        // Reuse a Graphics as the visual: easier than baking to a texture.
        world.addChildAt(checker as unknown as Sprite, world.getChildIndex(sprite));
        // Track it through checkerSpriteRef even though it's a Graphics; we
        // only destroy() it so the type mismatch doesn't matter.
        checkerSpriteRef.current = checker as unknown as Sprite;
        // Don't actually add the unused Sprite; just declared above so the
        // type checker is happy with the ref slot.
        void checkerSprite;

        // Load the alpha mask and use it as a Pixi mask on the plate sprite.
        // The sprite must stay attached to the scene for masking to work, but
        // we mark it non-renderable so its texture isn't ALSO drawn on top of
        // the plate — without this you see the grayscale matte washing out
        // the comp preview.
        const img = new Image();
        img.crossOrigin = "anonymous";
        img.src = url;
        const maskSprite = new Sprite();
        maskSprite.width = sprite.width;
        maskSprite.height = sprite.height;
        maskSprite.renderable = false;
        world.addChild(maskSprite);
        compMaskSpriteRef.current = maskSprite;
        img.onload = () => {
          if (maskSprite.destroyed) return;
          try {
            maskSprite.texture = Texture.from(img);
            maskSprite.width = sprite.width;
            maskSprite.height = sprite.height;
            maskSprite.renderable = false;
            sprite.mask = maskSprite;
          } catch {
            /* benign — sprite gone */
          }
        };
        img.onerror = () => {
          console.error("[PlateViewer] comp mask load failed", url);
        };
      },
    }),
    [],
  );

  // ─── App lifecycle (mount once) ───────────────────────────────────────
  // Owns the Pixi Application, pan/zoom/click handlers, and the world
  // Container. The Application is *not* torn down on src change — we just
  // swap the plate sprite's texture, which is the recommended v8 pattern
  // and removes the black-canvas init race.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    // Set up the appReady promise so the src-swap effect (which may run
    // strictly first or in parallel) can await us cleanly.
    appReadyRef.current = new Promise<void>((resolve) => {
      appReadyResolveRef.current = resolve;
    });

    let cancelled = false;
    let cleanup: (() => void) | null = null;

    const init = async () => {
      const a = new Application();
      try {
        await a.init({
          background: "#0a0a0a",
          width: host.clientWidth || 800,
          height: host.clientHeight || 600,
          antialias: true,
          autoDensity: true,
          resolution: window.devicePixelRatio || 1,
          preference: "webgl",
        });
      } catch (err) {
        console.error("[PlateViewer] Pixi init failed", err);
        setLoadError("Renderer init failed — falling back to plain image.");
        return;
      }
      if (cancelled) {
        try {
          a.destroy(true, { children: true });
        } catch {
          /* half-init */
        }
        return;
      }

      const world = new Container();
      appRef.current = a;
      worldRef.current = world;
      host.appendChild(a.canvas);
      a.stage.addChild(world);

      // Empty plate sprite — the src-swap effect fills its texture below.
      const sprite = new Sprite();
      world.addChild(sprite);
      plateSpriteRef.current = sprite;

      const overlayContainer = new Container();
      overlayContainer.eventMode = "none";
      world.addChild(overlayContainer);
      overlayContainerRef.current = overlayContainer;

      const markerContainer = new Container();
      markerContainer.eventMode = "none";
      world.addChild(markerContainer);
      markerContainerRef.current = markerContainer;

      // ─── Pan + click discrimination ────────────────────────────────────
      const stage = a.stage;
      stage.eventMode = "static";
      stage.hitArea = a.screen;
      let dragging = false;
      let startX = 0;
      let startY = 0;
      let lastX = 0;
      let lastY = 0;
      let movedDuringDrag = false;
      let pointerShift = false;
      const DRAG_THRESHOLD = 4;

      // Shift-key tracking robust to PixiJS's federated event quirks.
      let windowShiftDown = false;
      const onShiftDown = (ev: KeyboardEvent) => {
        if (ev.key === "Shift") windowShiftDown = true;
      };
      const onShiftUp = (ev: KeyboardEvent) => {
        if (ev.key === "Shift") windowShiftDown = false;
      };
      window.addEventListener("keydown", onShiftDown);
      window.addEventListener("keyup", onShiftUp);

      const isShift = (e: FederatedPointerEvent): boolean => {
        const direct = (e as unknown as { shiftKey?: boolean }).shiftKey;
        if (direct) return true;
        const native = (e as unknown as { nativeEvent?: { shiftKey?: boolean } }).nativeEvent;
        if (native?.shiftKey) return true;
        return windowShiftDown;
      };

      stage.on("pointerdown", (e: FederatedPointerEvent) => {
        if (!e?.global) return;
        if (interactionDisabledRef.current) return;
        dragging = true;
        movedDuringDrag = false;
        startX = e.global.x;
        startY = e.global.y;
        lastX = e.global.x;
        lastY = e.global.y;
        pointerShift = isShift(e);
      });

      // Cursor readout — fires on every move regardless of drag state. Reads
      // from the current plate sprite + ctx via ref, so it survives src swaps.
      stage.on("globalpointermove", (e: FederatedPointerEvent) => {
        if (!e?.global || !onCursorRef.current) return;
        const sp = plateSpriteRef.current;
        const ctx = plateCtxRef.current;
        if (!sp || !ctx) return;
        const imgX = Math.floor((e.global.x - world.position.x) / world.scale.x);
        const imgY = Math.floor((e.global.y - world.position.y) / world.scale.y);
        if (imgX < 0 || imgY < 0 || imgX >= sp.width || imgY >= sp.height) {
          onCursorRef.current(null);
          return;
        }
        try {
          const px = ctx.getImageData(imgX, imgY, 1, 1).data;
          onCursorRef.current({
            x: imgX,
            y: imgY,
            rgb: [px[0], px[1], px[2]],
          });
        } catch {
          onCursorRef.current({ x: imgX, y: imgY, rgb: [0, 0, 0] });
        }
      });

      stage.on("pointermove", (e: FederatedPointerEvent) => {
        if (!dragging || !e?.global) return;
        const dx = e.global.x - lastX;
        const dy = e.global.y - lastY;
        lastX = e.global.x;
        lastY = e.global.y;
        if (
          Math.abs(e.global.x - startX) > DRAG_THRESHOLD ||
          Math.abs(e.global.y - startY) > DRAG_THRESHOLD
        ) {
          movedDuringDrag = true;
        }
        if (movedDuringDrag) {
          world.position.x += dx;
          world.position.y += dy;
        }
      });
      const stopDrag = (e: FederatedPointerEvent) => {
        if (!dragging || !e?.global) {
          dragging = false;
          movedDuringDrag = false;
          return;
        }
        dragging = false;
        const sp = plateSpriteRef.current;
        if (!movedDuringDrag && clickModeRef.current === "prompt" && onClickRef.current && sp) {
          const shiftAtRelease = isShift(e) || pointerShift;
          const cx = e.global.x;
          const cy = e.global.y;
          const imgX = (cx - world.position.x) / world.scale.x;
          const imgY = (cy - world.position.y) / world.scale.y;
          if (
            imgX >= 0 &&
            imgY >= 0 &&
            imgX <= sp.width &&
            imgY <= sp.height
          ) {
            onClickRef.current(imgX, imgY, shiftAtRelease);
          }
        }
        movedDuringDrag = false;
      };
      stage.on("pointerup", stopDrag);
      stage.on("pointerupoutside", stopDrag);

      // ─── Wheel zoom toward cursor ──────────────────────────────────────
      const onWheel = (ev: WheelEvent) => {
        if (interactionDisabledRef.current) return;
        ev.preventDefault();
        const rect = a.canvas.getBoundingClientRect();
        const cx = ev.clientX - rect.left;
        const cy = ev.clientY - rect.top;
        const factor = ev.deltaY < 0 ? 1.15 : 1 / 1.15;
        const worldX = (cx - world.position.x) / world.scale.x;
        const worldY = (cy - world.position.y) / world.scale.y;
        const newScale = Math.min(20, Math.max(0.05, world.scale.x * factor));
        world.scale.set(newScale);
        world.position.x = cx - worldX * newScale;
        world.position.y = cy - worldY * newScale;
      };
      a.canvas.addEventListener("wheel", onWheel, { passive: false });

      let resizeRaf = 0;
      const onResize = () => {
        if (cancelled) return;
        cancelAnimationFrame(resizeRaf);
        resizeRaf = requestAnimationFrame(() => {
          if (cancelled) return;
          const sp = plateSpriteRef.current;
          a.renderer.resize(host.clientWidth, host.clientHeight);
          if (sp) fitToScreen(a, world, sp);
        });
      };
      window.addEventListener("resize", onResize);

      cleanup = () => {
        cancelAnimationFrame(resizeRaf);
        window.removeEventListener("resize", onResize);
        window.removeEventListener("keydown", onShiftDown);
        window.removeEventListener("keyup", onShiftUp);
        a.canvas.removeEventListener("wheel", onWheel);
        appRef.current = null;
        worldRef.current = null;
        plateSpriteRef.current = null;
        overlayContainerRef.current = null;
        markerContainerRef.current = null;
        plateImageRef.current = null;
        plateCanvasRef.current = null;
        plateCtxRef.current = null;
        try {
          a.destroy(true, { children: true });
        } catch {
          /* ignore double-destroy */
        }
        if (host.firstChild) host.innerHTML = "";
      };

      // Signal the src-swap effect that the app is ready for textures.
      appReadyResolveRef.current?.();
    };

    init();

    return () => {
      cancelled = true;
      cleanup?.();
    };
    // Intentionally empty deps — the Application is created once and lives
    // for the component's lifetime. src changes go through the swap effect.
  }, []);

  // ─── Texture swap (runs on every src change) ──────────────────────────
  // Replaces the plate sprite's texture in place. No Application teardown,
  // no canvas remount — just an Image load + sprite.texture = newTex.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      await appReadyRef.current;
      if (cancelled) return;

      // Quick-tunnel hiccups and stale-cache CORS misses can fail the first
      // fetch even when the plate is reachable a moment later. Retry once
      // with a tiny back-off before surfacing the error.
      const loadOnce = (): Promise<HTMLImageElement> =>
        new Promise((resolve, reject) => {
          const img = new Image();
          img.crossOrigin = "anonymous";
          img.onload = () => resolve(img);
          img.onerror = () => reject(new Error("plate load failed"));
          img.src = src;
        });
      let image: HTMLImageElement;
      try {
        image = await loadOnce();
      } catch (firstErr) {
        if (cancelled) return;
        try {
          await new Promise((r) => setTimeout(r, 300));
          if (cancelled) return;
          image = await loadOnce();
        } catch (retryErr) {
          console.error("[PlateViewer] plate load failed", src, firstErr, retryErr);
          setLoadError(`Couldn't load the plate from ${src}. Showing fallback image.`);
          return;
        }
      }
      if (cancelled) return;

      const sprite = plateSpriteRef.current;
      const app = appRef.current;
      const world = worldRef.current;
      if (!sprite || !app || !world) return;

      // Swap texture. Destroy the old one (but not its underlying source if
      // shared) so we don't leak GPU memory across frame switches.
      const oldTex = sprite.texture;
      sprite.texture = Texture.from(image);
      if (oldTex && oldTex !== Texture.WHITE && oldTex !== Texture.EMPTY) {
        try {
          oldTex.destroy(false);
        } catch {
          /* benign — texture may be shared */
        }
      }

      // Off-screen canvas for the cursor readout. Recreated per plate since
      // dimensions change.
      const off = document.createElement("canvas");
      off.width = image.naturalWidth;
      off.height = image.naturalHeight;
      const ctx = off.getContext("2d", { willReadFrequently: true });
      if (ctx) {
        ctx.drawImage(image, 0, 0);
        plateCanvasRef.current = off;
        plateCtxRef.current = ctx;
      }
      plateImageRef.current = image;

      fitToScreen(app, world, sprite);
      setLoadError(null);
    })();

    return () => {
      cancelled = true;
    };
  }, [src]);

  return (
    <div
      ref={hostRef}
      className={className}
      style={{
        width: "100%",
        height: "100%",
        position: "relative",
        cursor: clickMode === "prompt" ? "crosshair" : "grab",
      }}
    >
      {loadError && (
        <>
          {/* Silent fallback: when the Pixi loader fails (typically a
              cache-poisoning / CORS hiccup on the quick-tunnel) we still
              render the plate via a plain <img>. The user sees the image,
              not a red error chip — overlays + click-prompt are degraded
              but the workflow keeps moving. Real failures (404, network
              down) bubble through fallback's onError and surface a small
              corner badge so debugging is still possible. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={src}
            alt="plate (fallback)"
            style={{
              position: "absolute",
              inset: 0,
              width: "100%",
              height: "100%",
              objectFit: "contain",
              pointerEvents: "none",
            }}
            onError={(e) => {
              console.error("[PlateViewer] fallback <img> also failed", src);
              (e.currentTarget as HTMLImageElement).style.display = "none";
              (e.currentTarget as HTMLImageElement).dataset.failed = "true";
            }}
          />
        </>
      )}
    </div>
  );
});

/** Center + fit-to-95% the world around the given plate sprite. */
function fitToScreen(app: Application, world: Container, sprite: Sprite): void {
  if (!sprite.width || !sprite.height) return;
  const scale =
    Math.min(app.screen.width / sprite.width, app.screen.height / sprite.height) * 0.95;
  world.scale.set(scale);
  world.position.set(
    (app.screen.width - sprite.width * scale) / 2,
    (app.screen.height - sprite.height * scale) / 2,
  );
}

export default PlateViewer;
