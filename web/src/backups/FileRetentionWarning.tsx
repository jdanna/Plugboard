/** Why a restore can lack files: a file that no item uses any more is deleted for good after the file retention
 *  (Settings → Retention), and a backup without the files themselves cannot bring it back. */
import { ExclamationTriangleIcon } from "@radix-ui/react-icons";

export function FileRetentionWarning({ days, filesIncluded = false }: { days: number | null | undefined; filesIncluded?: boolean }) {
  if (filesIncluded || days === null) return null;
  const limit = days ? `more than ${days} ${days === 1 ? "day" : "days"}` : "longer than the file retention";
  return (
    <p className="hint" style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
      <ExclamationTriangleIcon style={{ flex: "none", marginTop: 2, color: "var(--warning, #b7791f)" }} />
      <span>These backups hold your data and the list of your files, not the files themselves. A file that no item has used for {limit} is
        deleted for good, and a restore cannot bring it back. Files that items still use, or used more recently, are restored.</span>
    </p>
  );
}
