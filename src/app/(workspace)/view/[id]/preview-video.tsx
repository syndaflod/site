"use client";

import { useState, type ReactNode } from "react";

type Props = {
  src: string;
  poster?: string;
  width?: number | null;
  height?: number | null;
  children?: ReactNode;
};

// The box takes the video's shape before anything loads, so the buttons under it never move.
// Sizes saved at upload give the exact shape; older uploads hold a 16:9 box until the video's
// own size arrives. A skeleton shows until there's a poster or a frame to see.
export function PreviewVideo({ src, poster, width, height, children }: Props) {
  const [size, setSize] = useState(width && height ? { width, height } : null);
  const [ready, setReady] = useState(false);
  const ratio = size ? size.width / size.height : 16 / 9;

  return (
    <div
      className="preview-video"
      data-state={ready ? "loaded" : "loading"}
      style={{ aspectRatio: String(ratio), width: `min(100%, calc(75vh * ${ratio}))` }}
    >
      {!ready && <span className="preview-skeleton is-fill" aria-hidden="true" />}
      {poster && (
        // Loads the cover on its own, only to know when the player has a picture to show.
        // eslint-disable-next-line @next/next/no-img-element -- short-lived signed URL
        <img src={poster} alt="" hidden onLoad={() => setReady(true)} />
      )}
      <video
        src={src}
        poster={poster}
        controls
        playsInline
        preload="metadata"
        onLoadedMetadata={(event) => {
          const { videoWidth, videoHeight } = event.currentTarget;
          if (!size && videoWidth && videoHeight) setSize({ width: videoWidth, height: videoHeight });
        }}
        onLoadedData={() => setReady(true)}
        onError={() => setReady(true)}
      />
      {children}
    </div>
  );
}
