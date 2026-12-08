"use client";

import { useState, useTransition } from "react";
import { coverFromVideo, type ImageVariant } from "@/lib/image-variants";
import { saveCover, signCover, signCoverSource } from "../actions";

function put(url: string, variant: ImageVariant) {
  return fetch(url, {
    method: "PUT",
    body: variant.blob,
    // Same headers the upload page sends, so the stills are cached the same way.
    headers: { "content-type": variant.blob.type, "cache-control": "private, max-age=31536000, immutable" },
  }).then((response) => {
    if (!response.ok) throw new Error(`upload falhou (${response.status})`);
  });
}

// Makes the frame the player is on the video's cover, in the grid and as its poster.
export function CoverButton({ id }: { id: string }) {
  const [pending, startTransition] = useTransition();
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);

  const run = () =>
    startTransition(async () => {
      setStatus(null);
      const player = document.querySelector<HTMLVideoElement>(".preview-video video");
      const time = player?.currentTime ?? 0;
      player?.pause();
      try {
        const variants = await coverFromVideo(await signCoverSource(id), time);
        if (!variants || (!variants.thumb && !variants.preview)) throw new Error("não deu para ler esse quadro.");
        const signed = await signCover(id, variants.thumb?.ext ?? null, variants.preview?.ext ?? null);
        await Promise.all([
          signed.thumb && variants.thumb && put(signed.thumb.url, variants.thumb),
          signed.preview && variants.preview && put(signed.preview.url, variants.preview),
        ]);
        await saveCover(id, signed.thumb?.key ?? null, signed.preview?.key ?? null, variants.width, variants.height);
        setStatus({ ok: true, text: "capa salva" });
      } catch (error) {
        setStatus({ ok: false, text: error instanceof Error ? error.message : "erro ao salvar a capa." });
      }
    });

  return (
    <>
      <button
        type="button"
        className="cli-button"
        title="usa o quadro atual"
        disabled={pending}
        aria-busy={pending || undefined}
        onClick={run}
      >
        capa
      </button>
      {status && (
        <span className={status.ok ? "cli-dim" : "cover-error"} role="status">
          {status.text}
        </span>
      )}
    </>
  );
}
