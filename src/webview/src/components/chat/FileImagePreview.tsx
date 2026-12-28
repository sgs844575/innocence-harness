import { useState } from "react";
import type { ContentRef } from "../../../../shared/ipc";
import { contentUrl } from "../composer/AttachmentChips";

/** 会话缩略图与文件标签都显示同一份内容快照。调用方按引用键重置加载状态。 */
export function FileImagePreview({
  t, imageRef, name, thumbnail = false, onOpen,
}: {
  t: (key: string) => string;
  imageRef: ContentRef | null;
  name: string;
  thumbnail?: boolean;
  onOpen?: () => void;
}): React.JSX.Element {
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  if (
    !imageRef || status === "failed" ||
    !/^sha256:[0-9a-f]{64}$/.test(imageRef.key) ||
    !/^image\/(png|jpeg|webp|gif)$/.test(imageRef.mediaType) ||
    !Number.isSafeInteger(imageRef.byteLength) || imageRef.byteLength <= 0
  ) {
    return <div role="status" className="text-(--color-faint)">{t("tool.imageUnavailable")}</div>;
  }
  const image = (
    <img
      src={contentUrl(imageRef.key)}
      alt={name}
      onLoad={() => setStatus("ready")}
      onError={() => setStatus("failed")}
      className={`block max-w-full rounded-(--radius-row) border border-(--color-border) object-contain ${
        thumbnail ? "max-h-40" : "mx-auto max-h-full"
      }`}
    />
  );
  return (
    <>
      {status === "loading" && <div role="status" className="text-(--color-faint)">{t("sidebar.files.loading")}</div>}
      <div hidden={status === "loading"} className={thumbnail ? "max-w-64" : "h-full min-h-0"}>
        {thumbnail && onOpen ? (
          <button
            type="button"
            title={t("tool.openFile")}
            onClick={onOpen}
            className="block max-w-full rounded-(--radius-row) hover:[&>img]:border-(--color-border-hover) focus-visible:outline-(length:--focus-ring-width) focus-visible:outline-offset-[calc(-1*var(--focus-ring-width))] focus-visible:outline-(--color-accent)"
          >
            {image}
          </button>
        ) : image}
      </div>
    </>
  );
}
