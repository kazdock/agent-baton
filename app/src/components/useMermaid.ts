import { tr } from "../../../shared/i18n";
import { useEffect, useState } from "react";

type Diagram = { src: string; width: number; alt: string };
let nextId = 0;
// Mermaid serializes render(), but initialize() also mutates shared configuration.
let renderQueue = Promise.resolve();

async function renderDiagram(code: string, dark: boolean, signal: AbortSignal) {
  if (signal.aborted) return;
  if (code.length > 50_000) throw new Error("Diagram too large");
  const {default: mermaid} = await import("mermaid");
  if (signal.aborted) return;
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    suppressErrorRendering: true,
    theme: dark ? "dark" : "default",
    htmlLabels: false,
  });

  // Mermaid needs a live layout for text measurement. Keep its temporary
  // elements outside the preview, even when rendering fails.
  const stage = document.createElement("div");
  stage.className = "mermaid-stage";
  document.body.append(stage);
  try {
    const {svg} = await mermaid.render(`baton-diagram-${++nextId}`, code, stage);
    const root = new DOMParser().parseFromString(svg, "image/svg+xml").documentElement;
    if (!(root instanceof SVGSVGElement) || !root.viewBox.baseVal.width) throw new Error("Invalid diagram");
    // Use an inert image. Do not mount SVG markup or bind diagram actions.
    if (signal.aborted) return;
    // Mobile permits blob images, while the desktop WebView permits data images.
    const src = import.meta.env.MOBILE_BUILD
      ? URL.createObjectURL(new Blob([svg], {type: "image/svg+xml"}))
      : "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
    if (src.startsWith("blob:")) signal.addEventListener("abort", () => URL.revokeObjectURL(src));
    const image = new Image();
    image.src = src;
    await image.decode();
    return {
      src,
      width: Math.ceil(root.viewBox.baseVal.width),
      alt: root.querySelector("title")?.textContent || tr("Mermaid 図"),
    };
  } finally {
    stage.remove();
  }
}

// undefined while loading, null if the original code should be shown instead.
export function useMermaid(code: string | null) {
  const [diagram, setDiagram] = useState<Diagram | null>();
  useEffect(() => {
    if (code === null) return;
    const scheme = window.matchMedia("(prefers-color-scheme: dark)");
    let controller: AbortController;
    const draw = () => {
      setDiagram(undefined);
      controller?.abort();
      controller = new AbortController();
      const request = controller;
      const {signal} = request;
      renderQueue = renderQueue.then(() => renderDiagram(code, scheme.matches, signal)).then(
        result => { if (!signal.aborted) setDiagram(result); },
        () => {
          if (signal.aborted) return;
          request.abort();
          setDiagram(null);
        },
      );
    };
    draw();
    scheme.addEventListener("change", draw);
    return () => {
      controller.abort();
      scheme.removeEventListener("change", draw);
    };
  }, [code]);
  return diagram;
}
