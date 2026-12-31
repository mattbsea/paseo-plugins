import type { PluginFilePanelProps } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import { ModelView } from "./model-view";

/**
 * Viewer tab for a model file opened from the file explorer. Registered through
 * `client.addFilePanel`, part of the host contract since Paseo 0.23.0.
 */
export function ModelFilePanel({ file, ...props }: PluginFilePanelProps) {
  // Re-open the model when it changes on disk, e.g. after re-exporting from CAD. A
  // deletion must reload too, so the panel surfaces "file not found" instead of keeping
  // a stale model on screen.
  const [version, setVersion] = useState(0);
  useEffect(
    () =>
      file.watch((event) => {
        if (event.type === "changed" || event.type === "deleted") setVersion((value) => value + 1);
      }),
    [file],
  );
  return <ModelView {...props} path={file.path} externalRevision={version} />;
}
