export type CatalogRemote = "normal" | "deleted" | "replaced" | "denied" | "unknown";
export type CatalogLocal = "none" | "available" | "missing" | "otherDirectory";

const remoteHints = {
  deleted: ["⊘", "远端已确认删除"],
  replaced: ["↺", "远端已替换，查看历史版本"],
  denied: ["⊖", "无权访问远端，重访前需重新核验权限"],
  unknown: ["?", "暂时无法核验远端状态"],
} as const;

export function CatalogStatus({ remote, local, versions = 1 }: {
  remote: CatalogRemote; local: CatalogLocal; versions?: number;
}) {
  const marks: (readonly [string, string])[] = [];
  if (remote !== "normal") marks.push(remoteHints[remote]);
  if (versions > 1) marks.push([`v${versions}`, `已替换 · ${versions} 个版本`]);
  if (local === "missing") marks.push(["!", "本地文件缺失或校验失败"]);
  if (local === "otherDirectory") marks.push(["↗", "文件在其他目录，切换后需重新核验"]);
  if (!marks.length) return null;
  return <span style={{ display: "inline-flex", gap: 4, fontSize: "0.85em", opacity: 0.85 }}>
    {marks.map(([icon, text]) => <span key={text} role="img" title={text} aria-label={text}>{icon}</span>)}
  </span>;
}
