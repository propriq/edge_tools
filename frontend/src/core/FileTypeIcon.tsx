import { memo } from "react";
import {
  Archive,
  Box,
  Cpu,
  Database,
  FileAudio,
  FileCode2,
  FileImage,
  FileJson,
  FileSpreadsheet,
  FileTerminal,
  FileText,
  FileVideo,
  Folder,
  Package,
  ScrollText,
  Settings2,
} from "lucide-react";
import { classifyFileVisualKind, type FileVisualKind } from "./fileKind";

export interface FileTypeIconProps {
  name: string;
  isDir?: boolean;
  /** Highlight accent (e.g. today's date directory in FileExplorer) */
  isToday?: boolean;
  /** Icon size preset: "sm" (14px list rows) | "md" (18px headers) | "lg" (36px unsupported card) */
  size?: "sm" | "md" | "lg";
  className?: string;
}

function renderGlyph(kind: FileVisualKind, sizeClass: string) {
  switch (kind) {
    case "folder":
      return <Folder className={sizeClass} />;
    case "image":
      return <FileImage className={sizeClass} />;
    case "audio":
      return <FileAudio className={sizeClass} />;
    case "video":
      return <FileVideo className={sizeClass} />;
    case "pointcloud":
      return <Box className={sizeClass} />;
    case "archive":
      return <Archive className={sizeClass} />;
    case "pdf":
      return <FileText className={sizeClass} />;
    case "markdown":
      return <FileText className={sizeClass} />;
    case "config":
      return <FileJson className={sizeClass} />;
    case "code":
      return <FileCode2 className={sizeClass} />;
    case "script":
      return <FileTerminal className={sizeClass} />;
    case "data":
      return <FileSpreadsheet className={sizeClass} />;
    case "log":
      return <ScrollText className={sizeClass} />;
    case "database":
      return <Database className={sizeClass} />;
    case "bag":
      return <Package className={sizeClass} />;
    case "model":
      return <Cpu className={sizeClass} />;
    case "binary":
      return <Settings2 className={sizeClass} />;
    default:
      return <FileText className={sizeClass} />;
  }
}

/**
 * Refined, Apple-restrained semantic file icon shared by FileStudio, FileExplorer, and Quick Look.
 * Colors stay strictly in calm low-saturation mineral/semantic tones compatible with all themes.
 */
export const FileTypeIcon = memo(function FileTypeIcon({
  name,
  isDir = false,
  isToday = false,
  size = "sm",
  className = "",
}: FileTypeIconProps) {
  const kind = classifyFileVisualKind(name, isDir);
  const szCls = size === "lg" ? "fti-svg-lg" : size === "md" ? "fti-svg-md" : "fti-svg-sm";
  return (
    <span
      className={`fti fti-${kind} fti-${size} ${isToday ? "is-today" : ""} ${className}`.trim()}
      aria-hidden="true"
    >
      {renderGlyph(kind, szCls)}
    </span>
  );
});
